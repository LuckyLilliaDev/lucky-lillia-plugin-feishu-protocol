import type { Http } from '@luckylillia-dev/plugin-sdk'
import type { FeishuBotInfo, TenantTokenResponse, WsEndpointData } from './types.js'

export interface FetchedFile {
  data: ArrayBuffer
  type: string
  filename: string
}

export async function fetchHttpFile(http: Http, url: string, signal?: AbortSignal): Promise<FetchedFile> {
  const response = await http(url, { method: 'GET', signal })
  if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`.trim())
  const type = response.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream'
  let filename = ''
  const cd = response.headers.get('content-disposition')
  if (cd) {
    const utf8 = /filename\*\s*=\s*UTF-8''([^;\s]+)/i.exec(cd)
    const plain = /filename\s*=\s*"?([^";\r\n]+)"?/i.exec(cd)
    filename = utf8 ? decodeURIComponent(utf8[1]) : (plain?.[1]?.trim() ?? '')
  }
  if (!filename && !url.startsWith('data:')) {
    try {
      const seg = new URL(url).pathname.split('/').pop() ?? ''
      filename = decodeURIComponent(seg)
    } catch {}
  }
  const data = await response.arrayBuffer()
  return { data, type, filename }
}

/** Error returned by Feishu / Lark Open Platform APIs. */
export class FeishuError extends Error {
  constructor(
    readonly method: string,
    readonly path: string,
    readonly code: number,
    readonly msg: string,
    readonly httpStatus?: number,
    readonly retryAfter?: number,
  ) {
    super(`飞书 ${method} ${path} 失败 (${code}): ${msg}`)
    this.name = 'FeishuError'
  }
}

export interface ApiOptions {
  appId: string
  appSecret: string
  /** Root origin without trailing slash or `/open-apis`, e.g. `https://open.feishu.cn` */
  baseUrl: string
}

export interface RequestOptions {
  params?: Record<string, string | number | boolean | undefined>
  data?: Record<string, unknown> | FormData
  signal?: AbortSignal
  /** Return the raw parsed JSON envelope (used by endpoints like `/open-apis/bot/v3/info` whose payload is at top level). */
  rawEnvelope?: boolean
}

export interface DownloadedResource {
  data: ArrayBuffer
  contentType: string
  filename?: string
}

/** 429 / rate-limit answers up to this many seconds away are waited out and retried */
const MAX_RETRY_AFTER = 30
/** Refresh tenant_access_token this many seconds before expiry */
const TOKEN_REFRESH_BUFFER_SEC = 300

/** Credential errors from Feishu auth / WS endpoint */
const AUTH_ERROR_CODES = new Set([10002, 10003, 10014, 20001, 20002, 20003, 99991664, 99991665])
/** Token expiration / invalidation codes that trigger one automatic token refresh */
const TOKEN_EXPIRED_CODES = new Set([99991661, 99991663, 99991668, 99991677])
/** Rate limit code */
const RATE_LIMIT_CODE = 99991400

export function isFeishuAuthError(e: unknown): e is FeishuError {
  if (!(e instanceof FeishuError)) return false
  if (AUTH_ERROR_CODES.has(e.code)) return true
  if ((e.httpStatus === 401 || e.httpStatus === 403) && (e.path.includes('tenant_access_token') || e.path.includes('ws/endpoint'))) {
    return true
  }
  return false
}

export function redactSecrets(message: string, secrets: readonly string[]): string {
  let result = message
  for (const secret of secrets) {
    if (secret && result.includes(secret)) result = result.split(secret).join('<secret>')
  }
  return result
}

/**
 * Authenticated Feishu / Lark Open Platform REST client over `ctx.http`.
 * Automatically manages `tenant_access_token` with concurrent-refresh deduplication,
 * token expiry retry, rate-limit backoff, and secret redaction.
 */
export class FeishuApi {
  readonly baseUrl: string
  private token = ''
  private tokenExpiresAt = 0
  private tokenPromise?: Promise<string>

