/**
 * Minimal zero-dependency Protobuf codec for Feishu / Lark WebSocket `pbbp2` frames
 * plus multi-chunk payload reassembly (`message_id` / `sum` / `seq`).
 *
 * Schema (`pbbp2.proto`, proto2 wire-compatible):
 *   message Header {
 *     required string key = 1;
 *     required string value = 2;
 *   }
 *   message Frame {
 *     required uint64 SeqID = 1;
 *     required uint64 LogID = 2;
 *     required int32 service = 3;
 *     required int32 method = 4;
 *     repeated Header headers = 5;
 *     optional string payload_encoding = 6;
 *     optional string payload_type = 7;
 *     optional bytes payload = 8;
 *     optional string LogIDNew = 9;
 *   }
 */

export const FrameType = {
  CONTROL: 0,
  DATA: 1,
} as const

export type FrameMethod = (typeof FrameType)[keyof typeof FrameType]

export const MessageType = {
  EVENT: 'event',
  CARD: 'card',
  PING: 'ping',
  PONG: 'pong',
} as const

export const HeaderKey = {
  TIMESTAMP: 'timestamp',
  NONCE: 'nonce',
  TYPE: 'type',
  MESSAGE_ID: 'message_id',
  SUM: 'sum',
  SEQ: 'seq',
  TRACE_ID: 'trace_id',
  BIZ_RT: 'biz_rt',
} as const

export interface PbHeader {
  key: string
  value: string
}

