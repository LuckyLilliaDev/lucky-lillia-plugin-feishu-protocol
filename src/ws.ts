import { gunzipSync } from 'node:zlib'
import type { Context, Http } from '@luckylillia-dev/plugin-sdk'
import { isFeishuAuthError, sleep, type FeishuApi } from './api.js'
import {
  createAckFrame,
  createPingFrame,
  decodeFrame,
  FrameAssembler,
  FrameType,
  getHeader,
  HeaderKey,
  MessageType,
  type PbFrame,
} from './protobuf.js'
import type { FeishuEventEnvelope, WsClientConfig } from './types.js'

type Logger = ReturnType<Context['logger']>

export interface WsClientHooks {
  /** Called immediately after the 3-second ACK is dispatched for each deduplicated event/card frame. */
  onEvent(envelope: FeishuEventEnvelope, frameType: 'event' | 'card'): void
  /** Optional synchronous card ACK response body builder (runs before sending the 3s ACK). */
  onCardAck?(envelope: FeishuEventEnvelope): unknown
  onOnline(): void
  onReconnecting(): void
  onOffline(): void
}

export interface WsClientOptions {
  /** Overrides default ping interval floor (for fast unit tests). */
  minPingIntervalMs?: number
  /** Overrides reconnect base backoff cap (for fast unit tests). */
  maxBackoffMs?: number
}

const DEFAULT_PING_INTERVAL_SEC = 120
const DEFAULT_RECONNECT_INTERVAL_SEC = 120
const DEFAULT_RECONNECT_NONCE_SEC = 30
const STABLE_CONNECTION_MS = 30_000
const MAX_SEEN_IDS = 2000
const textDecoder = new TextDecoder()

/**
 * Feishu / Lark WebSocket Long Connection client using Node >=22's built-in `WebSocket`
 * and `pbbp2` binary protobuf framing.
 *
 * - Fetches dynamic WSS URL & `ClientConfig` from `POST /callback/ws/endpoint`
 * - Respects the builtin「代理」plugin via `ctx.http.proxy()` + `http/fetch-init` dispatcher
 * - Sends binary protobuf `ping` frames and applies updated `ClientConfig` from `pong`
 * - Reassembles fragmented frames (`sum > 1`), ACKs data frames immediately (<3s), and deduplicates events
 * - Reconnects with exponential backoff + jitter until `signal` aborts
 */
export class FeishuWsClient {
  private readonly assembler = new FrameAssembler()
  private readonly seenIds = new Set<string>()
  private pingIntervalSec = DEFAULT_PING_INTERVAL_SEC
  private reconnectIntervalSec = DEFAULT_RECONNECT_INTERVAL_SEC
  private reconnectNonceSec = DEFAULT_RECONNECT_NONCE_SEC
  private reconnectCount = -1
  private pingTimer?: ReturnType<typeof setInterval>
  private socket?: WebSocket
  private serviceId = 0

  constructor(
    private readonly ctx: Context,
    private readonly http: Http,
    private readonly api: FeishuApi,
    private readonly hooks: WsClientHooks,
    private readonly logger: Logger,
    private readonly options: WsClientOptions = {},
  ) {}

  async run(signal: AbortSignal): Promise<void> {
    let failures = 0
    while (!signal.aborted) {
      let endpointUrl: string
      try {
        const endpoint = await this.api.getWsEndpoint(signal)
        endpointUrl = endpoint.URL
        this.applyClientConfig(endpoint.ClientConfig)
      } catch (e) {
        if (signal.aborted) return
        if (isFeishuAuthError(e)) {
          this.logger.error('飞书应用凭证无效，无法建立长连接: %s', (e as Error).message)
          this.hooks.onOffline()
          return
        }
        failures++
        this.hooks.onReconnecting()
        const delay = this.nextDelayMs(failures)
        this.logger.warn('获取飞书长连接地址失败: %s，%.1f 秒后重试', (e as Error).message, delay / 1000)
        await sleep(delay, signal)
        continue
      }

      if (signal.aborted) return
      const parsed = parseServiceId(endpointUrl)
      this.serviceId = parsed

      const connectedAt = await this.connectOnce(endpointUrl, signal)
      if (signal.aborted) return

      if (connectedAt > 0 && Date.now() - connectedAt >= STABLE_CONNECTION_MS) {
        failures = 0
      } else {
        failures++
      }

      if (this.reconnectCount >= 0 && failures > this.reconnectCount) {
        this.logger.error('飞书长连接重连次数已达上限 (%d)，停止重连', this.reconnectCount)
        this.hooks.onOffline()
        return
      }

      this.hooks.onReconnecting()
      const delay = this.nextDelayMs(failures)
      this.logger.warn('飞书长连接已断开，%.1f 秒后重连', delay / 1000)
      await sleep(delay, signal)
    }
  }

