import { h } from '@luckylillia-dev/plugin-sdk'
import type {
  Bot,
  Context,
  Feature,
  Http,
  NeutralEvent,
  NeutralList,
  NeutralResource,
  SendOptions,
  Universal,
} from '@luckylillia-dev/plugin-sdk'
import type { FeishuApi, RequestOptions } from './api.js'
import { decodeApiMessage, decodeFeishuEnvelope, type DecodeContext, type EventData } from './decode.js'
import { MessageEncoder, type EncoderHost } from './encode.js'
import { detectUserIdType, isDirectChannel, privateChannel, stripPrivate } from './ids.js'
import type { MediaStore } from './media.js'
import type {
  FeishuApiMessage,
  FeishuBotInfo,
  FeishuChat,
  FeishuChatMember,
  FeishuContactUser,
  FeishuEventEnvelope,
  FeishuReactionItem,
  MessageReceiveEvent,
} from './types.js'

/** Satori's Status, which the SDK exports as a type only */
export const Status = {
  OFFLINE: 0,
  ONLINE: 1,
  CONNECT: 2,
  DISCONNECT: 3,
  RECONNECT: 4,
} as const satisfies Record<string, Universal.Status>

/**
 * Typed Feishu / Lark Open Platform REST helper exposed on `bot.internal`:
 * `internalOf(bot, 'feishu')?.post('/im/v1/messages', body, { receive_id_type: 'chat_id' })`
 */
export interface FeishuInternal {
  request<T = any>(method: string, path: string, options?: RequestOptions): Promise<T>
  get<T = any>(path: string, params?: RequestOptions['params']): Promise<T>
  post<T = any>(path: string, data?: RequestOptions['data'], params?: RequestOptions['params']): Promise<T>
  put<T = any>(path: string, data?: RequestOptions['data'], params?: RequestOptions['params']): Promise<T>
  patch<T = any>(path: string, data?: RequestOptions['data'], params?: RequestOptions['params']): Promise<T>
  delete<T = any>(path: string, params?: RequestOptions['params']): Promise<T>
  [method: string]: (...args: any[]) => Promise<any>
}

export interface BotOptions {
  media?: MediaStore
}

const MAX_CHAT_TYPE_CACHE = 5000
const MAX_REACTION_CACHE = 2000

/** One Feishu / Lark app bot, supporting DM (`p2p`) and flat groups (`group`). */
export class FeishuBot implements Bot, EncoderHost {
  readonly platform = 'feishu'
  selfId: string
  sid: string
  status: Universal.Status = Status.CONNECT
  readonly features: readonly Feature[] = [
    'guild.plain',
    'message.markdown',
    'message.button',
    'message.card',
    'message.proactive',
  ]
  user: NeutralResource
  readonly internal: FeishuInternal
  loggedIn = false
  private sn = 0
  private readonly chatTypes = new Map<string, 'p2p' | 'group'>()
  /** `${messageId}:${emoji}` -> bot's reaction_id for fast deleteReaction */
  private readonly reactionIds = new Map<string, string>()

  constructor(
    readonly ctx: Context,
    readonly api: FeishuApi,
    readonly http: Http,
    appId: string,
    private readonly options: BotOptions = {},
  ) {
    this.selfId = appId
    this.sid = `${this.platform}:${this.selfId}`
    this.user = { id: this.selfId, name: appId, is_bot: true }
    this.internal = createInternal(api)
  }

  get decodeContext(): DecodeContext {
    return {
      selfId: this.selfId,
      media: this.options.media,
      chatTypeOf: chatId => this.chatTypes.get(chatId),
    }
  }

  warn(message: string) {
    this.ctx.logger('feishu').warn(message)
  }

  setStatus(status: Universal.Status) {
    if (this.status === status) return
    this.status = status
    this.ctx.parallel('bot/status', this).catch(e => this.warn(String(e)))
  }

