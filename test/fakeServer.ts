import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import {
  decodeFrame,
  encodeFrame,
  FrameType,
  HeaderKey,
  MessageType,
  type PbFrame,
} from '../src/protobuf.js'
import type { FeishuEventEnvelope, WsClientConfig } from '../src/types.js'

export const APP_ID = 'cli_a1b2c3d4e5f6g7h8'
export const APP_SECRET = 'sec_super_secret_feishu_key_12345'
export const BOT_OPEN_ID = 'ou_bot_0000000000000001'
export const TENANT_TOKEN = 't-g104_fake_tenant_access_token'
export const SERVICE_ID = 42

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

export interface RecordedCall {
  method: string
  path: string
  query: Record<string, string>
  headers: Record<string, string | string[] | undefined>
  body: any
}

export interface ApiReply {
  status?: number
  headers?: Record<string, string>
  body?: unknown
  raw?: Buffer
}

/**
 * Local fake Feishu Open Platform HTTP + RFC 6455 binary WebSocket server on `127.0.0.1:0`.
 * Supports full token auth, REST endpoints, resource uploads/downloads, and `pbbp2` protobuf WS frames.
 */
export class FakeFeishuServer {
  calls: RecordedCall[] = []
  tokenRequests = 0
  wsEndpointRequests = 0
  wsConnections = 0
  receivedFrames: PbFrame[] = []
  resources = new Map<string, { data: Buffer; contentType: string; filename?: string }>()
  handlers = new Map<string, (call: RecordedCall) => ApiReply | unknown | Promise<ApiReply | unknown>>()
  wsClientConfig: WsClientConfig = {
    PingInterval: 60,
    ReconnectCount: -1,
    ReconnectInterval: 1,
    ReconnectNonce: 0,
  }
  validToken = TENANT_TOKEN
  baseUrl = ''

  private server!: Server
  private sockets = new Set<Socket>()
  private nextMsg = 100
  private nextUpload = 1
  private nextSeq = 1n