  private applyClientConfig(cfg?: WsClientConfig) {
    if (!cfg) return
    if (typeof cfg.PingInterval === 'number' && cfg.PingInterval > 0) {
      const changed = cfg.PingInterval !== this.pingIntervalSec
      this.pingIntervalSec = cfg.PingInterval
      if (changed && this.socket && this.socket.readyState === WebSocket.OPEN) {
        this.startHeartbeat(this.socket)
      }
    }
    if (typeof cfg.ReconnectInterval === 'number' && cfg.ReconnectInterval > 0) {
      this.reconnectIntervalSec = cfg.ReconnectInterval
    }
    if (typeof cfg.ReconnectNonce === 'number' && cfg.ReconnectNonce >= 0) {
      this.reconnectNonceSec = cfg.ReconnectNonce
    }
    if (typeof cfg.ReconnectCount === 'number') {
      this.reconnectCount = cfg.ReconnectCount
    }
  }

  private nextDelayMs(failures: number): number {
    const cap = this.options.maxBackoffMs ?? Math.min(60_000, Math.max(5_000, this.reconnectIntervalSec * 1000))
    const base = Math.min(cap, 1000 * 2 ** Math.min(failures - 1, 5))
    const jitterMax = Math.min(base * 0.5, this.reconnectNonceSec * 1000)
    const jitter = jitterMax > 0 ? Math.floor(Math.random() * jitterMax) : 0
    return Math.min(cap, base + jitter)
  }

  private createSocket(wsUrl: string): WebSocket {
    // Node >=22's global WebSocket is undici's implementation and accepts `{ dispatcher }`
    // when the builtin「代理」plugin is enabled.
    const httpUrl = new URL(wsUrl)
    httpUrl.protocol = httpUrl.protocol === 'wss:' ? 'https:' : 'http:'
    const proxyRes = { url: '' }
    this.ctx.emit('http/proxy' as never, httpUrl, proxyRes)
    if (proxyRes.url) {
      const init: { dispatcher?: unknown } = {}
      this.ctx.emit('http/fetch-init' as never, httpUrl, init, {})
      if (init.dispatcher) {
        const WsCtor = WebSocket as unknown as new (url: string, options?: { dispatcher?: unknown }) => WebSocket
        return new WsCtor(wsUrl, { dispatcher: init.dispatcher })
      }
    }
    return new WebSocket(wsUrl)
  }

  private connectOnce(wsUrl: string, signal: AbortSignal): Promise<number> {
    return new Promise<number>((resolve) => {
      let settled = false
      let openedAt = 0
      let ws: WebSocket
      try {
        ws = this.createSocket(wsUrl)
      } catch (e) {
        this.logger.warn('创建飞书 WebSocket 失败: %s', (e as Error).message)
        resolve(0)
        return
      }
      ws.binaryType = 'arraybuffer'
      this.socket = ws

      const cleanup = () => {
        if (settled) return
        settled = true
        this.stopHeartbeat()
        this.assembler.clear()
        signal.removeEventListener('abort', onAbort)
        if (this.socket === ws) this.socket = undefined
        resolve(openedAt)
      }

      const onAbort = () => {
        this.stopHeartbeat()
        try { ws.close(1000, 'shutdown') } catch {}
        cleanup()
      }
      signal.addEventListener('abort', onAbort, { once: true })

      ws.addEventListener('open', () => {
        if (signal.aborted) {
          onAbort()
          return
        }
        openedAt = Date.now()
        this.logger.info('飞书长连接已建立')
        this.hooks.onOnline()
        this.sendPing(ws)
        this.startHeartbeat(ws)
      })

      ws.addEventListener('message', (event) => {
        void this.onMessage(ws, event.data)
      })

      ws.addEventListener('error', (event) => {
        if (!signal.aborted) {
          const message = (event as { message?: string; error?: Error }).error?.message
            ?? (event as { message?: string }).message
            ?? '连接异常'
          this.logger.warn('飞书长连接错误: %s', message)
        }
      })

      ws.addEventListener('close', () => {
        cleanup()
      })
    })
  }

  private startHeartbeat(ws: WebSocket) {
    this.stopHeartbeat()
    const floorMs = this.options.minPingIntervalMs ?? 5_000
    const intervalMs = Math.max(floorMs, this.pingIntervalSec * 1000)
    this.pingTimer = setInterval(() => {
      this.sendPing(ws)
    }, intervalMs)
    this.pingTimer.unref?.()
  }