export interface PbFrame {
  seqId: bigint
  logId: bigint
  service: number
  method: number
  headers: PbHeader[]
  payloadEncoding?: string
  payloadType?: string
  payload?: Uint8Array
  logIdNew?: string
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const WIRE_VARINT = 0
const WIRE_64BIT = 1
const WIRE_BYTES = 2
const WIRE_32BIT = 5

function writeVarint(out: number[], raw: bigint) {
  let value = BigInt.asUintN(64, raw)
  while (value >= 0x80n) {
    out.push(Number((value & 0x7fn) | 0x80n))
    value >>= 7n
  }
  out.push(Number(value))
}

function writeTag(out: number[], fieldNumber: number, wireType: number) {
  writeVarint(out, BigInt((fieldNumber << 3) | wireType))
}

function writeBytes(out: number[], fieldNumber: number, bytes: Uint8Array) {
  writeTag(out, fieldNumber, WIRE_BYTES)
  writeVarint(out, BigInt(bytes.length))
  for (let i = 0; i < bytes.length; i++) out.push(bytes[i])
}

function writeString(out: number[], fieldNumber: number, value: string) {
  writeBytes(out, fieldNumber, encoder.encode(value))
}

function readVarint(buf: Uint8Array, offset: number): [bigint, number] {
  let result = 0n
  let shift = 0n
  let pos = offset
  while (pos < buf.length) {
    const byte = buf[pos++]
    result |= BigInt(byte & 0x7f) << shift
    if ((byte & 0x80) === 0) return [result, pos]
    shift += 7n
    if (shift >= 70n) throw new RangeError('Protobuf varint overflow')
  }
  throw new RangeError('Unexpected end of protobuf buffer while reading varint')
}

function readBytes(buf: Uint8Array, offset: number): [Uint8Array, number] {
  const [lenBig, next] = readVarint(buf, offset)
  const len = Number(lenBig)
  if (!Number.isSafeInteger(len) || len < 0 || next + len > buf.length) {
    throw new RangeError('Protobuf length-delimited field exceeds buffer bounds')
  }
  return [buf.subarray(next, next + len), next + len]
}

function skipField(buf: Uint8Array, offset: number, wireType: number): number {
  switch (wireType) {
    case WIRE_VARINT:
      return readVarint(buf, offset)[1]
    case WIRE_64BIT:
      if (offset + 8 > buf.length) throw new RangeError('Truncated 64-bit protobuf field')
      return offset + 8
    case WIRE_BYTES:
      return readBytes(buf, offset)[1]
    case WIRE_32BIT:
      if (offset + 4 > buf.length) throw new RangeError('Truncated 32-bit protobuf field')
      return offset + 4
    default:
      throw new RangeError(`Unsupported protobuf wire type: ${wireType}`)
  }
}

function encodeHeader(header: PbHeader): Uint8Array {
  const out: number[] = []
  writeString(out, 1, header.key)
  writeString(out, 2, header.value)
  return new Uint8Array(out)
}

function decodeHeader(buf: Uint8Array): PbHeader {
  let key = ''
  let value = ''
  let pos = 0
  while (pos < buf.length) {
    const [tag, next] = readVarint(buf, pos)
    pos = next
    const fieldNumber = Number(tag >> 3n)
    const wireType = Number(tag & 7n)
    if (fieldNumber === 1 && wireType === WIRE_BYTES) {
      const [bytes, after] = readBytes(buf, pos)
      key = decoder.decode(bytes)
      pos = after
    } else if (fieldNumber === 2 && wireType === WIRE_BYTES) {
      const [bytes, after] = readBytes(buf, pos)
      value = decoder.decode(bytes)
      pos = after
    } else {
      pos = skipField(buf, pos, wireType)
    }
  }
  return { key, value }
}

/**
 * Encodes a `pbbp2.Frame`. Fields 1–4 are always emitted because the server's
 * proto2 schema declares `SeqID`, `LogID`, `service` and `method` as required.
 */
export function encodeFrame(frame: PbFrame): Uint8Array<ArrayBuffer> {
  const out: number[] = []
  writeTag(out, 1, WIRE_VARINT)
  writeVarint(out, frame.seqId)
  writeTag(out, 2, WIRE_VARINT)
  writeVarint(out, frame.logId)
  writeTag(out, 3, WIRE_VARINT)
  writeVarint(out, BigInt(frame.service | 0))
  writeTag(out, 4, WIRE_VARINT)
  writeVarint(out, BigInt(frame.method | 0))
  for (const header of frame.headers) {
    writeBytes(out, 5, encodeHeader(header))
  }
  if (frame.payloadEncoding !== undefined) writeString(out, 6, frame.payloadEncoding)
  if (frame.payloadType !== undefined) writeString(out, 7, frame.payloadType)
  if (frame.payload !== undefined) writeBytes(out, 8, frame.payload)
  if (frame.logIdNew !== undefined) writeString(out, 9, frame.logIdNew)
  return new Uint8Array(out)
}

/** Decodes a binary `pbbp2.Frame`. Unknown fields are skipped cleanly. */
export function decodeFrame(buf: Uint8Array): PbFrame {
  const frame: PbFrame = {
    seqId: 0n,
    logId: 0n,
    service: 0,
    method: 0,
    headers: [],
  }
  let pos = 0
  while (pos < buf.length) {
    const [tag, next] = readVarint(buf, pos)
    pos = next
    const fieldNumber = Number(tag >> 3n)
    const wireType = Number(tag & 7n)
    switch (fieldNumber) {
      case 1:
        if (wireType === WIRE_VARINT) {
          const [v, after] = readVarint(buf, pos)
          frame.seqId = BigInt.asUintN(64, v)
          pos = after
        } else {
          pos = skipField(buf, pos, wireType)
        }
        break
      case 2:
        if (wireType === WIRE_VARINT) {
          const [v, after] = readVarint(buf, pos)
          frame.logId = BigInt.asUintN(64, v)
          pos = after
        } else {
          pos = skipField(buf, pos, wireType)
        }
        break
      case 3:
        if (wireType === WIRE_VARINT) {
          const [v, after] = readVarint(buf, pos)
          frame.service = Number(BigInt.asIntN(32, v))
          pos = after
        } else {
          pos = skipField(buf, pos, wireType)
        }
        break
      case 4:
        if (wireType === WIRE_VARINT) {
          const [v, after] = readVarint(buf, pos)
          frame.method = Number(BigInt.asIntN(32, v))
          pos = after
        } else {
          pos = skipField(buf, pos, wireType)
        }
        break
      case 5:
        if (wireType === WIRE_BYTES) {
          const [bytes, after] = readBytes(buf, pos)
          frame.headers.push(decodeHeader(bytes))
          pos = after
        } else {
          pos = skipField(buf, pos, wireType)
        }
        break
      case 6:
        if (wireType === WIRE_BYTES) {
          const [bytes, after] = readBytes(buf, pos)
          frame.payloadEncoding = decoder.decode(bytes)
          pos = after
        } else {
          pos = skipField(buf, pos, wireType)
        }
        break
      case 7:
        if (wireType === WIRE_BYTES) {
          const [bytes, after] = readBytes(buf, pos)
          frame.payloadType = decoder.decode(bytes)
          pos = after
        } else {
          pos = skipField(buf, pos, wireType)
        }
        break
      case 8:
        if (wireType === WIRE_BYTES) {
          const [bytes, after] = readBytes(buf, pos)
          // Copy slice so retaining payload does not pin the entire WebSocket frame buffer
          frame.payload = bytes.slice()
          pos = after
        } else {
          pos = skipField(buf, pos, wireType)
        }
        break
      case 9:
        if (wireType === WIRE_BYTES) {
          const [bytes, after] = readBytes(buf, pos)
          frame.logIdNew = decoder.decode(bytes)
          pos = after
        } else {
          pos = skipField(buf, pos, wireType)
        }
        break
      default:
        pos = skipField(buf, pos, wireType)
    }
  }
  return frame
}

export function getHeader(frame: Pick<PbFrame, 'headers'>, key: string): string | undefined {
  for (const h of frame.headers) {
    if (h.key === key) return h.value
  }
  return undefined
}

export function createPingFrame(serviceId: number): Uint8Array<ArrayBuffer> {
  return encodeFrame({
    seqId: 0n,
    logId: 0n,
    service: serviceId,
    method: FrameType.CONTROL,
    headers: [{ key: HeaderKey.TYPE, value: MessageType.PING }],
  })
}

export function createAckFrame(
  request: PbFrame,
  statusCode: number,
  bizRtMs: number,
  data?: unknown,
): Uint8Array<ArrayBuffer> {
  const ackBody: { code: number; headers: Record<string, string>; data?: string } = {
    code: statusCode,
    headers: {},
  }
  if (data !== undefined) {
    ackBody.data = Buffer.from(JSON.stringify(data), 'utf8').toString('base64')
  }
  return encodeFrame({
    seqId: request.seqId,
    logId: request.logId,
    service: request.service,
    method: request.method,
    headers: [...request.headers, { key: HeaderKey.BIZ_RT, value: String(Math.max(0, Math.round(bizRtMs))) }],
    payloadEncoding: request.payloadEncoding,
    payloadType: request.payloadType,
    payload: encoder.encode(JSON.stringify(ackBody)),
    logIdNew: request.logIdNew,
  })
}

interface PendingChunks {
  parts: Array<Uint8Array | undefined>
  received: number
  createdAt: number
}

const MAX_PARTS = 1024

/** Reassembles multi-part Feishu WS payloads split across frames with headers `message_id`, `sum`, `seq`. */
export class FrameAssembler {
  private readonly cache = new Map<string, PendingChunks>()