  async start() {
    this.server = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const raw = Buffer.concat(chunks)
      const url = new URL(req.url!, 'http://127.0.0.1')
      const query = Object.fromEntries(url.searchParams.entries())
      const body = await parseBody(raw, String(req.headers['content-type'] ?? ''))
      const call: RecordedCall = {
        method: req.method ?? 'GET',
        path: url.pathname,
        query,
        headers: req.headers,
        body,
      }
      this.calls.push(call)

      try {
        const reply = await this.route(call)
        if (reply.raw !== undefined) {
          res.writeHead(reply.status ?? 200, reply.headers ?? { 'content-type': 'application/octet-stream' })
          res.end(reply.raw)
          return
        }
        res.writeHead(reply.status ?? 200, {
          'content-type': 'application/json; charset=utf-8',
          ...reply.headers,
        })
        res.end(JSON.stringify(reply.body))
      } catch (e) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 500, msg: (e as Error).message }))
      }
    })

    this.server.on('upgrade', (req, socket) => {
      this.handleUpgrade(req, socket as Socket)
    })

    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve))
    const port = (this.server.address() as AddressInfo).port
    this.baseUrl = `http://127.0.0.1:${port}`
  }

  async stop() {
    for (const socket of this.sockets) {
      try { socket.destroy() } catch {}
    }
    this.sockets.clear()
    this.server.closeAllConnections()
    await new Promise(resolve => this.server.close(resolve))
  }

  private handleUpgrade(req: IncomingMessage, socket: Socket) {
    const key = req.headers['sec-websocket-key']
    if (!key) {
      socket.destroy()
      return
    }
    const accept = createHash('sha1').update(key + WS_GUID).digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    this.sockets.add(socket)
    this.wsConnections++

    let buffer = Buffer.alloc(0)
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      while (buffer.length >= 2) {
        const parsed = readWsFrame(buffer)
        if (!parsed) break
        buffer = buffer.subarray(parsed.consumed)
        if (parsed.opcode === 0x08) {
          socket.end()
          return
        }
        if (parsed.opcode === 0x02) {
          const frame = decodeFrame(parsed.payload)
          this.receivedFrames.push(frame)
          if (frame.method === FrameType.CONTROL && frame.headers.some(h => h.key === HeaderKey.TYPE && h.value === MessageType.PING)) {
            const pong = encodeFrame({
              seqId: frame.seqId,
              logId: frame.logId,
              service: frame.service,
              method: FrameType.CONTROL,
              headers: [{ key: HeaderKey.TYPE, value: MessageType.PONG }],
              payload: Buffer.from(JSON.stringify(this.wsClientConfig), 'utf8'),
            })
            sendWsBinary(socket, pong)
          }
        }
      }
    })
    socket.on('close', () => this.sockets.delete(socket))
    socket.on('error', () => this.sockets.delete(socket))
  }

  /** Pushes a single-frame Feishu event or card callback over every connected WebSocket. */
  pushEvent(envelope: FeishuEventEnvelope, frameType: 'event' | 'card' = 'event', chunks = 1) {
    const payload = Buffer.from(JSON.stringify(envelope), 'utf8')
    const msgId = envelope.header?.event_id || `msg_${this.nextSeq}`
    const total = Math.max(1, chunks)
    const size = Math.ceil(payload.length / total)
    const parts: Buffer[] = []
    for (let i = 0; i < total; i++) {
      parts.push(payload.subarray(i * size, Math.min(payload.length, (i + 1) * size)))
    }
    const seqId = this.nextSeq++
    const logId = 9007199254740993n + seqId
    for (let seq = 0; seq < parts.length; seq++) {
      const frame = encodeFrame({
        seqId,
        logId,
        service: SERVICE_ID,
        method: FrameType.DATA,
        headers: [
          { key: HeaderKey.TYPE, value: frameType },
          { key: HeaderKey.MESSAGE_ID, value: msgId },
          { key: HeaderKey.SUM, value: String(total) },
          { key: HeaderKey.SEQ, value: String(seq) },
        ],
        payloadEncoding: 'utf-8',
        payloadType: 'json',
        payload: parts[seq],
        logIdNew: `log_${seqId}`,
      })
      for (const socket of this.sockets) sendWsBinary(socket, frame)
    }
    return { seqId, logId, msgId }
  }

  /** Simulates a sudden server-side disconnect to exercise automatic reconnection. */
  dropSockets() {
    for (const socket of this.sockets) socket.destroy()
    this.sockets.clear()
  }

  async waitForWs(count = 1, timeout = 3000) {
    await waitUntil(() => this.wsConnections >= count, timeout, `expected ${count} WS connection(s), got ${this.wsConnections}`)
  }

  async waitForAck(seqId: bigint, timeout = 3000): Promise<PbFrame> {
    await waitUntil(
      () => this.receivedFrames.some(f => f.method === FrameType.DATA && f.seqId === seqId),
      timeout,
      `no ACK received for seqId=${seqId}`,
    )
    return this.receivedFrames.find(f => f.method === FrameType.DATA && f.seqId === seqId)!
  }

  async waitForCall(method: string, pathPrefix: string, count = 1, timeout = 3000): Promise<RecordedCall[]> {
    const match = () => this.calls.filter(c => c.method === method && c.path.startsWith(pathPrefix))
    await waitUntil(() => match().length >= count, timeout, `no ${count} ${method} ${pathPrefix} call(s)`)
    return match()
  }

  private async route(call: RecordedCall): Promise<ApiReply> {
    const customKey = `${call.method} ${call.path}`
    const custom = this.handlers.get(customKey) ?? this.handlers.get(call.path)
    if (custom) {
      const out = await custom(call)
      if (out && typeof out === 'object' && ('status' in out || 'raw' in out || 'body' in out)) {
        return out as ApiReply
      }
      return { body: { code: 0, msg: 'ok', data: out } }
    }

    if (call.method === 'POST' && call.path === '/open-apis/auth/v3/tenant_access_token/internal') {
      this.tokenRequests++
      if (call.body?.app_id !== APP_ID || call.body?.app_secret !== APP_SECRET) {
        return { status: 400, body: { code: 10014, msg: 'app secret invalid' } }
      }
      return { body: { code: 0, msg: 'ok', tenant_access_token: this.validToken, expire: 7200 } }
    }

    if (call.method === 'POST' && call.path === '/callback/ws/endpoint') {
      this.wsEndpointRequests++
      if (call.body?.AppID !== APP_ID || call.body?.AppSecret !== APP_SECRET) {
        return { status: 400, body: { code: 10014, msg: 'invalid app credentials' } }
      }
      const wsBase = this.baseUrl.replace(/^http:/, 'ws:')
      return {
        body: {
          code: 0,
          msg: 'ok',
          data: {
            URL: `${wsBase}/ws?service_id=${SERVICE_ID}`,
            ClientConfig: this.wsClientConfig,
          },
        },
      }
    }

    // All /open-apis/* routes below require Bearer token
    if (call.headers.authorization !== `Bearer ${this.validToken}`) {
      return { status: 401, body: { code: 99991663, msg: 'Invalid access token for authorization' } }
    }

    if (call.method === 'GET' && call.path === '/open-apis/bot/v3/info') {
      return {
        body: {
          code: 0,
          msg: 'ok',
          bot: {
            activate_status: 2,
            app_name: 'Lillia Feishu',
            avatar_url: 'https://example.com/bot.png',
            open_id: BOT_OPEN_ID,
          },
        },
      }
    }

    // Upload image
    if (call.method === 'POST' && call.path === '/open-apis/im/v1/images') {
      return { body: { code: 0, msg: 'ok', data: { image_key: `img_uploaded_${this.nextUpload++}` } } }
    }

    // Upload file
    if (call.method === 'POST' && call.path === '/open-apis/im/v1/files') {
      return { body: { code: 0, msg: 'ok', data: { file_key: `file_uploaded_${this.nextUpload++}` } } }
    }

    // Download resource: /open-apis/im/v1/messages/:id/resources/:key
    const resMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/resources\/([^/]+)$/.exec(call.path)
    if (call.method === 'GET' && resMatch) {
      const fileKey = decodeURIComponent(resMatch[2])
      const entry = this.resources.get(fileKey)
      if (!entry) return { status: 404, body: { code: 234001, msg: 'resource not found' } }
      return {
        status: 200,
        headers: {
          'content-type': entry.contentType,
          ...entry.filename ? { 'content-disposition': `attachment; filename="${entry.filename}"` } : {},
        },
        raw: entry.data,
      }
    }

    // Send or reply message
    const replyMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/reply$/.exec(call.path)
    if (call.method === 'POST' && (call.path === '/open-apis/im/v1/messages' || replyMatch)) {
      const id = `om_sent_${this.nextMsg++}`
      return {
        body: {
          code: 0,
          msg: 'ok',
          data: {
            message_id: id,
            parent_id: replyMatch ? decodeURIComponent(replyMatch[1]) : undefined,
            msg_type: call.body.msg_type,
            create_time: String(Date.now()),
            chat_id: call.body.receive_id ?? 'oc_group_1',
            sender: { id: BOT_OPEN_ID, id_type: 'open_id', sender_type: 'app' },
            body: { content: call.body.content },
          },
        },
      }
    }

    // Reactions
    const reactDelMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/reactions\/([^/]+)$/.exec(call.path)
    if (call.method === 'DELETE' && reactDelMatch) {
      return { body: { code: 0, msg: 'ok', data: { reaction_id: decodeURIComponent(reactDelMatch[2]) } } }
    }
    const reactMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/reactions$/.exec(call.path)
    if (reactMatch) {
      if (call.method === 'POST') {
        return {
          body: {
            code: 0,
            msg: 'ok',
            data: {
              reaction_id: `ur_react_${this.nextUpload++}`,
              reaction_type: call.body.reaction_type,
            },
          },
        }
      }
      if (call.method === 'GET') {
        return {
          body: {
            code: 0,
            msg: 'ok',
            data: {
              items: [
                {
                  reaction_id: 'ur_bot_1',
                  operator: { operator_id: BOT_OPEN_ID, operator_type: 'app' },
                  reaction_type: { emoji_type: call.query.reaction_type || 'THUMBSUP' },
                },
                {
                  reaction_id: 'ur_user_1',
                  operator: { operator_id: 'ou_alice', operator_type: 'user' },
                  reaction_type: { emoji_type: call.query.reaction_type || 'THUMBSUP' },
                },
              ],
              has_more: false,
            },
          },
        }
      }
    }

    // Get / edit / delete single message
    const msgMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)$/.exec(call.path)
    if (msgMatch) {
      const msgId = decodeURIComponent(msgMatch[1])
      if (call.method === 'GET') {
        return {
          body: {
            code: 0,
            msg: 'ok',
            data: {
              items: [{
                message_id: msgId,
                msg_type: 'text',
                create_time: String(Date.now()),
                chat_id: 'oc_group_1',
                sender: { id: 'ou_alice', id_type: 'open_id', sender_type: 'user' },
                body: { content: JSON.stringify({ text: 'stored message' }) },
              }],
            },
          },
        }
      }
      if (call.method === 'PUT' || call.method === 'PATCH' || call.method === 'DELETE') {
        return { body: { code: 0, msg: 'ok', data: {} } }
      }
    }

    // List messages
    if (call.method === 'GET' && call.path === '/open-apis/im/v1/messages') {
      return {
        body: {
          code: 0,
          msg: 'ok',
          data: {
            items: [{
              message_id: 'om_hist_1',
              msg_type: 'text',
              create_time: String(Date.now()),
              chat_id: call.query.container_id,
              sender: { id: 'ou_alice', id_type: 'open_id', sender_type: 'user' },
              body: { content: JSON.stringify({ text: 'history 1' }) },
            }],
            has_more: true,
            page_token: 'next_msg_tok',
          },
        },
      }
    }

    // Chats & members
    const membersMatch = /^\/open-apis\/im\/v1\/chats\/([^/]+)\/members$/.exec(call.path)
    if (call.method === 'GET' && membersMatch) {
      return {
        body: {
          code: 0,
          msg: 'ok',
          data: {
            items: [
              { member_id_type: 'open_id', member_id: 'ou_owner', name: 'Owner' },
              { member_id_type: 'open_id', member_id: 'ou_alice', name: 'Alice' },
            ],
            has_more: false,
          },
        },
      }
    }
    const chatMatch = /^\/open-apis\/im\/v1\/chats\/([^/]+)$/.exec(call.path)
    if (call.method === 'GET' && chatMatch) {
      const chatId = decodeURIComponent(chatMatch[1])
      return {
        body: {
          code: 0,
          msg: 'ok',
          data: {
            chat_id: chatId,
            name: '研发群',
            avatar: 'https://example.com/group.png',
            owner_id: 'ou_owner',
          },
        },
      }
    }
    if (call.method === 'GET' && call.path === '/open-apis/im/v1/chats') {
      return {
        body: {
          code: 0,
          msg: 'ok',
          data: {
            items: [
              { chat_id: 'oc_group_1', name: '研发群', avatar: 'https://example.com/g1.png' },
            ],
            has_more: false,
          },
        },
      }
    }

    // Contact user
    const userMatch = /^\/open-apis\/contact\/v3\/users\/([^/]+)$/.exec(call.path)
    if (call.method === 'GET' && userMatch) {
      const userId = decodeURIComponent(userMatch[1])
      return {
        body: {
          code: 0,
          msg: 'ok',
          data: {
            user: {
              open_id: userId,
              name: userId === 'ou_owner' ? 'Owner' : 'Alice',
              nickname: userId === 'ou_owner' ? '群主' : '爱丽丝',
              avatar: { avatar_240: 'https://example.com/u.png' },
            },
          },
        },
      }
    }

    return { status: 404, body: { code: 404, msg: `Unhandled ${call.method} ${call.path}` } }
  }
}