  constructor(private readonly http: Http, private readonly options: ApiOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '').replace(/\/open-apis$/i, '')
  }

  private secrets(): string[] {
    return this.token ? [this.options.appSecret, this.token] : [this.options.appSecret]
  }

  private redact(error: unknown): unknown {
    if (!(error instanceof Error)) return error
    const next = redactSecrets(error.message, this.secrets())
    if (next !== error.message) error.message = next
    return error
  }

  /** Fetches (or reuses a cached) `tenant_access_token`, deduplicating concurrent refreshes. */
  async getTenantAccessToken(forceRefresh = false, signal?: AbortSignal): Promise<string> {
    if (!forceRefresh && this.token && Date.now() < this.tokenExpiresAt) {
      return this.token
    }
    if (!this.tokenPromise) {
      this.tokenPromise = this.fetchTenantAccessToken(signal).finally(() => {
        this.tokenPromise = undefined
      })
    }
    return this.tokenPromise
  }

  invalidateToken() {
    this.token = ''
    this.tokenExpiresAt = 0
  }

  private async fetchTenantAccessToken(signal?: AbortSignal): Promise<string> {
    const path = '/open-apis/auth/v3/tenant_access_token/internal'
    let response: Response
    try {
      response = await this.http(this.baseUrl + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        data: JSON.stringify({
          app_id: this.options.appId,
          app_secret: this.options.appSecret,
        }),
        signal,
      })
    } catch (e) {
      throw this.redact(e)
    }
    let body: TenantTokenResponse
    try {
      body = await response.json() as TenantTokenResponse
    } catch {
      throw new FeishuError('POST', path, response.status, response.statusText || '返回的不是 JSON', response.status)
    }
    if (body.code !== 0 || !body.tenant_access_token) {
      throw new FeishuError('POST', path, body.code ?? response.status, redactSecrets(body.msg || '获取 tenant_access_token 失败', this.secrets()), response.status)
    }
    const expireSec = typeof body.expire === 'number' && body.expire > 0 ? body.expire : 7200
    const ttlSec = Math.max(30, expireSec - TOKEN_REFRESH_BUFFER_SEC)
    this.token = body.tenant_access_token
    this.tokenExpiresAt = Date.now() + ttlSec * 1000
    return this.token
  }

  /** Calls any authenticated Open Platform endpoint under `/open-apis/...`. */
  async request<T = any>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const normalizedPath = normalizeApiPath(path)
    let refreshed = false
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.requestOnce<T>(method.toUpperCase(), normalizedPath, options, refreshed)
      } catch (e) {
        if (e instanceof FeishuError && !refreshed && (TOKEN_EXPIRED_CODES.has(e.code) || e.httpStatus === 401)) {
          refreshed = true
          this.invalidateToken()
          continue
        }
        if (
          e instanceof FeishuError
          && (e.httpStatus === 429 || e.code === RATE_LIMIT_CODE)
          && attempt < 3
          && !options.signal?.aborted
        ) {
          const waitSec = e.retryAfter !== undefined ? e.retryAfter : Math.min(5, 2 ** attempt)
          if (waitSec <= MAX_RETRY_AFTER) {
            await sleep(waitSec * 1000, options.signal)
            continue
          }
        }
        throw e
      }
    }
  }

  private async requestOnce<T>(
    method: string,
    path: string,
    options: RequestOptions,
    forceRefresh: boolean,
  ): Promise<T> {
    const token = await this.getTenantAccessToken(forceRefresh, options.signal)
    const url = buildUrl(this.baseUrl + path, options.params)
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
    }
    let payload: unknown
    if (options.data instanceof FormData) {
      const encoded = new Response(options.data)
      const ct = encoded.headers.get('content-type')
      if (ct) headers['content-type'] = ct
      payload = await encoded.arrayBuffer()
    } else if (options.data !== undefined && method !== 'GET' && method !== 'HEAD') {
      headers['content-type'] = 'application/json; charset=utf-8'
      payload = JSON.stringify(withoutUndefined(options.data))
    }

    let response: Response
    try {
      response = await this.http(url, {
        method,
        headers,
        ...(payload !== undefined ? { data: payload } : {}),
        signal: options.signal,
      })
    } catch (e) {
      throw this.redact(e)
    }

    const retryAfter = parseRetryAfter(response.headers.get('retry-after'))
    let body: Record<string, any>
    try {
      body = await response.json() as Record<string, any>
    } catch {
      throw new FeishuError(method, path, response.status, response.statusText || '返回的不是 JSON', response.status, retryAfter)
    }

    if (body.code !== 0) {
      const code = typeof body.code === 'number' ? body.code : response.status
      const msg = redactSecrets(String(body.msg ?? response.statusText ?? '未知错误'), this.secrets())
      throw new FeishuError(method, path, code, msg, response.status, retryAfter)
    }

    if (options.rawEnvelope) return body as T
    return ('data' in body ? body.data : body) as T
  }

  /** Queries `/open-apis/bot/v3/info` for the bot's `open_id`, `app_name`, and `avatar_url`. */
  async getBotInfo(signal?: AbortSignal): Promise<FeishuBotInfo> {
    const body = await this.request<{ bot?: FeishuBotInfo; data?: { bot?: FeishuBotInfo } }>(
      'GET',
      '/open-apis/bot/v3/info',
      { signal, rawEnvelope: true },
    )
    const bot = body.bot ?? body.data?.bot
    if (!bot?.open_id) {
      throw new FeishuError('GET', '/open-apis/bot/v3/info', 400, '未返回机器人信息，请在开放平台「应用能力」中开启机器人能力')
    }
    return bot
  }

  /** Requests the dynamic WSS endpoint & `ClientConfig` via `POST /callback/ws/endpoint`. */
  async getWsEndpoint(signal?: AbortSignal): Promise<WsEndpointData> {
    const path = '/callback/ws/endpoint'
    let response: Response
    try {
      response = await this.http(this.baseUrl + path, {
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          locale: 'zh',
        },
        data: JSON.stringify({
          AppID: this.options.appId,
          AppSecret: this.options.appSecret,
        }),
        signal,
      })
    } catch (e) {
      throw this.redact(e)
    }

    let body: { code?: number; msg?: string; data?: WsEndpointData }
    try {
      body = await response.json() as { code?: number; msg?: string; data?: WsEndpointData }
    } catch {
      throw new FeishuError('POST', path, response.status, response.statusText || '返回的不是 JSON', response.status)
    }
    if (body.code !== 0 || !body.data?.URL) {
      const code = typeof body.code === 'number' ? body.code : response.status
      const msg = redactSecrets(String(body.msg ?? '获取长连接地址失败'), this.secrets())
      throw new FeishuError('POST', path, code, msg, response.status)
    }
    return body.data
  }

  /** Uploads an image for message sending via `POST /open-apis/im/v1/images`. */
  async uploadImage(blob: Blob, filename = 'image.png', imageType: 'message' | 'avatar' = 'message', signal?: AbortSignal): Promise<string> {
    const form = new FormData()
    form.append('image_type', imageType)
    form.append('image', blob, filename)
    const data = await this.request<{ image_key?: string }>('POST', '/open-apis/im/v1/images', { data: form, signal })
    if (!data?.image_key) throw new FeishuError('POST', '/open-apis/im/v1/images', 500, '上传图片未返回 image_key')
    return data.image_key
  }

  /** Uploads a file / audio / video via `POST /open-apis/im/v1/files`. */
  async uploadFile(
    blob: Blob,
    filename: string,
    fileType: 'opus' | 'mp4' | 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream',
    durationMs?: number,
    signal?: AbortSignal,
  ): Promise<string> {
    const form = new FormData()
    form.append('file_type', fileType)
    form.append('file_name', filename)
    if (durationMs !== undefined && durationMs > 0) form.append('duration', String(Math.round(durationMs)))
    form.append('file', blob, filename)
    const data = await this.request<{ file_key?: string }>('POST', '/open-apis/im/v1/files', { data: form, signal })
    if (!data?.file_key) throw new FeishuError('POST', '/open-apis/im/v1/files', 500, '上传文件未返回 file_key')
    return data.file_key
  }

  /** Downloads a message resource (image or file/audio/video) with automatic token auth. */
  async downloadResource(
    messageId: string,
    fileKey: string,
    type: 'image' | 'file',
    signal?: AbortSignal,
  ): Promise<DownloadedResource> {
    const path = `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(fileKey)}`
    let refreshed = false
    for (;;) {
      const token = await this.getTenantAccessToken(refreshed, signal)
      const url = buildUrl(this.baseUrl + path, { type })
      let response: Response
      try {
        response = await this.http(url, {
          method: 'GET',
          headers: { authorization: `Bearer ${token}` },
          signal,
        })
      } catch (e) {
        throw this.redact(e)
      }
      if (response.status === 401 && !refreshed) {
        refreshed = true
        this.invalidateToken()
        continue
      }
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        let code = response.status
        let msg = response.statusText || '下载资源失败'
        try {
          const parsed = JSON.parse(text) as { code?: number; msg?: string }
          if (typeof parsed.code === 'number') code = parsed.code
          if (parsed.msg) msg = parsed.msg
        } catch {
          if (text) msg = text.slice(0, 200)
        }
        if (!refreshed && TOKEN_EXPIRED_CODES.has(code)) {
          refreshed = true
          this.invalidateToken()
          continue
        }
        throw new FeishuError('GET', path, code, redactSecrets(msg, this.secrets()), response.status)
      }
      const data = await response.arrayBuffer()
      const contentType = response.headers.get('content-type') || 'application/octet-stream'
      const filename = parseContentDispositionFilename(response.headers.get('content-disposition'))
      return { data, contentType, filename }
    }
  }
}