  constructor(private readonly ttlMs = 15_000) {}

  combine(messageId: string, sum: number, seq: number, payload: Uint8Array, now = Date.now()): Uint8Array | undefined {
    this.sweep(now)
    if (!messageId || !Number.isInteger(sum) || sum <= 1) return payload
    if (sum > MAX_PARTS || !Number.isInteger(seq) || seq < 0 || seq >= sum) return undefined

    let entry = this.cache.get(messageId)
    if (!entry || entry.parts.length !== sum) {
      entry = { parts: new Array<Uint8Array | undefined>(sum), received: 0, createdAt: now }
      this.cache.set(messageId, entry)
    }
    if (entry.parts[seq] === undefined) entry.received++
    entry.parts[seq] = payload

    if (entry.received < sum) return undefined
    this.cache.delete(messageId)

    let total = 0
    for (const part of entry.parts) total += part!.length
    const merged = new Uint8Array(total)
    let offset = 0
    for (const part of entry.parts) {
      merged.set(part!, offset)
      offset += part!.length
    }
    return merged
  }

  get size() {
    return this.cache.size
  }

  clear() {
    this.cache.clear()
  }

  private sweep(now: number) {
    for (const [key, entry] of this.cache) {
      if (now - entry.createdAt >= this.ttlMs) this.cache.delete(key)
    }
  }
}
