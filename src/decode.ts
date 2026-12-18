import { h } from '@luckylillia-dev/plugin-sdk'
import type { NeutralEvent, NeutralResource, NeutralUser } from '@luckylillia-dev/plugin-sdk'
import { decodeActionButton, decodeCommandButton } from './buttons.js'
import { parseFeishuTimestamp, pickUserId, privateChannel } from './ids.js'
import type { MediaStore } from './media.js'
import type {
  CardActionTriggerEvent,
  ChatMemberBotEvent,
  ChatMemberUserEvent,
  FeishuApiMessage,
  FeishuEventEnvelope,
  FeishuEventMessage,
  FeishuMention,
  MessageReactionEvent,
  MessageRecalledEvent,
  MessageReceiveEvent,
  PostBody,
  PostElement,
} from './types.js'

export interface DecodeContext {
  selfId: string
  media?: MediaStore
  /** Known `chat_id -> 'p2p' | 'group'` lookup for events that omit `chat_type`. */
  chatTypeOf?: (chatId: string) => 'p2p' | 'group' | undefined
}

export type EventData = Partial<NeutralEvent> & { type: string }

/** Satori channel types */
const TEXT = 0
const DIRECT = 1

export function placeOf(chatId: string, chatType?: string, chatName?: string) {
  if (chatType === 'p2p') {
    return {
      channel: { id: privateChannel(chatId), type: DIRECT },
    }
  }
  return {
    channel: { id: chatId, type: TEXT, ...chatName ? { name: chatName } : {} },
    guild: { id: chatId, ...chatName ? { name: chatName } : {} },
  }
}

function buildMentionMap(mentions?: FeishuMention[]): Map<string, FeishuMention> {
  const map = new Map<string, FeishuMention>()
  if (!mentions) return map
  for (const mention of mentions) {
    if (mention.key) map.set(mention.key, mention)
  }
  return map
}

/** Replaces `@_user_N` / `@_all` placeholders in plain text with Satori `<at>` elements. */
export function decodeTextWithMentions(text: string, mentions?: FeishuMention[]): h[] {
  if (!text) return []
  const map = buildMentionMap(mentions)
  if (!map.size) return [h.text(text)]

  const keys = [...map.keys()].sort((a, b) => b.length - a.length)
  const pattern = new RegExp(keys.map(escapeRegex).join('|'), 'g')
  const elements: h[] = []
  let lastIndex = 0
  for (const match of text.matchAll(pattern)) {
    const idx = match.index!
    if (idx > lastIndex) elements.push(h.text(text.slice(lastIndex, idx)))
    const key = match[0]
    const mention = map.get(key)!
    if (key === '@_all') {
      elements.push(h('at', { type: 'all' }))
    } else {
      const id = pickUserId(mention.id)
      elements.push(id ? h('at', { id, name: mention.name }) : h.text(`@${mention.name}`))
    }
    lastIndex = idx + key.length
  }
  if (lastIndex < text.length) elements.push(h.text(text.slice(lastIndex)))
  return elements
}

function wrapPostStyle(elements: h[], styles?: string[]): h[] {
  if (!styles?.length) return elements
  let result = elements
  for (const style of styles) {
    if (style === 'bold') result = [h('b', {}, result)]
    else if (style === 'italic') result = [h('i', {}, result)]
    else if (style === 'underline') result = [h('u', {}, result)]
    else if (style === 'lineThrough') result = [h('s', {}, result)]
  }
  return result
}

function unwrapPost(parsed: Record<string, any>): PostBody {
  if (Array.isArray(parsed.content)) return parsed as PostBody
  const container = parsed.post && typeof parsed.post === 'object' ? parsed.post : parsed
  for (const locale of ['zh_cn', 'en_us', 'ja_jp']) {
    if (container[locale] && typeof container[locale] === 'object') return container[locale] as PostBody
  }
  for (const value of Object.values(container)) {
    if (value && typeof value === 'object' && Array.isArray((value as PostBody).content)) {
      return value as PostBody
    }
  }
  return {}
}

