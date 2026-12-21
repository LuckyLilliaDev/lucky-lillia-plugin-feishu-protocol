import type { Context, WebUIServer } from '@luckylillia-dev/plugin-sdk'
import { FeishuApi, FeishuError, isFeishuAuthError, redactSecrets } from './api.js'
import { APP_ID_PATTERN, resolveBaseUrl, type Config, type FeishuDomain } from './config.js'

export const FEISHU_API_PREFIX = '/api/feishu'

const TEST_TIMEOUT = 15_000
const SECRET_MASK = /^\*{8}(?:#.*)?$/

interface RouteEntry {
  ctx: Context
  storedConfig: () => Config
}

interface RouteRegistry {
  entries: Map<symbol, RouteEntry>
  owner?: symbol
  dispose?: () => void
}

const registries = new WeakMap<WebUIServer, RouteRegistry>()

/**
 * Registers the private `/api/feishu/test` route shared across entries of this plugin on the same WebUI server.
 * Disposing the route owner hands it off to the next live entry until the last one unloads.
 */
export function registerTestRoute(ctx: Context, storedConfig: () => Config) {
  const server = ctx.webuiServer
  let registry = registries.get(server)
  if (!registry) {
    registry = { entries: new Map() }
    registries.set(server, registry)
  }
  const id = Symbol('feishu-entry')
  registry.entries.set(id, { ctx, storedConfig })
  if (!registry.owner) mount(server, registry, id)

  ctx.effect(() => () => {
    registry.entries.delete(id)
    if (registry.owner !== id) return
    registry.dispose?.()
    registry.owner = undefined
    registry.dispose = undefined
    const next = registry.entries.keys().next()
    if (!next.done) mount(server, registry, next.value)
    else registries.delete(server)
  })
}

function mount(server: WebUIServer, registry: RouteRegistry, owner: symbol) {
  registry.owner = owner
  registry.dispose = server.route(FEISHU_API_PREFIX, {
    fetch: request => handleApiRequest(registry, request),
  }, { public: false })
}

function parseHttpUrl(value: string): URL | undefined {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : undefined
  } catch {
    return undefined
  }
}

async function handleApiRequest(registry: RouteRegistry, request: Request): Promise<Response> {
  const pathname = new URL(request.url).pathname
  if (pathname !== `${FEISHU_API_PREFIX}/test`) {
    return Response.json({ success: false, message: 'Not Found' }, { status: 404 })
  }
  if (request.method !== 'POST') {
    return Response.json({ success: false, message: 'Method Not Allowed' }, { status: 405 })
  }

  const primary = registry.entries.values().next().value
  if (!primary) {
    return Response.json({ success: false, message: '飞书 / Lark 插件未就绪' }, { status: 503 })
  }

  const body = await request.json().catch(() => undefined) as { config?: unknown } | undefined
  if (body !== undefined && (typeof body !== 'object' || body === null || Array.isArray(body))) {
    return Response.json({ success: false, message: '请求参数格式不正确' }, { status: 400 })
  }

  const saved = primary.storedConfig()
  const raw = (body?.config && typeof body.config === 'object' && !Array.isArray(body.config)
    ? body.config
    : saved) as Record<string, unknown>

  const domain: FeishuDomain = raw.domain === 'lark' ? 'lark' : 'feishu'
  const apiBaseInput = typeof raw.apiBase === 'string' ? raw.apiBase.trim() : ''
  const resolvedBase = resolveBaseUrl(domain, apiBaseInput)
  const baseUrl = parseHttpUrl(resolvedBase)
  if (!baseUrl) {
    return Response.json({ success: false, message: '自定义接口地址格式不正确，需要 http:// 或 https:// 开头' }, { status: 400 })
  }

  const appId = typeof raw.appId === 'string' ? raw.appId.trim() : ''
  if (!appId) {
    return Response.json({ success: false, message: '请先填写 App ID' }, { status: 400 })
  }
  if (!APP_ID_PATTERN.test(appId)) {
    return Response.json({ success: false, message: 'App ID 格式不对，应以 cli_ 开头（在开放平台「凭证与基础信息」中查看）' }, { status: 400 })
  }

  const draftSecret = typeof raw.appSecret === 'string' ? raw.appSecret.trim() : ''
  let appSecret = draftSecret
  if (SECRET_MASK.test(draftSecret)) {
    const savedSecret = saved.appSecret.trim()
    if (!savedSecret) {
      return Response.json({ success: false, message: '未找到已保存的 App Secret，请重新填写后再测试' }, { status: 400 })
    }
    const savedBaseUrl = parseHttpUrl(resolveBaseUrl(saved.domain, saved.apiBase))
    if (!savedBaseUrl || savedBaseUrl.origin !== baseUrl.origin) {
      return Response.json({ success: false, message: '服务区域或接口地址已改变，请重新填写 App Secret 后再测试' }, { status: 400 })
    }
    appSecret = savedSecret
  }

  if (!appSecret) {
    return Response.json({ success: false, message: '请先填写 App Secret' }, { status: 400 })
  }

  const http = primary.ctx.std.http.extend({ timeout: TEST_TIMEOUT })
  const api = new FeishuApi(http, { appId, appSecret, baseUrl: resolvedBase })
  const started = Date.now()
  try {
    const info = await api.getBotInfo(AbortSignal.timeout(TEST_TIMEOUT))
    return Response.json({
      success: true,
      data: {
        openId: info.open_id,
        appName: info.app_name ?? '',
        avatarUrl: info.avatar_url ?? '',
        activateStatus: info.activate_status,
        domain,
        latency: Date.now() - started,
      },
    })
  } catch (e) {
    if (isFeishuAuthError(e)) {
      return Response.json({
        success: false,
        message: 'App ID 或 App Secret 无效，或服务区域（飞书 / Lark）选择错误，请到开放平台核对',
      }, { status: 400 })
    }
    if (e instanceof FeishuError) {
      return Response.json({
        success: false,
        message: redactSecrets(e.message, [appSecret]),
      }, { status: 502 })
    }
    const reason = redactSecrets(e instanceof Error ? e.message : String(e), [appSecret])
    return Response.json({
      success: false,
      message: `连接飞书 / Lark 失败：${reason}`,
    }, { status: 502 })
  }
}
