import { describe, expect, it } from 'vitest'
import {
  createAckFrame,
  createPingFrame,
  decodeFrame,
  encodeFrame,
  FrameAssembler,
  FrameType,
  getHeader,
  HeaderKey,
  MessageType,
  type PbFrame,
} from '../src/protobuf.js'

describe('pbbp2 protobuf codec', () => {
  it('round-trips all fields including >53-bit uint64 SeqID/LogID, headers, UTF-8 strings, and binary payload', () => {
    const input: PbFrame = {
      seqId: 18446744073709551610n,
      logId: 900719925474099999n,
      service: 33554432,
      method: FrameType.DATA,
      headers: [
        { key: HeaderKey.TYPE, value: MessageType.EVENT },
        { key: HeaderKey.MESSAGE_ID, value: 'evt_中文_123' },
        { key: HeaderKey.SUM, value: '2' },
        { key: HeaderKey.SEQ, value: '0' },
      ],
      payloadEncoding: 'utf-8',
      payloadType: 'json',
      payload: new Uint8Array([0, 1, 2, 127, 128, 255]),
      logIdNew: 'log_2026_abc',
    }
    const wire = encodeFrame(input)
    const decoded = decodeFrame(wire)
    expect(decoded.seqId).toBe(input.seqId)
    expect(decoded.logId).toBe(input.logId)
    expect(decoded.service).toBe(input.service)
    expect(decoded.method).toBe(input.method)
    expect(decoded.headers).toEqual(input.headers)
    expect(decoded.payloadEncoding).toBe('utf-8')
    expect(decoded.payloadType).toBe('json')
    expect(decoded.payload).toEqual(input.payload)
    expect(decoded.logIdNew).toBe('log_2026_abc')
    expect(getHeader(decoded, HeaderKey.MESSAGE_ID)).toBe('evt_中文_123')
    expect(getHeader(decoded, 'missing')).toBeUndefined()
  })

  it('always emits proto2 required fields 1-4 even when 0, and handles negative int32', () => {
    const pingWire = createPingFrame(42)
    // Field tags 0x08 (1), 0x10 (2), 0x18 (3), 0x20 (4) must all appear on wire
    expect(pingWire[0]).toBe(0x08)
    expect(pingWire[1]).toBe(0x00)
    expect(pingWire[2]).toBe(0x10)
    expect(pingWire[3]).toBe(0x00)
    expect(pingWire[4]).toBe(0x18)
    expect(pingWire[5]).toBe(42)
    expect(pingWire[6]).toBe(0x20)
    expect(pingWire[7]).toBe(0x00)

    const decoded = decodeFrame(pingWire)
    expect(decoded).toMatchObject({
      seqId: 0n,
      logId: 0n,
      service: 42,
      method: FrameType.CONTROL,
      headers: [{ key: 'type', value: 'ping' }],
    })

    const neg = decodeFrame(encodeFrame({ seqId: 1n, logId: 2n, service: -7, method: -1, headers: [] }))
    expect(neg.service).toBe(-7)
    expect(neg.method).toBe(-1)
  })

  it('creates valid 3-second ACK frames echoing headers + biz_rt and optional base64 data', () => {
    const req: PbFrame = {
      seqId: 77n,
      logId: 88n,
      service: 42,
      method: FrameType.DATA,
      headers: [{ key: 'type', value: 'card' }, { key: 'message_id', value: 'm1' }],
      logIdNew: 'new-log-id',
    }
    const ack = decodeFrame(createAckFrame(req, 200, 12, { toast: { type: 'success', content: 'ok' } }))
    expect(ack.seqId).toBe(77n)
    expect(ack.logId).toBe(88n)
    expect(ack.logIdNew).toBe('new-log-id')
    expect(getHeader(ack, HeaderKey.BIZ_RT)).toBe('12')
    const body = JSON.parse(Buffer.from(ack.payload!).toString('utf8'))
    expect(body.code).toBe(200)
    expect(JSON.parse(Buffer.from(body.data, 'base64').toString('utf8'))).toEqual({
      toast: { type: 'success', content: 'ok' },
    })
  })

  it('skips unknown fields of wire types 0, 1, 2, 5 and rejects malformed buffers', () => {
    const base = encodeFrame({ seqId: 3n, logId: 4n, service: 5, method: 1, headers: [] })
    // Append unknown fields: field 10 varint, field 11 64-bit, field 12 bytes, field 13 32-bit
    const extras = new Uint8Array([
      (10 << 3) | 0, 150, 1,
      (11 << 3) | 1, 1, 2, 3, 4, 5, 6, 7, 8,
      (12 << 3) | 2, 3, 65, 66, 67,
      (13 << 3) | 5, 9, 10, 11, 12,
    ])
    const combined = new Uint8Array(base.length + extras.length)
    combined.set(base, 0)
    combined.set(extras, base.length)
    expect(decodeFrame(combined)).toMatchObject({ seqId: 3n, logId: 4n, service: 5, method: 1 })

    // Unsupported wire type 3
    expect(() => decodeFrame(new Uint8Array([(1 << 3) | 3]))).toThrow()
    // Truncated bytes field
    expect(() => decodeFrame(new Uint8Array([(8 << 3) | 2, 10, 1, 2]))).toThrow()
  })
})

describe('FrameAssembler', () => {
  it('passes through single-part frames immediately', () => {
    const asm = new FrameAssembler()
    const p = Buffer.from('hello')
    expect(asm.combine('m1', 1, 0, p)).toBe(p)
    expect(asm.size).toBe(0)
  })

  it('reassembles out-of-order chunks and tolerates duplicates', () => {
    const asm = new FrameAssembler()
    expect(asm.combine('m2', 3, 2, Buffer.from('CCC'))).toBeUndefined()
    expect(asm.combine('m2', 3, 0, Buffer.from('AAA'))).toBeUndefined()
    // Duplicate chunk 0
    expect(asm.combine('m2', 3, 0, Buffer.from('AAA'))).toBeUndefined()
    const merged = asm.combine('m2', 3, 1, Buffer.from('BBB'))
    expect(Buffer.from(merged!).toString('utf8')).toBe('AAABBBCCC')
    expect(asm.size).toBe(0)
  })

  it('evicts stale incomplete frames after TTL and ignores out-of-range seq', () => {
    const asm = new FrameAssembler(1000)
    expect(asm.combine('bad', 2, 5, Buffer.from('x'))).toBeUndefined()
    expect(asm.combine('stale', 2, 0, Buffer.from('A'), 1000)).toBeUndefined()
    expect(asm.size).toBe(1)
    // Trigger sweep at t=2500
    expect(asm.combine('fresh', 1, 0, Buffer.from('Z'), 2500)).toEqual(Buffer.from('Z'))
    expect(asm.size).toBe(0)
  })
})