  /** Applies `/open-apis/bot/v3/info` metadata to this bot instance. */
  applyBotInfo(info: FeishuBotInfo) {
    this.selfId = info.open_id
    this.sid = `${this.platform}:${this.selfId}`
    this.user = {
      id: this.selfId,
      name: info.app_name || this.selfId,
      nick: info.app_name,
      avatar: info.avatar_url,
      is_bot: true,
    }
    this.loggedIn = true
  }

  /** Fetches `/open-apis/bot/v3/info` and populates the bot's `open_id` as `selfId`. */
  async login(signal?: AbortSignal): Promise<FeishuBotInfo> {
    const info = await this.api.getBotInfo(signal)
    this.applyBotInfo(info)
    return info
  }

  private rememberChatType(chatId: string | undefined, chatType: string | undefined) {
    if (!chatId || (chatType !== 'p2p' && chatType !== 'group')) return
    this.chatTypes.set(chatId, chatType)
    if (this.chatTypes.size > MAX_CHAT_TYPE_CACHE) {
      const oldest = this.chatTypes.keys().next().value
      if (oldest !== undefined) this.chatTypes.delete(oldest)
    }
  }

  event(data: EventData): NeutralEvent {
    return {
      sn: ++this.sn,
      self_id: this.selfId,
      platform: this.platform,
      timestamp: Date.now(),
      login: { sn: 1, user: this.user, platform: this.platform, status: this.status },
      referrer: undefined,
      ...data,
    } as NeutralEvent
  }

  private async dispatch(events: EventData[]) {
    for (const data of events) await this.ctx.bots.dispatch(this, this.event(data))
  }

  /** Processes one Feishu WS event or card callback envelope. */
  async handleEvent(envelope: FeishuEventEnvelope, _frameType: 'event' | 'card' = 'event'): Promise<void> {
    const eventType = envelope.header?.event_type
    if (!eventType) return

    if (eventType === 'im.message.receive_v1') {
      const msg = (envelope.event as MessageReceiveEvent | undefined)?.message
      this.rememberChatType(msg?.chat_id, msg?.chat_type)
    }

    await this.dispatch([{
      type: 'internal',
      _type: `feishu/${eventType}`,
      _data: envelope,
    }])

    const events = await decodeFeishuEnvelope(envelope, this.decodeContext)
    if (events.length) await this.dispatch(events)
  }

  dispose() {
    this.chatTypes.clear()
    this.reactionIds.clear()
  }

  async sendMessage(channelId: string, content: h.Fragment, options: SendOptions = {}): Promise<NeutralResource[]> {
    const elements = h.normalize(content)
    if (options.quote) elements.unshift(h('quote', { id: options.quote }))
    const outgoing = await this.ctx.bots.beforeSend(this, channelId, elements, options)
    if (!outgoing.length) return []
    return new MessageEncoder(this, channelId).send(outgoing)
  }

  sendPrivateMessage(userId: string, content: h.Fragment, options?: SendOptions): Promise<NeutralResource[]> {
    return this.sendMessage(privateChannel(userId), content, options)
  }

  async getMessage(_channelId: string, messageId: string): Promise<NeutralResource> {
    const data = await this.api.request<{ items?: FeishuApiMessage[] }>(
      'GET',
      `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`,
    )
    const msg = data.items?.[0]
    if (!msg) throw new Error(`未找到消息 ${messageId}`)
    return decodeApiMessage(msg, { ...this.decodeContext, media: undefined })
  }

  /**
   * Edits a sent message:
   * - Card / markdown / button content -> `PATCH /open-apis/im/v1/messages/:message_id`
   * - Plain text / rich text (`post`) -> `PUT /open-apis/im/v1/messages/:message_id`
   */
  async editMessage(channelId: string, messageId: string, content: h.Fragment): Promise<void> {
    const elements = h.normalize(content)
    const outgoing = await this.ctx.bots.beforeSend(this, channelId, elements)
    if (!outgoing.length) return
    const payload = await new MessageEncoder(this, channelId).encodeSingle(outgoing)
    if (!payload) return

    const path = `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`
    if (payload.msg_type === 'interactive') {
      await this.api.request('PATCH', path, { data: { content: payload.content } })
    } else if (payload.msg_type === 'text' || payload.msg_type === 'post') {
      await this.api.request('PUT', path, { data: { msg_type: payload.msg_type, content: payload.content } })
    } else {
      throw new Error(`飞书不支持编辑 ${payload.msg_type} 类型的消息，仅支持文本、富文本和互动卡片`)
    }
  }

