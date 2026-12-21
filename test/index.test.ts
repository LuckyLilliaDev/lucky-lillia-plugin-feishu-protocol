import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  h,
  internalOf,
  type Bot,
  type FetchHandler,
  type Session,
  type WebUIServer,
} from '@luckylillia-dev/plugin-sdk'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import * as plugin from '../src/index.js'
import { FeishuApi, FeishuError } from '../src/api.js'
import { FrameType, getHeader, HeaderKey } from '../src/protobuf.js'
import {
  APP_ID,
  APP_SECRET,
  BOT_OPEN_ID,
  FakeFeishuServer,
  waitUntil,
} from './fakeServer.js'

function receiveEvent(overrides: {
  eventId?: string
  messageId?: string
  chatId?: string
  chatType?: 'p2p' | 'group'
  msgType?: string
  content: Record<string, unknown>
  parentId?: string
  mentions?: any[]
  createTime?: number
}) {
  const now = overrides.createTime ?? Date.now()
  return {
    schema: '2.0',
    header: {
      event_id: overrides.eventId ?? `evt_${Math.random().toString(36).slice(2)}`,
      event_type: 'im.message.receive_v1',
      create_time: String(now),
      app_id: APP_ID,
    },
    event: {
      sender: {
        sender_id: { open_id: 'ou_alice' },
        sender_type: 'user',
      },
      message: {
        message_id: overrides.messageId ?? 'om_in_1',
        parent_id: overrides.parentId,
        create_time: String(now),
        chat_id: overrides.chatId ?? 'oc_group_1',
        chat_type: overrides.chatType ?? 'group',
        message_type: overrides.msgType ?? 'text',
        content: JSON.stringify(overrides.content),
        mentions: overrides.mentions,
      },
    },
  }
}

describe('FeishuApi token management, retries, and secret redaction', () => {
  let app: TestApp
  let server: FakeFeishuServer

  beforeEach(async () => {
    server = new FakeFeishuServer()
    await server.start()
    app = await createTestApp()
  })

  afterEach(async () => {
    await app.dispose()
    await server.stop()
  })

  it('deduplicates concurrent tenant_access_token fetches and caches the token', async () => {
    const api = new FeishuApi(app.ctx.std.http, { appId: APP_ID, appSecret: APP_SECRET, baseUrl: server.baseUrl })
    const [t1, t2, t3] = await Promise.all([
      api.getTenantAccessToken(),
      api.getTenantAccessToken(),
      api.getTenantAccessToken(),
    ])
    expect(t1).toBe(t2)
    expect(t2).toBe(t3)
    expect(server.tokenRequests).toBe(1)

    // Subsequent call uses cache
    await api.getBotInfo()
    expect(server.tokenRequests).toBe(1)
  })

  it('automatically refreshes token once on 99991663 / 401 expiry and retries on 429', async () => {
    const api = new FeishuApi(app.ctx.std.http, { appId: APP_ID, appSecret: APP_SECRET, baseUrl: server.baseUrl })
    await api.getTenantAccessToken()
    expect(server.tokenRequests).toBe(1)

    // Rotate server token so cached token triggers 99991663
    server.validToken = 't-refreshed-token-2'
    const info = await api.getBotInfo()
    expect(info.open_id).toBe(BOT_OPEN_ID)
    expect(server.tokenRequests).toBe(2)

    // 429 retry with Retry-After: 0
    let attempts = 0
    server.handlers.set('GET /open-apis/im/v1/chats', () => {
      if (attempts++ === 0) {
        return { status: 429, headers: { 'retry-after': '0' }, body: { code: 99991400, msg: 'rate limited' } }
      }
      return { body: { code: 0, msg: 'ok', data: { items: [], has_more: false } } }
    })
    const res = await api.request('GET', '/open-apis/im/v1/chats')
    expect(res).toEqual({ items: [], has_more: false })
    expect(attempts).toBe(2)
  })

  it('redacts appSecret from network and API errors', async () => {
    server.handlers.set('POST /open-apis/auth/v3/tenant_access_token/internal', () => ({
      status: 400,
      body: { code: 10014, msg: `bad secret ${APP_SECRET}` },
    }))
    const api = new FeishuApi(app.ctx.std.http, { appId: APP_ID, appSecret: APP_SECRET, baseUrl: server.baseUrl })
    const err = await api.getTenantAccessToken().catch(e => e) as FeishuError
    expect(err).toBeInstanceOf(FeishuError)
    expect(err.message).not.toContain(APP_SECRET)
    expect(err.message).toContain('<secret>')
  })
})

