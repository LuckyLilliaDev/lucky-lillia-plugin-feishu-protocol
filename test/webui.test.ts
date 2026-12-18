import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FetchHandler, WebUIServer } from '@luckylillia-dev/plugin-sdk'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import * as plugin from '../src/index.js'
import { FEISHU_API_PREFIX } from '../src/testRoute.js'
import { APP_ID, APP_SECRET, BOT_OPEN_ID, FakeFeishuServer } from './fakeServer.js'

vi.mock('react', () => ({
  createElement: (type: unknown, props: unknown, ...children: unknown[]) => ({ type, props, children }),
  useEffect: () => {},
  useId: () => 'feishu-id-1',
  useMemo: (fn: () => unknown) => fn(),
  useState: (initial: unknown) => [initial, () => {}],
}))

vi.mock('@luckylillia-dev/plugin-sdk/webui', () => ({
  Icon: () => null,
  SchemaForm: () => null,
  useBots: () => [],
  usePluginConfig: () => ({
    value: null,
    setValue: () => {},
    schema: null,
    error: '',
    errors: {},
    saving: false,
    save: async () => true,
    clearSecret: () => {},
  }),
  usePluginContext: () => ({}),
  usePlugins: () => [],
  usePluginStatus: () => ({ state: 'active', disabled: false }),
}))

describe('webui sidebar page module', () => {
  it('exposes a flat Schema.object Config with defaults and secret role', () => {
    const json = plugin.Config.toJSON() as {
      type?: string
      dict?: Record<string, unknown>
      uid?: number
      refs?: Record<string, { type?: string; dict?: Record<string, unknown> }>
    }
    const root = json.refs && json.uid !== undefined ? json.refs[json.uid] : json
    expect(root.type).toBe('object')
    expect(Object.keys(root.dict ?? {})).toEqual([
      'domain',
      'appId',
      'appSecret',
      'apiBase',
      'mediaMaxSize',
      'mediaCacheDays',
    ])
  })

  it('registers sidebar settings page and config editor matching package.json metadata', async () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    expect(pkg.name).toBe('@luckylillia-dev/plugin-feishu-protocol')
    expect(pkg.llbot.title).toBe('飞书 / Lark')
    expect(pkg.llbot.category).toBe('protocol')
    expect(pkg.llbot.webui).toBe('webui/index.js')
    expect(pkg.files).toContain('webui')
    expect(pkg.files).toContain('assets')
    expect(pkg.dependencies).toBeUndefined()

    const mod = await import('../webui/index.js')
    expect(mod.name).toBe(pkg.name)

    const pages: Record<string, any>[] = []
    const editors: unknown[] = []
    mod.default({
      page(options: Record<string, any>) {
        pages.push(options)
        return () => {}
      },
      config(component: unknown) {
        editors.push(component)
        return () => {}
      },
    })

    expect(editors).toHaveLength(1)
    expect(typeof editors[0]).toBe('function')
    expect(pages).toHaveLength(1)
    expect(pages[0]).toMatchObject({
      id: 'feishu',
      title: '飞书 / Lark',
      icon: 'send',
      order: 10,
      settings: true,
    })
    expect(typeof pages[0].component).toBe('function')
  })
})