  async deleteMessage(_channelId: string, messageId: string): Promise<void> {
    await this.api.request('DELETE', `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`)
  }

  async getMessageList(
    channelId: string,
    next?: string,
    _direction?: string,
    limit?: number,
    order?: 'asc' | 'desc',
  ): Promise<NeutralList> {
    const containerId = stripPrivate(channelId)
    const sortType = order === 'asc' ? 'ByCreateTimeAsc' : 'ByCreateTimeDesc'
    const data = await this.api.request<{ items?: FeishuApiMessage[]; page_token?: string; has_more?: boolean }>(
      'GET',
      '/open-apis/im/v1/messages',
      {
        params: {
          container_id_type: 'chat',
          container_id: containerId,
          sort_type: sortType,
          page_size: limit ?? 20,
          page_token: next,
        },
      },
    )
    const messages = await Promise.all(
      (data.items ?? []).map(item => decodeApiMessage(item, { ...this.decodeContext, media: undefined })),
    )
    return {
      data: messages,
      next: data.has_more && data.page_token ? data.page_token : undefined,
    }
  }

  async getUser(userId: string): Promise<NeutralResource> {
    const userIdType = detectUserIdType(userId)
    const data = await this.api.request<{ user?: FeishuContactUser }>(
      'GET',
      `/open-apis/contact/v3/users/${encodeURIComponent(userId)}`,
      { params: { user_id_type: userIdType } },
    )
    const u = data.user
    if (!u) return { id: userId }
    return {
      id: u.open_id || u.user_id || u.union_id || userId,
      name: u.name || u.en_name || userId,
      nick: u.nickname || u.name,
      avatar: u.avatar?.avatar_240 || u.avatar?.avatar_origin || u.avatar?.avatar_72,
    }
  }

  async getGuild(guildId: string): Promise<NeutralResource> {
    const chat = await this.api.request<FeishuChat>('GET', `/open-apis/im/v1/chats/${encodeURIComponent(guildId)}`)
    return {
      id: chat.chat_id || guildId,
      name: chat.name,
      avatar: chat.avatar,
    }
  }

  async getGuildList(next?: string): Promise<NeutralList> {
    const data = await this.api.request<{ items?: FeishuChat[]; page_token?: string; has_more?: boolean }>(
      'GET',
      '/open-apis/im/v1/chats',
      { params: { page_size: 50, page_token: next } },
    )
    return {
      data: (data.items ?? []).map(chat => ({
        id: chat.chat_id,
        name: chat.name,
        avatar: chat.avatar,
      })),
      next: data.has_more && data.page_token ? data.page_token : undefined,
    }
  }

  async getChannel(channelId: string): Promise<NeutralResource> {
    if (isDirectChannel(channelId)) {
      const raw = stripPrivate(channelId)
      if (raw.startsWith('oc_')) {
        const chat = await this.api.request<FeishuChat>('GET', `/open-apis/im/v1/chats/${encodeURIComponent(raw)}`).catch(() => undefined)
        return { id: channelId, type: 1, name: chat?.name }
      }
      return { id: channelId, type: 1 }
    }
    const chat = await this.api.request<FeishuChat>('GET', `/open-apis/im/v1/chats/${encodeURIComponent(channelId)}`)
    return {
      id: chat.chat_id || channelId,
      type: 0,
      name: chat.name,
    }
  }

  async getChannelList(guildId: string): Promise<NeutralList> {
    return { data: [await this.getChannel(guildId)] }
  }

