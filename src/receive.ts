import type { Context } from '@luckylillia-dev/plugin-sdk'
import { eventMessageTimestamp } from './decode.js'
import type { FeishuEventEnvelope } from './types.js'

type Logger = ReturnType<Context['logger']>

/** Events older than this when the plugin started are dropped (except interactive card actions). */
export const STALE_AFTER = 5 * 60

export interface QueueConsumer {
  handleEvent(envelope: FeishuEventEnvelope, frameType: 'event' | 'card'): Promise<void>
}

/**
 * Serializes inbound Feishu events so plugins observe messages in order,
 * while dropping stale offline backlog messages older than `STALE_AFTER` seconds
 * (always preserving interactive card actions).
 */
export class UpdateQueue {
  private tail: Promise<void> = Promise.resolve()
  private readonly sinceMs: number
  private skipped = 0

  constructor(
    private readonly consumer: QueueConsumer,
    private readonly logger: Logger,
    startedAt = Date.now(),
  ) {
    this.sinceMs = startedAt - STALE_AFTER * 1000
  }

  push(envelope: FeishuEventEnvelope, frameType: 'event' | 'card' = 'event') {
    if (frameType !== 'card') {
      const ts = eventMessageTimestamp(envelope)
      if (ts !== undefined && ts < this.sinceMs) {
        if (!this.skipped++) {
          this.logger.info('跳过机器人启动前超过 %d 分钟的旧消息', STALE_AFTER / 60)
        }
        return
      }
    }
    this.tail = this.tail.then(() => this.consumer.handleEvent(envelope, frameType)).catch((e) => {
      const eventId = envelope.header?.event_id ?? 'unknown'
      this.logger.warn('处理飞书事件 %s 失败: %s', eventId, (e as Error).message)
    })
  }

  idle(): Promise<void> {
    return this.tail
  }
}
