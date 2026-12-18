import { describe, expect, it } from 'vitest'
import { encodeActionValue, encodeCommandValue } from '../src/buttons.js'
import {
  decodeContentElements,
  decodeFeishuEnvelope,
  decodeTextWithMentions,
  type DecodeContext,
} from '../src/decode.js'
import { splitFeishuText } from '../src/encode.js'
import { parseFeishuTimestamp, parseReceiveTarget } from '../src/ids.js'
import { BOT_OPEN_ID } from './fakeServer.js'

const ctx: DecodeContext = { selfId: BOT_OPEN_ID }

describe('ids and timestamp helpers', () => {
  it('resolves DM and group channel IDs to Feishu receive_id_type', () => {
    expect(parseReceiveTarget('private:oc_dm1')).toEqual({ receive_id_type: 'chat_id', receive_id: 'oc_dm1' })
    expect(parseReceiveTarget('private:ou_user1')).toEqual({ receive_id_type: 'open_id', receive_id: 'ou_user1' })
    expect(parseReceiveTarget('private:on_union1')).toEqual({ receive_id_type: 'union_id', receive_id: 'on_union1' })
    expect(parseReceiveTarget('private:emp_001')).toEqual({ receive_id_type: 'user_id', receive_id: 'emp_001' })
    expect(parseReceiveTarget('oc_group1')).toEqual({ receive_id_type: 'chat_id', receive_id: 'oc_group1' })
    expect(parseReceiveTarget('ou_direct')).toEqual({ receive_id_type: 'open_id', receive_id: 'ou_direct' })
  })

  it('normalizes second, millisecond, and microsecond timestamps to milliseconds', () => {
    expect(parseFeishuTimestamp('1700000000')).toBe(1700000000000)
    expect(parseFeishuTimestamp('1700000000123')).toBe(1700000000123)
    expect(parseFeishuTimestamp('1700000000123456')).toBe(1700000000123)
  })
})

describe('decoding messages, mentions, quotes, and rich text', () => {
  it('resolves @_user_1 bot mentions with exact selfId and puts <quote/> first', async () => {
    const elements = await decodeContentElements(
      'om_1',
      'text',
      JSON.stringify({ text: '@_user_1 @_all 你好' }),
      {
        parentId: 'om_parent',
        mentions: [
          { key: '@_user_1', id: { open_id: BOT_OPEN_ID }, name: 'LilliaBot' },
          { key: '@_all', name: '所有人' },
        ],
      },
      ctx,
    )
    expect(elements.join('')).toBe(`<quote id="om_parent"/><at id="${BOT_OPEN_ID}" name="LilliaBot"/> <at type="all"/> 你好`)
  })

  it('handles overlapping mention keys longest-first (e.g. @_user_1 vs @_user_10)', () => {
    const elements = decodeTextWithMentions('@_user_10 and @_user_1', [
      { key: '@_user_1', id: { open_id: 'ou_1' }, name: 'One' },
      { key: '@_user_10', id: { open_id: 'ou_10' }, name: 'Ten' },
    ])
    expect(elements.join('')).toBe('<at id="ou_10" name="Ten"/> and <at id="ou_1" name="One"/>')
  })

  it('decodes post rich text (both flat and localized zh_cn shapes) with styles, links, mentions, and placeholders', async () => {
    const flatPost = {
      title: '日报',
      content: [
        [
          { tag: 'at', user_id: '@_user_1', user_name: 'LilliaBot' },
          { tag: 'text', text: ' 重点', style: ['bold', 'italic'] },
          { tag: 'a', text: '文档', href: 'https://open.feishu.cn' },
        ],
        [
          { tag: 'img', image_key: 'img_k1' },
          { tag: 'code_block', text: 'const x = 1' },
        ],
      ],
    }
    const els = await decodeContentElements(
      'om_2',
      'post',
      JSON.stringify(flatPost),
      { mentions: [{ key: '@_user_1', id: { open_id: BOT_OPEN_ID }, name: 'LilliaBot' }] },
      ctx,
    )
    expect(els.join('')).toBe(
      `日报\n<at id="${BOT_OPEN_ID}" name="LilliaBot"/><i><b> 重点</b></i><a href="https://open.feishu.cn">文档</a>\n[图片]<pre>const x = 1</pre>`,
    )

    const localized = {
      zh_cn: {
        title: '',
        content: [[{ tag: 'text', text: 'hello' }]],
      },
    }
    const els2 = await decodeContentElements('om_3', 'post', JSON.stringify(localized), {}, ctx)
    expect(els2.join('')).toBe('hello')
  })

  it('decodes media placeholders when MediaStore is disabled, plus card/sticker/location', async () => {
    expect((await decodeContentElements('om_i', 'image', '{"image_key":"img_1"}', {}, ctx)).join('')).toBe('[图片]')
    expect((await decodeContentElements('om_f', 'file', '{"file_key":"f_1","file_name":"a.pdf"}', {}, ctx)).join('')).toBe('[文件 a.pdf]')
    expect((await decodeContentElements('om_a', 'audio', '{"file_key":"a_1","duration":2000}', {}, ctx)).join('')).toBe('[语音]')
    expect((await decodeContentElements('om_v', 'media', '{"file_key":"v_1","file_name":"v.mp4"}', {}, ctx)).join('')).toBe('[视频 v.mp4]')
    expect((await decodeContentElements('om_s', 'sticker', '{"file_key":"s_1"}', {}, ctx)).join('')).toBe('[表情]')
    expect((await decodeContentElements('om_l', 'location', '{"name":"北京"}', {}, ctx)).join('')).toBe('[位置 北京]')
    expect((await decodeContentElements('om_m', 'merge_forward', '{}', {}, ctx)).join('')).toBe('[合并转发消息]')
    const cardJson = JSON.stringify({
      schema: '2.0',
      header: { title: { tag: 'plain_text', content: '告警' } },
      body: { elements: [{ tag: 'markdown', content: 'CPU 90%' }] },
    })
    expect((await decodeContentElements('om_c', 'interactive', cardJson, {}, ctx)).join('')).toBe('告警\nCPU 90%')
  })
})