async function decodePost(
  messageId: string,
  parsed: Record<string, any>,
  mentions: FeishuMention[] | undefined,
  ctx: DecodeContext,
): Promise<h[]> {
  const body = unwrapPost(parsed)
  const mentionMap = buildMentionMap(mentions)
  const elements: h[] = []
  if (body.title) {
    elements.push(h.text(body.title))
    if (body.content?.length) elements.push(h.text('\n'))
  }
  const lines = body.content ?? []
  for (let i = 0; i < lines.length; i++) {
    if (i > 0) elements.push(h.text('\n'))
    const line = lines[i]
    if (!Array.isArray(line)) continue
    for (const node of line as PostElement[]) {
      switch (node.tag) {
        case 'text': {
          const inner = decodeTextWithMentions(node.text ?? '', mentions)
          elements.push(...wrapPostStyle(inner, node.style))
          break
        }
        case 'a': {
          const href = node.href ?? ''
          const label = node.text || href
          elements.push(href ? h('a', { href }, label) : h.text(label))
          break
        }
        case 'at': {
          const rawId = node.user_id ?? ''
          if (rawId === 'all' || rawId === '@_all') {
            elements.push(h('at', { type: 'all' }))
          } else {
            const mapped = mentionMap.get(rawId)
            const id = mapped ? pickUserId(mapped.id) : rawId
            const name = node.user_name || mapped?.name || id
            elements.push(id ? h('at', { id, name }) : h.text(`@${name}`))
          }
          break
        }
        case 'img': {
          if (node.image_key) {
            const src = await ctx.media?.url(messageId, node.image_key, 'image')
            if (src) elements.push(h('img', { src, feishuImageKey: node.image_key }))
            else elements.push(h.text('[图片]'))
          }
          break
        }
        case 'media': {
          if (node.file_key) {
            const src = await ctx.media?.url(messageId, node.file_key, 'file', 'video.mp4')
            if (src) elements.push(h('video', { src, feishuFileKey: node.file_key }))
            else elements.push(h.text('[视频]'))
          }
          break
        }
        case 'code_block':
          elements.push(h('pre', {}, node.text ?? ''))
          break
        case 'md':
          elements.push(...decodeTextWithMentions(node.text ?? '', mentions))
          break
        case 'hr':
          elements.push(h.text('---'))
          break
        case 'emotion':
          if (node.emoji_type) elements.push(h.text(`[${node.emoji_type}]`))
          break
        default:
          if (node.text) elements.push(h.text(node.text))
      }
    }
  }
  return elements
}

function extractCardText(parsed: Record<string, any>): string {
  const parts: string[] = []
  const title = parsed.title ?? parsed.header?.title?.content
  if (typeof title === 'string' && title.trim()) parts.push(title.trim())

  const walk = (nodes: unknown) => {
    if (!Array.isArray(nodes)) return
    for (const item of nodes) {
      if (!item || typeof item !== 'object') continue
      if (Array.isArray(item)) {
        walk(item)
        continue
      }
      const obj = item as Record<string, any>
      if (typeof obj.content === 'string' && obj.content.trim()) {
        parts.push(obj.content.trim())
      } else if (typeof obj.text === 'string' && obj.text.trim()) {
        parts.push(obj.text.trim())
      } else if (obj.text && typeof obj.text.content === 'string' && obj.text.content.trim()) {
        parts.push(obj.text.content.trim())
      }
      if (Array.isArray(obj.elements)) walk(obj.elements)
      if (Array.isArray(obj.columns)) walk(obj.columns)
    }
  }

  walk(parsed.body?.elements ?? parsed.elements)
  return parts.length ? parts.join('\n') : '[卡片]'
}