  async createDirectChannel(userId: string): Promise<NeutralResource> {
    return { id: privateChannel(userId), type: 1 }
  }

  async getGuildMember(guildId: string, userId: string): Promise<NeutralResource> {
    const [chat, user] = await Promise.all([
      this.api.request<FeishuChat>('GET', `/open-apis/im/v1/chats/${encodeURIComponent(guildId)}`, {
        params: { user_id_type: detectUserIdType(userId) },
      }).catch(() => undefined),
      this.getUser(userId).catch((): NeutralResource => ({ id: userId })),
    ])
    const isOwner = Boolean(chat?.owner_id && chat.owner_id === userId)
    const role = isOwner ? 'owner' : 'member'
    return {
      user,
      nick: user.nick ?? user.name,
      roles: [{ id: role, name: role }],
    }
  }

  async getGuildMemberList(guildId: string, next?: string): Promise<NeutralList> {
    const data = await this.api.request<{ items?: FeishuChatMember[]; page_token?: string; has_more?: boolean }>(
      'GET',
      `/open-apis/im/v1/chats/${encodeURIComponent(guildId)}/members`,
      { params: { member_id_type: 'open_id', page_size: 50, page_token: next } },
    )
    return {
      data: (data.items ?? []).map(m => ({
        user: { id: m.member_id, name: m.name, nick: m.name },
        nick: m.name,
      })),
      next: data.has_more && data.page_token ? data.page_token : undefined,
    }
  }

  async createReaction(_channelId: string, messageId: string, emoji: string): Promise<void> {
    const data = await this.api.request<{ reaction_id?: string }>(
      'POST',
      `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`,
      { data: { reaction_type: { emoji_type: emoji } } },
    )
    if (data?.reaction_id) {
      this.reactionIds.set(`${messageId}:${emoji}`, data.reaction_id)
      if (this.reactionIds.size > MAX_REACTION_CACHE) {
        const oldest = this.reactionIds.keys().next().value
        if (oldest !== undefined) this.reactionIds.delete(oldest)
      }
    }
  }

  async deleteReaction(_channelId: string, messageId: string, emoji: string): Promise<void> {
    const cacheKey = `${messageId}:${emoji}`
    let reactionId = this.reactionIds.get(cacheKey)
    if (!reactionId) {
      const data = await this.api.request<{ items?: FeishuReactionItem[] }>(
        'GET',
        `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`,
        { params: { reaction_type: emoji, user_id_type: 'open_id', page_size: 50 } },
      )
      const mine = (data.items ?? []).find(
        item => item.operator?.operator_id === this.selfId || item.operator?.operator_type === 'app',
      )
      reactionId = mine?.reaction_id
    }
    if (!reactionId) return
    await this.api.request(
      'DELETE',
      `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(reactionId)}`,
    )
    this.reactionIds.delete(cacheKey)
  }

  async getReactionList(_channelId: string, messageId: string, emoji: string, next?: string): Promise<NeutralList> {
    const data = await this.api.request<{ items?: FeishuReactionItem[]; page_token?: string; has_more?: boolean }>(
      'GET',
      `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`,
      {
        params: {
          reaction_type: emoji || undefined,
          user_id_type: 'open_id',
          page_size: 50,
          page_token: next,
        },
      },
    )
    return {
      data: (data.items ?? []).map(item => ({
        id: item.operator?.operator_id ?? '',
        is_bot: item.operator?.operator_type === 'app',
      })),
      next: data.has_more && data.page_token ? data.page_token : undefined,
    }
  }
}

function createInternal(api: FeishuApi): FeishuInternal {
  return {
    request: (method, path, options) => api.request(method, path, options),
    get: (path, params) => api.request('GET', path, { params }),
    post: (path, data, params) => api.request('POST', path, { data, params }),
    put: (path, data, params) => api.request('PUT', path, { data, params }),
    patch: (path, data, params) => api.request('PATCH', path, { data, params }),
    delete: (path, params) => api.request('DELETE', path, { params }),
  }
}