describe('decoding non-message Feishu events', () => {
  it('decodes recall, reaction, guild/member, and card action events accurately', async () => {
    const knownCtx: DecodeContext = {
      selfId: BOT_OPEN_ID,
      chatTypeOf: id => (id === 'oc_dm' ? 'p2p' : 'group'),
    }

    const [recalled] = await decodeFeishuEnvelope({
      schema: '2.0',
      header: { event_id: 'e1', event_type: 'im.message.recalled_v1' },
      event: { message_id: 'om_9', chat_id: 'oc_dm', recall_time: '1700000000000' },
    }, knownCtx)
    expect(recalled).toMatchObject({
      type: 'message-deleted',
      channel: { id: 'private:oc_dm', type: 1 },
      message: { id: 'om_9' },
    })

    const [reactAdd] = await decodeFeishuEnvelope({
      schema: '2.0',
      header: { event_id: 'e2', event_type: 'im.message.reaction.created_v1' },
      event: {
        message_id: 'om_9',
        chat_id: 'oc_g1',
        operator: { operator_id: { open_id: 'ou_alice' }, operator_type: 'user' },
        reaction_type: { emoji_type: 'THUMBSUP' },
        action_time: '1700000001000',
      },
    }, knownCtx)
    expect(reactAdd).toMatchObject({
      type: 'reaction-added',
      channel: { id: 'oc_g1', type: 0 },
      guild: { id: 'oc_g1' },
      user: { id: 'ou_alice', is_bot: false },
      emoji: { id: 'THUMBSUP', name: 'THUMBSUP' },
    })

    const [reactDel] = await decodeFeishuEnvelope({
      schema: '2.0',
      header: { event_id: 'e3', event_type: 'im.message.reaction.deleted_v1' },
      event: {
        message_id: 'om_9',
        operator_id: { open_id: 'ou_alice' },
        reaction_type: { emoji_type: 'SMILE' },
        action_time: '1700000002000',
      },
    }, knownCtx)
    expect(reactDel).toMatchObject({
      type: 'reaction-removed',
      user: { id: 'ou_alice' },
      emoji: { id: 'SMILE', name: 'SMILE' },
    })

    const [guildAdded] = await decodeFeishuEnvelope({
      schema: '2.0',
      header: { event_id: 'e4', event_type: 'im.chat.member.bot.added_v1', create_time: '1700000003000' },
      event: { chat_id: 'oc_g2', name: '新群', operator_id: { open_id: 'ou_admin' } },
    }, knownCtx)
    expect(guildAdded).toMatchObject({
      type: 'guild-added',
      guild: { id: 'oc_g2', name: '新群' },
      operator: { id: 'ou_admin' },
    })

    const memberAdded = await decodeFeishuEnvelope({
      schema: '2.0',
      header: { event_id: 'e5', event_type: 'im.chat.member.user.added_v1', create_time: '1700000004000' },
      event: {
        chat_id: 'oc_g2',
        operator_id: { open_id: 'ou_admin' },
        users: [
          { name: 'Alice', user_id: { open_id: 'ou_alice' } },
          { name: 'Bob', user_id: { open_id: 'ou_bob' } },
        ],
      },
    }, knownCtx)
    expect(memberAdded).toHaveLength(2)
    expect(memberAdded[0]).toMatchObject({ type: 'guild-member-added', user: { id: 'ou_alice', name: 'Alice' } })

    const [btnAction] = await decodeFeishuEnvelope({
      schema: '2.0',
      header: { event_id: 'e6', event_type: 'card.action.trigger', create_time: '1700000005000000' },
      event: {
        operator: { open_id: 'ou_alice' },
        action: { tag: 'button', value: encodeActionValue('vote:yes') },
        context: { open_chat_id: 'oc_dm', open_message_id: 'om_card_1' },
      },
    }, knownCtx)
    expect(btnAction).toMatchObject({
      type: 'interaction/button',
      channel: { id: 'private:oc_dm', type: 1 },
      user: { id: 'ou_alice' },
      button: { id: 'vote:yes' },
      message: { id: 'om_card_1' },
    })

    const [btnCmd] = await decodeFeishuEnvelope({
      schema: '2.0',
      header: { event_id: 'e7', event_type: 'card.action.trigger', create_time: '1700000006000000' },
      event: {
        operator: { open_id: 'ou_alice' },
        action: { tag: 'button', value: encodeCommandValue('/sign') },
        context: { open_chat_id: 'oc_g1', open_message_id: 'om_card_2' },
      },
    }, knownCtx)
    expect(btnCmd).toMatchObject({
      type: 'message-created',
      channel: { id: 'oc_g1', type: 0 },
      message: { id: 'om_card_2', content: '/sign' },
    })
  })
})

describe('encoding helpers', () => {
  it('splits long text cleanly at line breaks without tearing <at> tags', () => {
    const line1 = '<at user_id="ou_123">Alice</at> ' + 'a'.repeat(15)
    const line2 = 'b'.repeat(20)
    const chunks = splitFeishuText(`${line1}\n${line2}`, 48)
    expect(chunks).toEqual([line1, line2])
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(48)
  })
})