/** Decodes Feishu message content JSON + quote + mentions into Satori elements. */
export async function decodeContentElements(
  messageId: string,
  msgType: string,
  rawContent: string,
  options: { parentId?: string; mentions?: FeishuMention[] },
  ctx: DecodeContext,
): Promise<h[]> {
  const elements: h[] = []
  // Quote MUST come first so `Session.stripped` strips `<quote/>` before `<at id="selfId"/>`.
  if (options.parentId) elements.push(h('quote', { id: options.parentId }))

  let parsed: Record<string, any> = {}
  if (rawContent) {
    try {
      parsed = JSON.parse(rawContent) as Record<string, any>
    } catch {
      elements.push(h.text(rawContent))
      return elements
    }
  }

  switch (msgType) {
    case 'text':
      elements.push(...decodeTextWithMentions(String(parsed.text ?? ''), options.mentions))
      break
    case 'post':
      elements.push(...await decodePost(messageId, parsed, options.mentions, ctx))
      break
    case 'image': {
      const key = typeof parsed.image_key === 'string' ? parsed.image_key : ''
      const src = key ? await ctx.media?.url(messageId, key, 'image') : undefined
      if (src) elements.push(h('img', { src, feishuImageKey: key }))
      else elements.push(h.text('[图片]'))
      break
    }
    case 'file': {
      const key = typeof parsed.file_key === 'string' ? parsed.file_key : ''
      const fileName = typeof parsed.file_name === 'string' ? parsed.file_name : undefined
      const src = key ? await ctx.media?.url(messageId, key, 'file', fileName) : undefined
      if (src) elements.push(h('file', { src, feishuFileKey: key, ...fileName ? { title: fileName } : {} }))
      else elements.push(h.text(`[文件${fileName ? ' ' + fileName : ''}]`))
      break
    }
    case 'audio': {
      const key = typeof parsed.file_key === 'string' ? parsed.file_key : ''
      const duration = typeof parsed.duration === 'number' ? parsed.duration : undefined
      const src = key ? await ctx.media?.url(messageId, key, 'file', 'audio.opus') : undefined
      if (src) elements.push(h('audio', { src, feishuFileKey: key, ...duration !== undefined ? { duration } : {} }))
      else elements.push(h.text('[语音]'))
      break
    }
    case 'media': {
      const key = typeof parsed.file_key === 'string' ? parsed.file_key : ''
      const fileName = typeof parsed.file_name === 'string' ? parsed.file_name : 'video.mp4'
      const duration = typeof parsed.duration === 'number' ? parsed.duration : undefined
      const src = key ? await ctx.media?.url(messageId, key, 'file', fileName) : undefined
      if (src) {
        elements.push(h('video', {
          src,
          feishuFileKey: key,
          title: fileName,
          ...duration !== undefined ? { duration } : {},
        }))
      } else {
        elements.push(h.text(`[视频${parsed.file_name ? ' ' + parsed.file_name : ''}]`))
      }
      break
    }
    case 'sticker':
      elements.push(h.text('[表情]'))
      break
    case 'interactive':
      elements.push(h.text(extractCardText(parsed)))
      break
    case 'share_chat':
      elements.push(h.text(`[分享群聊${parsed.chat_id ? ' ' + parsed.chat_id : ''}]`))
      break
    case 'share_user':
      elements.push(h.text(`[分享名片${parsed.user_id ? ' ' + parsed.user_id : ''}]`))
      break
    case 'location':
      elements.push(h.text(`[位置${parsed.name ? ' ' + parsed.name : ''}]`))
      break
    case 'merge_forward':
      elements.push(h.text('[合并转发消息]'))
      break
    default:
      elements.push(h.text(`[消息:${msgType || 'unknown'}]`))
  }
  return elements
}

