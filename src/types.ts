/** Feishu / Lark Open Platform API & event types. */

export interface TenantTokenResponse {
  code: number
  msg: string
  tenant_access_token?: string
  expire?: number
}

export interface FeishuBotInfo {
  activate_status?: number
  app_name?: string
  avatar_url?: string
  ip_white_list?: string[]
  open_id: string
}

export interface WsClientConfig {
  ReconnectCount?: number
  ReconnectInterval?: number
  ReconnectNonce?: number
  PingInterval?: number
}

export interface WsEndpointData {
  URL: string
  ClientConfig?: WsClientConfig
}

export interface UserIdSet {
  union_id?: string
  user_id?: string
  open_id?: string
}

export interface FeishuEventHeader {
  event_id: string
  event_type: string
  create_time?: string
  token?: string
  app_id?: string
  tenant_key?: string
}

export interface FeishuEventEnvelope<T = any> {
  schema?: string
  header: FeishuEventHeader
  event: T
}

export interface FeishuMention {
  key: string
  id?: UserIdSet | string
  id_type?: string
  name: string
  tenant_key?: string
  mentioned_type?: string
}

export interface FeishuEventSender {
  sender_id?: UserIdSet
  sender_type?: string
  tenant_key?: string
}

export interface FeishuEventMessage {
  message_id: string
  root_id?: string
  parent_id?: string
  create_time?: string
  update_time?: string
  chat_id: string
  thread_id?: string
  chat_type: 'p2p' | 'group' | string
  message_type: string
  content: string
  mentions?: FeishuMention[]
  user_agent?: string
}

export interface MessageReceiveEvent {
  sender: FeishuEventSender
  message: FeishuEventMessage
}

export interface MessageRecalledEvent {
  message_id: string
  chat_id: string
  recall_time?: string
  recall_type?: string
}

export interface MessageReactionEvent {
  reaction_id?: string
  message_id: string
  chat_id?: string
  chat_type?: string
  operator?: {
    operator_id?: UserIdSet | string
    operator_type?: string
  }
  /** Legacy/deleted event schema carries user_id or operator_id directly on event */
  user_id?: UserIdSet
  operator_id?: UserIdSet
  operator_type?: string
  action_time?: string
  reaction_type?: {
    emoji_type: string
  }
}

export interface ChatMemberBotEvent {
  chat_id: string
  operator_id?: UserIdSet
  external?: boolean
  operator_tenant_key?: string
  name?: string
  i18n_names?: Record<string, string>
}

export interface ChatMemberUserEvent {
  chat_id: string
  operator_id?: UserIdSet
  external?: boolean
  operator_tenant_key?: string
  name?: string
  users?: Array<{
    name?: string
    tenant_key?: string
    user_id?: UserIdSet
  }>
}

export interface CardActionTriggerEvent {
  operator?: UserIdSet & { tenant_key?: string }
  token?: string
  action?: {
    value?: Record<string, any>
    tag?: string
    option?: string
    options?: string[]
    name?: string
    form_value?: Record<string, any>
    input_value?: string
  }
  host?: string
  delivery_type?: string
  context?: {
    url?: string
    preview_token?: string
    open_message_id?: string
    open_chat_id?: string
    page_mode?: string
  }
}

/** REST API message object returned by im/v1/messages (send, reply, get, list). */
export interface FeishuApiMessage {
  message_id: string
  root_id?: string
  parent_id?: string
  thread_id?: string
  msg_type: string
  create_time?: string
  update_time?: string
  deleted?: boolean
  updated?: boolean
  chat_id?: string
  sender?: {
    id?: string
    id_type?: string
    sender_type?: string
    tenant_key?: string
  }
  body?: {
    content?: string
  }
  mentions?: Array<{
    key: string
    id: string
    id_type?: string
    name: string
    tenant_key?: string
  }>
}

export interface FeishuChat {
  chat_id: string
  avatar?: string
  name?: string
  description?: string
  owner_id?: string
  owner_id_type?: string
  chat_mode?: string
  chat_type?: string
  external?: boolean
  tenant_key?: string
}

export interface FeishuChatMember {
  member_id_type?: string
  member_id: string
  name?: string
  tenant_key?: string
}

export interface FeishuContactUser {
  union_id?: string
  user_id?: string
  open_id?: string
  name?: string
  en_name?: string
  nickname?: string
  avatar?: {
    avatar_72?: string
    avatar_240?: string
    avatar_640?: string
    avatar_origin?: string
  }
}

export interface FeishuReactionItem {
  reaction_id: string
  operator?: {
    operator_id: string
    operator_type: string
  }
  action_time?: string
  reaction_type?: {
    emoji_type: string
  }
}

export interface PostElement {
  tag: string
  text?: string
  href?: string
  user_id?: string
  user_name?: string
  image_key?: string
  file_key?: string
  emoji_type?: string
  language?: string
  style?: string[]
  un_escape?: boolean
}

export interface PostBody {
  title?: string
  content?: PostElement[][]
}