function sendWsBinary(socket: Socket, payload: Uint8Array) {
  const len = payload.length
  let header: Buffer
  if (len < 126) {
    header = Buffer.from([0x82, len])
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x82
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x82
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  socket.write(Buffer.concat([header, Buffer.from(payload)]))
}

function readWsFrame(buf: Buffer): { opcode: number; payload: Buffer; consumed: number } | undefined {
  if (buf.length < 2) return undefined
  const opcode = buf[0] & 0x0f
  const masked = (buf[1] & 0x80) !== 0
  let len = buf[1] & 0x7f
  let offset = 2
  if (len === 126) {
    if (buf.length < 4) return undefined
    len = buf.readUInt16BE(2)
    offset = 4
  } else if (len === 127) {
    if (buf.length < 10) return undefined
    len = Number(buf.readBigUInt64BE(2))
    offset = 10
  }
  const maskLen = masked ? 4 : 0
  if (buf.length < offset + maskLen + len) return undefined
  let payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len))
  if (masked) {
    const mask = buf.subarray(offset, offset + 4)
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3]
  }
  return { opcode, payload, consumed: offset + maskLen + len }
}

async function parseBody(raw: Buffer, contentType: string): Promise<any> {
  if (!raw.length) return {}
  if (contentType.includes('application/json')) return JSON.parse(raw.toString('utf8'))
  if (contentType.includes('multipart/form-data')) {
    const form = await new Response(raw, { headers: { 'content-type': contentType } }).formData()
    const out: Record<string, any> = {}
    for (const [key, value] of form) {
      out[key] = typeof value === 'string'
        ? value
        : { name: value.name, size: value.size, type: value.type }
    }
    return out
  }
  return raw.toString('utf8')
}

export async function waitUntil(check: () => boolean, timeout = 3000, message = 'timed out') {
  const deadline = Date.now() + timeout
  while (!check()) {
    if (Date.now() > deadline) throw new Error(message)
    await new Promise(resolve => setTimeout(resolve, 15))
  }
}