/** Decodes a Feishu REST `FeishuApiMessage` into a Satori `NeutralResource`. */
export async function decodeApiMessage(
  msg: FeishuApiMessage,
  ctx: DecodeContext,
  overrideElements?: h[],
): Promise<NeutralResource> {
  const mentions: FeishuMention[] | undefined = msg.mentions?.map(m => ({
    key: m.key,
    id: m.id,
    id_type: m.id_type,
    name: m.name,
  }))
  const elements = overrideElements ?? await decodeContentElements(
    msg.message_id,
    msg.msg_type,
    msg.body?.content ?? '',
    { parentId: msg.parent_id, mentions },
    ctx,
  )
  const senderId = msg.sender?.id
  const user: NeutralUser | undefined = senderId
    ? { id: senderId, is_bot: msg.sender?.sender_type === 'app' }
    : undefined
  return {
    id: msg.message_id,
    content: elements.join(''),
    created_at: parseFeishuTimestamp(msg.create_time),
    ...msg.update_time ? { updated_at: parseFeishuTimestamp(msg.update_time) } : {},
    ...user ? { user } : {},
    ...msg.parent_id ? { quote: { id: msg.parent_id } } : {},
  }
}

export async function decodeMessageReceive(
  event: MessageReceiveEvent,
  ctx: DecodeContext,
): Promise<EventData> {
  const { sender, message } = event
  const userId = pickUserId(sender?.sender_id)
  const user: NeutralUser = {
    id: userId,
    is_bot: sender?.sender_type === 'app',
  }
  const where = placeOf(message.chat_id, message.chat_type)
  const elements = await decodeContentElements(
    message.message_id,
    message.message_type,
    message.content,
    { parentId: message.parent_id, mentions: message.mentions },
    ctx,
  )
  const timestamp = parseFeishuTimestamp(message.create_time)
  return {
    type: 'message-created',
    ...where,
    user,
    ...where.guild ? { member: { user } } : {},
    message: {
      id: message.message_id,
      content: elements.join(''),
      created_at: timestamp,
      ...message.parent_id ? { quote: { id: message.parent_id } } : {},
    },
    timestamp,
  }
}

export function decodeMessageRecalled(event: MessageRecalledEvent, ctx: DecodeContext): EventData {
  const chatType = ctx.chatTypeOf?.(event.chat_id)
  const where = placeOf(event.chat_id, chatType)
  return {
    type: 'message-deleted',
    ...where,
    message: { id: event.message_id },
    timestamp: parseFeishuTimestamp(event.recall_time),
  }
}

export function decodeReactionEvent(
  event: MessageReactionEvent,
  type: 'reaction-added' | 'reaction-removed',
  ctx: DecodeContext,
): EventData {
  const rawOperator = event.operator?.operator_id ?? event.user_id ?? event.operator_id
  const userId = pickUserId(rawOperator)
  const isBot = (event.operator?.operator_type ?? event.operator_type) === 'app'
  const user: NeutralUser | undefined = userId ? { id: userId, is_bot: isBot } : undefined
  const chatId = event.chat_id ?? ''
  const chatType = event.chat_type ?? (chatId ? ctx.chatTypeOf?.(chatId) : undefined)
  const where = chatId ? placeOf(chatId, chatType) : {}
  const emoji = event.reaction_type?.emoji_type ?? ''
  return {
    type,
    ...where,
    ...user ? { user } : {},
    message: { id: event.message_id },
    emoji: { id: emoji, name: emoji },
    timestamp: parseFeishuTimestamp(event.action_time),
  }
}

export function decodeBotGuildEvent(
  event: ChatMemberBotEvent,
  type: 'guild-added' | 'guild-removed',
  headerTime?: string,
): EventData {
  const opId = pickUserId(event.operator_id)
  const where = placeOf(event.chat_id, 'group', event.name)
  return {
    type,
    ...where,
    ...opId ? { operator: { id: opId } } : {},
    timestamp: parseFeishuTimestamp(headerTime),
  }
}