function normalizeApiPath(path: string): string {
  const clean = path.startsWith('/') ? path : `/${path}`
  if (clean.startsWith('/open-apis/') || clean.startsWith('/callback/')) return clean
  return `/open-apis${clean}`
}

function buildUrl(base: string, params?: Record<string, string | number | boolean | undefined>): string {
  if (!params) return base
  const url = new URL(base)
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, String(value))
  }
  return url.toString()
}

function withoutUndefined(data: Record<string, unknown>) {
  const result: Record<string, unknown> = {}
  for (const key in data) if (data[key] !== undefined) result[key] = data[key]
  return result
}

function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined
  const seconds = Number(header)
  if (Number.isFinite(seconds) && seconds >= 0) return seconds
  const dateMs = Date.parse(header)
  if (Number.isFinite(dateMs)) return Math.max(0, Math.ceil((dateMs - Date.now()) / 1000))
  return undefined
}

function parseContentDispositionFilename(header: string | null): string | undefined {
  if (!header) return undefined
  const utf8Match = /filename\*=UTF-8''([^;\s]+)/i.exec(header)
  if (utf8Match) {
    try { return decodeURIComponent(utf8Match[1]) } catch { return utf8Match[1] }
  }
  const plainMatch = /filename="?([^";\r\n]+)"?/i.exec(header)
  return plainMatch?.[1]
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
  })
}