describe('Feishu protocol plugin end-to-end', () => {
  let app: TestApp
  let server: FakeFeishuServer
  let routes: Map<string, { handler: FetchHandler; public?: boolean }>

  beforeEach(async () => {
    server = new FakeFeishuServer()
    await server.start()
    app = await createTestApp()
    routes = new Map()
    const webuiServer: WebUIServer = {
      route(prefix, handler, options) {
        routes.set(prefix, { handler, public: options?.public })
        return () => routes.delete(prefix)
      },
    }
    app.ctx.provide('webuiServer')
    app.ctx.set('webuiServer', webuiServer)
  })

  afterEach(async () => {
    await app.dispose()
    await server.stop()
  })

  async function load(config: Record<string, unknown> = {}) {
    await app.ctx.plugin(plugin, {
      domain: 'feishu',
      appId: APP_ID,
      appSecret: APP_SECRET,
      apiBase: server.baseUrl,
      mediaMaxSize: 20,
      mediaCacheDays: 7,
      ...config,
    })
    await server.waitForWs(1)
    const bot = [...app.ctx.bots].find(b => b.platform === 'feishu')!
    expect(bot).toBeDefined()
    await waitUntil(() => bot.status === 1)
    return bot
  }

  function collect(type?: string) {
    const sessions: Session[] = []
    app.ctx.on('bot/session', (session) => {
      if (session.type === 'internal') return
      if (!type || session.type === type) sessions.push(session)
    })
    return sessions
  }

  it('connects over WS, exchanges protobuf ping/pong, ACKs chunked data frames <3s, and replies to @bot quote', async () => {
    const bot = await load()
    expect(bot.sid).toBe(`feishu:${BOT_OPEN_ID}`)
    expect(bot.selfId).toBe(BOT_OPEN_ID)
    expect(bot.user?.name).toBe('Lillia Feishu')
    expect(bot.features).toEqual(expect.arrayContaining([
      'guild.plain',
      'message.markdown',
      'message.button',
      'message.card',
    ]))

    // Verify initial binary ping frame was sent
    await waitUntil(() => server.receivedFrames.some(
      f => f.method === FrameType.CONTROL && getHeader(f, HeaderKey.TYPE) === 'ping',
    ))

    // Register a message handler checking stripped @bot mention & replying with quote
    app.ctx.on('bot/message', async (session, next) => {
      if (!session.stripped.atSelf || session.stripped.content !== 'ping') return next()
      await session.reply('pong!')
    })

    // Push a 3-chunk fragmented frame to test reassembly + immediate ACK
    const env = receiveEvent({
      eventId: 'evt_chunked_1',
      messageId: 'om_ping_1',
      parentId: 'om_prev_0',
      content: { text: '@_user_1 ping' },
      mentions: [{ key: '@_user_1', id: { open_id: BOT_OPEN_ID }, name: 'Lillia Feishu' }],
    })
    const { seqId, logId } = server.pushEvent(env, 'event', 3)
    const ack = await server.waitForAck(seqId)
    expect(ack.logId).toBe(logId)
    expect(getHeader(ack, HeaderKey.BIZ_RT)).toBeDefined()
    expect(JSON.parse(Buffer.from(ack.payload!).toString('utf8'))).toMatchObject({ code: 200 })

    // Verify reply used /reply endpoint with parent message ID
    const [replyCall] = await server.waitForCall('POST', '/open-apis/im/v1/messages/om_ping_1/reply')
    expect(replyCall.body).toEqual({
      msg_type: 'text',
      content: JSON.stringify({ text: 'pong!' }),
    })

    // Duplicate event_id is ignored (not dispatched twice)
    const countBefore = server.calls.filter(c => c.path.endsWith('/reply')).length
    server.pushEvent(env, 'event', 1)
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(server.calls.filter(c => c.path.endsWith('/reply')).length).toBe(countBefore)
  })

  it('handles DM (p2p), downloads inbound media via MediaStore without leaking token, and reuses keys on resend', async () => {
    const pngBytes = Buffer.from('89504e470d0a1a0a0000', 'hex')
    server.resources.set('img_in_1', { data: pngBytes, contentType: 'image/png' })
    const bot = await load()
    const sessions = collect('message-created')

    server.pushEvent(receiveEvent({
      eventId: 'evt_dm_img',
      messageId: 'om_dm_img_1',
      chatId: 'oc_dm_1',
      chatType: 'p2p',
      msgType: 'image',
      content: { image_key: 'img_in_1' },
    }))
    await waitUntil(() => sessions.length >= 1)
    const session = sessions[0]
    expect(session.isDirect).toBe(true)
    expect(session.channelId).toBe('private:oc_dm_1')
    expect(session.guildId).toBeUndefined()
    const [img] = session.elements
    expect(img.type).toBe('img')
    expect(String(img.attrs.src)).toMatch(/^file:\/\/.*img_in_1\.png$/)
    expect(String(img.attrs.src)).not.toContain(server.validToken)
    expect(img.attrs.feishuImageKey).toBe('img_in_1')

    // Re-send back to the DM: reuses image_key without calling uploadImage
    await bot.sendMessage(session.channelId!, session.elements)
    const [sendCall] = await server.waitForCall('POST', '/open-apis/im/v1/messages')
    expect(sendCall.query.receive_id_type).toBe('chat_id')
    expect(sendCall.body).toEqual({
      receive_id: 'oc_dm_1',
      msg_type: 'image',
      content: JSON.stringify({ image_key: 'img_in_1' }),
    })
    expect(server.calls.some(c => c.path === '/open-apis/im/v1/images')).toBe(false)
  })

  it('encodes post rich text, interactive cards/buttons/markdown, media uploads, and forwards', async () => {
    const bot = await load()
    const png = 'base64://' + Buffer.from('89504e470d0a1a0a', 'hex').toString('base64')

    // 1. Private message by open_id
    await bot.sendPrivateMessage!('ou_target_1', ['你好 ', h.at('ou_target_1', { name: 'Bob' })])
    const [dmCall] = await server.waitForCall('POST', '/open-apis/im/v1/messages', 1)
    expect(dmCall.query.receive_id_type).toBe('open_id')
    expect(dmCall.body).toEqual({
      receive_id: 'ou_target_1',
      msg_type: 'text',
      content: JSON.stringify({ text: '你好 <at user_id="ou_target_1">Bob</at>' }),
    })

    // 2. Rich text (`post`) mixing formatted text + inline uploaded image
    await bot.sendMessage('oc_group_1', [h('b', {}, '公告'), ' ', h('a', { href: 'https://feishu.cn' }, '详情'), h.image(png)])
    const [, postCall] = await server.waitForCall('POST', '/open-apis/im/v1/messages', 2)
    expect(postCall.body.msg_type).toBe('post')
    const postContent = JSON.parse(postCall.body.content)
    expect(postContent.zh_cn.content[0]).toEqual([
      { tag: 'text', text: '公告', style: ['bold'] },
      { tag: 'text', text: ' ' },
      { tag: 'a', text: '详情', href: 'https://feishu.cn' },
    ])
    expect(postContent.zh_cn.content[1][0]).toMatchObject({ tag: 'img', image_key: 'img_uploaded_1' })

    // 3. Interactive card with <markdown>, <at>, <card>, and <button-group> (action + link + command)
    await bot.sendMessage('oc_group_1', [
      h.at('ou_target_1', { name: 'Bob' }),
      ' ',
      h('markdown', {}, '**状态正常**'),
      h('card', { title: '监控面板', url: 'https://status.example.com', desc: '延迟 10ms' }),
      h('button-group', {}, [
        h('button', { type: 'action', id: 'ack:1' }, '确认'),
        h('button', { type: 'link', href: 'https://docs.example.com' }, '文档'),
        h('button', { text: '/status' }, '刷新'),
      ]),
    ])
    const [, , cardCall] = await server.waitForCall('POST', '/open-apis/im/v1/messages', 3)
    expect(cardCall.body.msg_type).toBe('interactive')
    const card = JSON.parse(cardCall.body.content)
    expect(card.schema).toBe('2.0')
    expect(card.config).toEqual({ update_multi: true, width_mode: 'fill' })
    expect(card.config.wide_screen_mode).toBeUndefined()
    expect(card.header.title.content).toBe('监控面板')
    expect(card.body.elements.some((e: any) => e.tag === 'markdown' && e.content.includes('<at id="ou_target_1"></at>') && e.content.includes('**状态正常**'))).toBe(true)
    const btnGroup = card.body.elements.find((e: any) => e.tag === 'column_set')
    expect(btnGroup.columns).toHaveLength(3)
    expect(btnGroup.columns[0].elements[0].behaviors[0]).toEqual({
      type: 'callback',
      value: { _llb_kind: 'act', id: 'ack:1' },
    })
    expect(btnGroup.columns[1].elements[0].behaviors[0]).toEqual({
      type: 'open_url',
      default_url: 'https://docs.example.com',
    })
    expect(btnGroup.columns[2].elements[0].behaviors[0]).toEqual({
      type: 'callback',
      value: { _llb_kind: 'cmd', text: '/status' },
    })

    // 4. Audio (opus), video (mp4), file uploads, and forward message splitting
    const fakeData = 'base64://' + Buffer.from('dummy-bytes').toString('base64')
    await bot.sendMessage('oc_group_1', [
      h('audio', { src: fakeData, title: 'voice.opus', mime: 'audio/opus', duration: 1500 }),
      h('video', { src: fakeData, title: 'clip.mp4', mime: 'video/mp4', duration: 3000 }),
      h('file', { src: fakeData, title: 'spec.pdf' }),
    ])
    await bot.sendMessage('oc_group_1', h('message', { forward: true }, [h('message', {}, 'part 1'), h('message', {}, 'part 2')]))
    const calls = await server.waitForCall('POST', '/open-apis/im/v1/messages', 8)
    expect(calls[3].body.msg_type).toBe('audio')
    expect(calls[4].body.msg_type).toBe('media')
    expect(calls[5].body.msg_type).toBe('file')
    expect(JSON.parse(calls[6].body.content)).toEqual({ text: 'part 1' })
    expect(JSON.parse(calls[7].body.content)).toEqual({ text: 'part 2' })
  })

  it('dispatches recall, reaction, guild/member, and command button events end-to-end', async () => {
    await load()
    const events = collect()

    server.pushEvent({
      schema: '2.0',
      header: { event_id: 'e_rec', event_type: 'im.message.recalled_v1' },
      event: { message_id: 'om_1', chat_id: 'oc_group_1', recall_time: String(Date.now()) },
    })
    server.pushEvent({
      schema: '2.0',
      header: { event_id: 'e_ra', event_type: 'im.message.reaction.created_v1' },
      event: {
        message_id: 'om_1',
        chat_id: 'oc_group_1',
        operator: { operator_id: { open_id: 'ou_alice' }, operator_type: 'user' },
        reaction_type: { emoji_type: 'THUMBSUP' },
        action_time: String(Date.now()),
      },
    })
    server.pushEvent({
      schema: '2.0',
      header: { event_id: 'e_ga', event_type: 'im.chat.member.bot.added_v1', create_time: String(Date.now()) },
      event: { chat_id: 'oc_g9', name: '新群', operator_id: { open_id: 'ou_owner' } },
    })
    server.pushEvent({
      schema: '2.0',
      header: { event_id: 'e_ma', event_type: 'im.chat.member.user.added_v1', create_time: String(Date.now()) },
      event: { chat_id: 'oc_g9', users: [{ name: 'Bob', user_id: { open_id: 'ou_bob' } }] },
    })
    server.pushEvent({
      schema: '2.0',
      header: { event_id: 'e_cmd', event_type: 'card.action.trigger', create_time: String(Date.now() * 1000) },
      event: {
        operator: { open_id: 'ou_alice' },
        action: { tag: 'button', value: { _llb_kind: 'cmd', text: '/help' } },
        context: { open_chat_id: 'oc_group_1', open_message_id: 'om_btn' },
      },
    }, 'card')

    await waitUntil(() => events.length >= 5)
    expect(events.map(e => e.type)).toEqual([
      'message-deleted',
      'reaction-added',
      'guild-added',
      'guild-member-added',
      'message-created',
    ])
    expect(events[4].content).toBe('/help')
  })

  it('recovers bot open_id and updates registration after transient startup failure', async () => {
    let failLogin = true
    server.handlers.set('GET /open-apis/bot/v3/info', () => {
      if (failLogin) {
        failLogin = false
        return { status: 503, body: { code: 503, msg: 'temporary unavailable' } }
      }
      return {
        body: {
          code: 0,
          msg: 'ok',
          bot: { activate_status: 2, app_name: 'Recovered Bot', open_id: BOT_OPEN_ID },
        },
      }
    })

    await app.ctx.plugin(plugin, {
      domain: 'feishu',
      appId: APP_ID,
      appSecret: APP_SECRET,
      apiBase: server.baseUrl,
    })
    // Initially registered with appId fallback, then updated to open_id once background login succeeds
    await server.waitForWs(1, 5000)
    await waitUntil(() => app.ctx.bots.get(`feishu:${BOT_OPEN_ID}`) !== undefined, 5000)
    const bot = app.ctx.bots.get(`feishu:${BOT_OPEN_ID}`)!
    expect(bot.selfId).toBe(BOT_OPEN_ID)
    expect(bot.user?.name).toBe('Recovered Bot')
    expect(app.ctx.bots.get(`feishu:${APP_ID}`)).toBeUndefined()
  })

  it('implements all Satori methods and bot.internal helper', async () => {
    const bot = await load() as plugin.FeishuBot

    const msg = await bot.getMessage('oc_group_1', 'om_99')
    expect(msg).toMatchObject({ id: 'om_99', content: 'stored message' })

    // editMessage: text -> PUT, card -> PATCH
    await bot.editMessage('oc_group_1', 'om_99', 'updated text')
    const [putCall] = await server.waitForCall('PUT', '/open-apis/im/v1/messages/om_99')
    expect(putCall.body).toEqual({ msg_type: 'text', content: JSON.stringify({ text: 'updated text' }) })

    await bot.editMessage('oc_group_1', 'om_99', h('markdown', {}, '**edited card**'))
    const [patchCall] = await server.waitForCall('PATCH', '/open-apis/im/v1/messages/om_99')
    expect(JSON.parse(patchCall.body.content).schema).toBe('2.0')

    await bot.deleteMessage('oc_group_1', 'om_99')
    await server.waitForCall('DELETE', '/open-apis/im/v1/messages/om_99')

    const list = await bot.getMessageList('oc_group_1', undefined, undefined, 10, 'desc')
    expect(list.data).toHaveLength(1)
    expect(list.next).toBe('next_msg_tok')

    const user = await bot.getUser('ou_alice')
    expect(user).toMatchObject({ id: 'ou_alice', name: 'Alice', nick: '爱丽丝' })

    const guild = await bot.getGuild('oc_group_1')
    expect(guild).toMatchObject({ id: 'oc_group_1', name: '研发群' })

    const guilds = await bot.getGuildList()
    expect(guilds.data).toHaveLength(1)

    const ch = await bot.getChannel('oc_group_1')
    expect(ch).toMatchObject({ id: 'oc_group_1', type: 0, name: '研发群' })

    const dmCh = await bot.createDirectChannel('ou_alice')
    expect(dmCh).toEqual({ id: 'private:ou_alice', type: 1 })

    const owner = await bot.getGuildMember('oc_group_1', 'ou_owner')
    expect(owner.roles).toEqual([{ id: 'owner', name: 'owner' }])

    const member = await bot.getGuildMember('oc_group_1', 'ou_alice')
    expect(member.roles).toEqual([{ id: 'member', name: 'member' }])

    const members = await bot.getGuildMemberList('oc_group_1')
    expect(members.data).toHaveLength(2)

    await bot.createReaction('oc_group_1', 'om_99', 'THUMBSUP')
    await bot.deleteReaction('oc_group_1', 'om_99', 'THUMBSUP')
    await server.waitForCall('DELETE', '/open-apis/im/v1/messages/om_99/reactions/')

    // Uncached deleteReaction falls back to listing reactions to find the bot's reaction_id
    await bot.deleteReaction('oc_group_1', 'om_99', 'SMILE')
    await server.waitForCall('DELETE', '/open-apis/im/v1/messages/om_99/reactions/ur_bot_1')

    const reactions = await bot.getReactionList('oc_group_1', 'om_99', 'THUMBSUP')
    expect(reactions.data).toHaveLength(2)

    // bot.internal typed helper
    const internal = internalOf(bot, 'feishu')
    expect(internal).toBeDefined()
    const rawChat = await internal!.get('/im/v1/chats/oc_group_1')
    expect(rawChat.chat_id).toBe('oc_group_1')
  })

  it('drops messages older than 5 minutes while preserving card actions, and reconnects after disconnect', async () => {
    await load()
    const msgs = collect('message-created')
    const clicks = collect('interaction/button')
    const internals: Session[] = []
    app.ctx.on('bot/session', s => { if (s.type === 'internal') internals.push(s) })

    // Stale message (10 minutes ago) -> dropped
    server.pushEvent(receiveEvent({
      eventId: 'evt_stale_1',
      createTime: Date.now() - 10 * 60 * 1000,
      content: { text: 'stale' },
    }))
    // Fresh message (10 seconds ago) -> delivered
    server.pushEvent(receiveEvent({
      eventId: 'evt_fresh_1',
      createTime: Date.now() - 10 * 1000,
      content: { text: 'fresh' },
    }))
    // Card action with old timestamp -> still delivered!
    server.pushEvent({
      schema: '2.0',
      header: {
        event_id: 'evt_card_old',
        event_type: 'card.action.trigger',
        create_time: String((Date.now() - 10 * 60 * 1000) * 1000),
      },
      event: {
        operator: { open_id: 'ou_alice' },
        action: { tag: 'button', value: { _llb_kind: 'act', id: 'keep-me' } },
        context: { open_chat_id: 'oc_group_1', open_message_id: 'om_c1' },
      },
    }, 'card')

    await waitUntil(() => msgs.length >= 1 && clicks.length >= 1)
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(msgs.map(s => s.content)).toEqual(['fresh'])
    expect(clicks[0].event.button).toEqual({ id: 'keep-me' })
    expect(internals.some(s => s.event._type === 'feishu/im.message.receive_v1')).toBe(true)
    expect(internals.some(s => s.event._type === 'feishu/card.action.trigger')).toBe(true)

    // Forced server disconnect triggers automatic reconnect
    server.dropSockets()
    await server.waitForWs(2, 4000)
    expect(server.wsConnections).toBeGreaterThanOrEqual(2)
  })

  it('waits cleanly when credentials are empty, fails startup on bad credentials, and retries when unreachable', async () => {
    await app.ctx.plugin(plugin, { domain: 'feishu', appId: '', appSecret: '' })
    expect([...app.ctx.bots].some((b: Bot) => b.platform === 'feishu')).toBe(false)

    await expect(app.ctx.plugin(plugin, {
      domain: 'feishu',
      appId: APP_ID,
      appSecret: 'wrong_secret',
      apiBase: server.baseUrl,
    })).rejects.toThrow('App ID 或 App Secret 无效')

    await app.ctx.plugin(plugin, {
      domain: 'feishu',
      appId: APP_ID,
      appSecret: APP_SECRET,
      apiBase: 'http://127.0.0.1:1',
    })
    const bot = [...app.ctx.bots].find((b: Bot) => b.platform === 'feishu')
    expect(bot).toBeDefined()
    await waitUntil(() => bot!.status === 4)
  })
})