export function decodeGuildMemberEvents(
  event: ChatMemberUserEvent,
  type: 'guild-member-added' | 'guild-member-removed',
  headerTime?: string,
): EventData[] {
  const opId = pickUserId(event.operator_id)
  const operator: NeutralUser | undefined = opId ? { id: opId } : undefined
  const where = placeOf(event.chat_id, 'group', event.name)
  const timestamp = parseFeishuTimestamp(headerTime)
  return (event.users ?? []).map((u) => {
    const id = pickUserId(u.user_id)
    const user: NeutralUser = { id, name: u.name, nick: u.name }
    return {
      type,
      ...where,
      user,
      member: { user, nick: u.name },
      ...operator ? { operator } : {},
      timestamp,
    }
  })
}

export function decodeCardAction(
  event: CardActionTriggerEvent,
  ctx: DecodeContext,
  headerTime?: string,
): EventData {
  const userId = pickUserId(event.operator)
  const user: NeutralUser = { id: userId }
  const chatId = event.context?.open_chat_id
  const chatType = chatId ? ctx.chatTypeOf?.(chatId) : 'p2p'
  const where = chatId
    ? placeOf(chatId, chatType)
    : { channel: { id: privateChannel(userId), type: DIRECT } }
  const timestamp = parseFeishuTimestamp(headerTime)
  const messageId = event.context?.open_message_id ?? event.token ?? ''

  const commandText = decodeCommandButton(event.action?.value)
  if (commandText !== undefined) {
    return {
      type: 'message-created',
      ...where,
      user,
      ...where.guild ? { member: { user } } : {},
      message: {
        id: messageId,
        content: h.escape(commandText),
        created_at: timestamp,
      },
      timestamp,
    }
  }

  return {
    type: 'interaction/button',
    ...where,
    user,
    ...where.guild ? { member: { user } } : {},
    button: decodeActionButton(event.action),
    message: { id: messageId },
    timestamp,
  }
}

/** Dispatches any Feishu v2 event envelope into zero or more Satori `EventData` objects. */
export async function decodeFeishuEnvelope(
  envelope: FeishuEventEnvelope,
  ctx: DecodeContext,
): Promise<EventData[]> {
  const type = envelope.header?.event_type
  const event = envelope.event
  if (!type || !event) return []

  switch (type) {
    case 'im.message.receive_v1':
      return [await decodeMessageReceive(event as MessageReceiveEvent, ctx)]
    case 'im.message.recalled_v1':
      return [decodeMessageRecalled(event as MessageRecalledEvent, ctx)]
    case 'im.message.reaction.created_v1':
      return [decodeReactionEvent(event as MessageReactionEvent, 'reaction-added', ctx)]
    case 'im.message.reaction.deleted_v1':
      return [decodeReactionEvent(event as MessageReactionEvent, 'reaction-removed', ctx)]
    case 'im.chat.member.bot.added_v1':
      return [decodeBotGuildEvent(event as ChatMemberBotEvent, 'guild-added', envelope.header.create_time)]
    case 'im.chat.member.bot.deleted_v1':
      return [decodeBotGuildEvent(event as ChatMemberBotEvent, 'guild-removed', envelope.header.create_time)]
    case 'im.chat.member.user.added_v1':
      return decodeGuildMemberEvents(event as ChatMemberUserEvent, 'guild-member-added', envelope.header.create_time)
    case 'im.chat.member.user.deleted_v1':
      return decodeGuildMemberEvents(event as ChatMemberUserEvent, 'guild-member-removed', envelope.header.create_time)
    case 'card.action.trigger':
      return [decodeCardAction(event as CardActionTriggerEvent, ctx, envelope.header.create_time)]
    default:
      return []
  }
}

export function eventMessageTimestamp(envelope: FeishuEventEnvelope): number | undefined {
  const type = envelope.header?.event_type
  // Interactive card actions stay valid even across reconnects
  if (type === 'card.action.trigger') return undefined
  if (type === 'im.message.receive_v1') {
    const msg = (envelope.event as MessageReceiveEvent | undefined)?.message
    if (msg?.create_time) return parseFeishuTimestamp(msg.create_time)
  }
  if (envelope.header?.create_time) return parseFeishuTimestamp(envelope.header.create_time)
  return undefined
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