describe('connection test route (/api/feishu/test)', () => {
  let app: TestApp
  let server: FakeFeishuServer
  let routes: Map<string, { handler: FetchHandler; public?: boolean }>
  let mounts: number

  beforeEach(async () => {
    server = new FakeFeishuServer()
    await server.start()
    app = await createTestApp()
    routes = new Map()
    mounts = 0
    const webuiServer: WebUIServer = {
      route(prefix, handler, options) {
        mounts++
        routes.set(prefix, { handler, public: options?.public })
        return () => {
          if (routes.get(prefix)?.handler === handler) routes.delete(prefix)
        }
      },
    }
    app.ctx.provide('webuiServer')
    app.ctx.set('webuiServer', webuiServer)
  })

  afterEach(async () => {
    await app.dispose()
    await server.stop()
  })

  async function postTest(body?: unknown, path = `${FEISHU_API_PREFIX}/test`, method = 'POST') {
    const route = routes.get(FEISHU_API_PREFIX)
    expect(route).toBeDefined()
    expect(route!.public).toBe(false)
    const response = await route!.handler.fetch(new Request(`http://localhost${path}`, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }))
    return { status: response.status, json: await response.json() as any }
  }

  it('mounts before credentials are saved and tests draft credentials', async () => {
    await app.ctx.plugin(plugin, { domain: 'feishu', appId: '', appSecret: '' })
    const res = await postTest({
      config: { domain: 'lark', appId: APP_ID, appSecret: APP_SECRET, apiBase: server.baseUrl },
    })
    expect(res.status).toBe(200)
    expect(res.json).toMatchObject({
      success: true,
      data: {
        openId: BOT_OPEN_ID,
        appName: 'Lillia Feishu',
        domain: 'lark',
      },
    })
    expect(typeof res.json.data.latency).toBe('number')
  })

  it('reuses masked appSecret only when endpoint origin is unchanged, blocking exfiltration', async () => {
    await app.ctx.plugin(plugin, {
      domain: 'feishu',
      appId: APP_ID,
      appSecret: APP_SECRET,
      apiBase: server.baseUrl,
    })
    await server.waitForWs(1)

    const ok = await postTest({
      config: { domain: 'feishu', appId: APP_ID, appSecret: '********', apiBase: server.baseUrl },
    })
    expect(ok.status).toBe(200)
    expect(ok.json.data.openId).toBe(BOT_OPEN_ID)

    const okTagged = await postTest({
      config: { domain: 'feishu', appId: APP_ID, appSecret: '********#1', apiBase: server.baseUrl },
    })
    expect(okTagged.status).toBe(200)

    // Changing apiBase origin must refuse reusing saved secret
    const changed = await postTest({
      config: { domain: 'feishu', appId: APP_ID, appSecret: '********', apiBase: 'https://evil.example.com' },
    })
    expect(changed.status).toBe(400)
    expect(changed.json.success).toBe(false)
    expect(changed.json.message).toContain('接口地址已改变')
  })

  it('validates input, reports bad credentials, and redacts appSecret on failure', async () => {
    await app.ctx.plugin(plugin, { domain: 'feishu', appId: '', appSecret: '' })

    expect((await postTest({ config: { appId: '', appSecret: APP_SECRET } })).status).toBe(400)
    expect((await postTest({ config: { appId: 'bad_id', appSecret: APP_SECRET } })).status).toBe(400)
    expect((await postTest({ config: { appId: APP_ID, appSecret: '' } })).status).toBe(400)
    expect((await postTest({ config: { appId: APP_ID, appSecret: APP_SECRET, apiBase: 'ftp://x' } })).status).toBe(400)

    const badCreds = await postTest({
      config: { appId: APP_ID, appSecret: 'wrong_secret_xyz', apiBase: server.baseUrl },
    })
    expect(badCreds.status).toBe(400)
    expect(badCreds.json.message).toContain('App ID 或 App Secret 无效')
    expect(badCreds.json.message).not.toContain('wrong_secret_xyz')

    const unreachable = await postTest({
      config: { appId: APP_ID, appSecret: APP_SECRET, apiBase: 'http://127.0.0.1:1' },
    })
    expect(unreachable.status).toBe(502)
    expect(unreachable.json.message).not.toContain(APP_SECRET)

    expect((await postTest(undefined, `${FEISHU_API_PREFIX}/other`, 'POST')).status).toBe(404)
    expect((await postTest(undefined, `${FEISHU_API_PREFIX}/test`, 'GET')).status).toBe(405)
  })

  it('shares the route across multiple entries, hands off on disposal, and removes on failed startup', async () => {
    const first = app.ctx.plugin(plugin, { domain: 'feishu', appId: '', appSecret: '' })
    await first
    expect(mounts).toBe(1)

    const second = app.ctx.plugin(plugin, {
      domain: 'feishu',
      appId: APP_ID,
      appSecret: APP_SECRET,
      apiBase: server.baseUrl,
    })
    await second
    await server.waitForWs(1)
    expect(mounts).toBe(1)

    await first.dispose()
    expect(routes.has(FEISHU_API_PREFIX)).toBe(true)
    const res = await postTest({
      config: { domain: 'feishu', appId: APP_ID, appSecret: '********', apiBase: server.baseUrl },
    })
    expect(res.status).toBe(200)

    await second.dispose()
    expect(routes.has(FEISHU_API_PREFIX)).toBe(false)

    // Startup failure cleans up route
    await expect(app.ctx.plugin(plugin, {
      domain: 'feishu',
      appId: APP_ID,
      appSecret: 'wrong',
      apiBase: server.baseUrl,
    })).rejects.toThrow('App ID 或 App Secret 无效')
    expect(routes.has(FEISHU_API_PREFIX)).toBe(false)
  })
})