  private stopHeartbeat() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer)
      this.pingTimer = undefined
    }
  }

  private sendPing(ws: WebSocket) {
    if (ws.readyState !== WebSocket.OPEN) return
    try {
      ws.send(createPingFrame(this.serviceId))
    } catch (e) {
      this.logger.warn('发送飞书心跳失败: %s', (e as Error).message)
    }
  }

  private async onMessage(ws: WebSocket, raw: unknown) {
    const bytes = await toUint8Array(raw)
    if (!bytes?.length) return
    let frame: PbFrame
    try {
      frame = decodeFrame(bytes)
    } catch (e) {
      this.logger.warn('解析飞书长连接帧失败: %s', (e as Error).message)
      return
    }
    if (frame.method === FrameType.CONTROL) {
      this.handleControlFrame(frame)
    } else if (frame.method === FrameType.DATA) {
      this.handleDataFrame(ws, frame)
    }
  }

  private handleControlFrame(frame: PbFrame) {
    const type = getHeader(frame, HeaderKey.TYPE)
    if (type !== MessageType.PONG || !frame.payload?.length) return
    try {
      const cfg = JSON.parse(textDecoder.decode(frame.payload)) as WsClientConfig
      this.applyClientConfig(cfg)
    } catch {
      // Ignore malformed pong payloads
    }
  }

  private handleDataFrame(ws: WebSocket, frame: PbFrame) {
    const started = Date.now()
    const msgType = getHeader(frame, HeaderKey.TYPE)
    const messageId = getHeader(frame, HeaderKey.MESSAGE_ID) ?? ''
    const sum = Number(getHeader(frame, HeaderKey.SUM) ?? '1')
    const seq = Number(getHeader(frame, HeaderKey.SEQ) ?? '0')
    const payload = frame.payload ?? new Uint8Array(0)

    const merged = this.assembler.combine(messageId, sum, seq, payload)
    if (!merged) return

    let envelope: FeishuEventEnvelope
    try {
      const decodedBytes = frame.payloadEncoding === 'gzip' ? gunzipSync(merged) : merged
      envelope = JSON.parse(textDecoder.decode(decodedBytes)) as FeishuEventEnvelope
    } catch (e) {
      this.logger.warn('解析飞书事件 JSON 失败: %s', (e as Error).message)
      this.sendAck(ws, frame, 500, Date.now() - started)
      return
    }

    const kind: 'event' | 'card' = msgType === MessageType.CARD ? 'card' : 'event'
    let cardAckData: unknown
    if (kind === 'card' && this.hooks.onCardAck) {
      try {
        cardAckData = this.hooks.onCardAck(envelope)
      } catch (e) {
        this.logger.warn('构造飞书卡片响应失败: %s', (e as Error).message)
      }
    }

    // ACK immediately well within Feishu's strict 3-second deadline before downstream processing
    this.sendAck(ws, frame, 200, Date.now() - started, cardAckData)

    const dedupeKey = envelope.header?.event_id || messageId
    if (dedupeKey) {
      if (this.seenIds.has(dedupeKey)) return
      this.seenIds.add(dedupeKey)
      if (this.seenIds.size > MAX_SEEN_IDS) {
        const oldest = this.seenIds.values().next().value
        if (oldest !== undefined) this.seenIds.delete(oldest)
      }
    }

    this.hooks.onEvent(envelope, kind)
  }

  private sendAck(ws: WebSocket, frame: PbFrame, statusCode: number, bizRtMs: number, data?: unknown) {
    if (ws.readyState !== WebSocket.OPEN) return
    try {
      ws.send(createAckFrame(frame, statusCode, bizRtMs, data))
    } catch (e) {
      this.logger.warn('发送飞书事件 ACK 失败: %s', (e as Error).message)
    }
  }
}

function parseServiceId(wsUrl: string): number {
  try {
    const parsed = new URL(wsUrl)
    const raw = parsed.searchParams.get('service_id')
    const id = raw ? Number(raw) : 0
    return Number.isSafeInteger(id) ? id : 0
  } catch {
    return 0
  }
}

async function toUint8Array(data: unknown): Promise<Uint8Array | undefined> {
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  if (typeof Blob !== 'undefined' && data instanceof Blob) return new Uint8Array(await data.arrayBuffer())
  if (typeof data === 'string') return Buffer.from(data, 'utf8')
  return undefined
}
