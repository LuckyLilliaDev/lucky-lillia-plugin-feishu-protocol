import type { UserIdSet } from './types.js'

/**
 * Feishu channel ID conventions:
 * - DM (`chat_type === 'p2p'`): `private:<chat_id>` (or `private:<open_id>` from `sendPrivateMessage`)
 * - Group (`chat_type === 'group'`): `<chat_id>` (same as `guild.id`, with `guild.plain` feature)
 */

export const PRIVATE_PREFIX = 'private:'

export type ReceiveIdType = 'chat_id' | 'open_id' | 'union_id' | 'user_id'

export interface ReceiveTarget {
  receive_id_type: ReceiveIdType
  receive_id: string
}

export function privateChannel(id: string): string {
  return id.startsWith(PRIVATE_PREFIX) ? id : PRIVATE_PREFIX + id
}

export function isDirectChannel(channelId: string): boolean {
  return channelId.startsWith(PRIVATE_PREFIX)
}

export function stripPrivate(channelId: string): string {
  return channelId.startsWith(PRIVATE_PREFIX) ? channelId.slice(PRIVATE_PREFIX.length) : channelId
}

export function detectUserIdType(userId: string): 'open_id' | 'union_id' | 'user_id' {
  if (userId.startsWith('ou_')) return 'open_id'
  if (userId.startsWith('on_')) return 'union_id'
  return 'user_id'
}

/** Resolves a Satori channel ID (`private:oc_...`, `private:ou_...`, `oc_...`) to Feishu's `receive_id_type` & `receive_id`. */
export function parseReceiveTarget(channelId: string): ReceiveTarget {
  const raw = stripPrivate(channelId)
  if (raw.startsWith('oc_')) return { receive_id_type: 'chat_id', receive_id: raw }
  if (raw.startsWith('ou_')) return { receive_id_type: 'open_id', receive_id: raw }
  if (raw.startsWith('on_')) return { receive_id_type: 'union_id', receive_id: raw }
  if (channelId.startsWith(PRIVATE_PREFIX)) return { receive_id_type: 'user_id', receive_id: raw }
  return { receive_id_type: 'chat_id', receive_id: raw }
}

/** Picks the canonical Satori user ID (`open_id` first, matching `/open-apis/bot/v3/info`). */
export function pickUserId(ids?: UserIdSet | string): string {
  if (!ids) return ''
  if (typeof ids === 'string') return ids
  return ids.open_id || ids.user_id || ids.union_id || ''
}

/** Normalizes Feishu timestamp strings (seconds, milliseconds, or microseconds) to milliseconds. */
export function parseFeishuTimestamp(raw?: string | number): number {
  if (raw === undefined || raw === null || raw === '') return Date.now()
  const num = Number(raw)
  if (!Number.isFinite(num) || num <= 0) return Date.now()
  if (num >= 1e14) return Math.floor(num / 1000)
  if (num >= 1e11) return Math.floor(num)
  return Math.floor(num * 1000)
}
