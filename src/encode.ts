import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { h } from '@luckylillia-dev/plugin-sdk'
import type { Http, NeutralResource } from '@luckylillia-dev/plugin-sdk'
import { fetchHttpFile, type FeishuApi } from './api.js'
import { encodeActionValue, encodeCommandValue } from './buttons.js'
import { decodeApiMessage, type DecodeContext } from './decode.js'
import { parseReceiveTarget, type ReceiveTarget } from './ids.js'
import type { FeishuApiMessage, PostElement } from './types.js'

export interface EncoderHost {
  api: FeishuApi
  http: Http
  decodeContext: DecodeContext
  warn(message: string): void
}

export interface EncodedMessagePayload {
  msg_type: 'text' | 'post' | 'image' | 'file' | 'audio' | 'media' | 'interactive'
  content: string
}

const TEXT_LIMIT = 4000

interface CardButton {
  tag: 'button'
  type: 'default' | 'primary'
  text: { tag: 'plain_text'; content: string }
  behaviors: Array<
    | { type: 'open_url'; default_url: string }
    | { type: 'callback'; value: Record<string, string> }
  >
}

interface PendingAttachment {
  kind: 'image' | 'audio' | 'video' | 'file'
  element: h
}

interface CardSpec {
  title: string
  url?: string
  desc?: string
  image?: string
}

export function plainText(elements: h[]): string {
  return elements.map(e => e.type === 'text' ? String(e.attrs.content ?? '') : plainText(e.children)).join('')
}

/**
 * Splits long plain text at line breaks without breaking `<at ...>...</at>` tags.
 */
export function splitFeishuText(text: string, limit = TEXT_LIMIT): string[] {
  if (text.length <= limit) return [text]
  const tokens = text.match(/<at\b[^>]*>.*?<\/at>|[\s\S]/g) ?? []
  const chunks: string[] = []
  let current = ''
  let lineEnd = -1

  for (const token of tokens) {
    if (current.length + token.length > limit && current.length > 0) {
      if (lineEnd > 0) {
        chunks.push(current.slice(0, lineEnd))
        current = current.slice(lineEnd + 1)
      } else {
        chunks.push(current)
        current = ''
      }
      lineEnd = -1
    }
    if (token === '\n') lineEnd = current.length
    current += token
  }
  if (current) chunks.push(current)
  return chunks
}

/**
 * Turns Satori elements into Feishu Open Platform `im/v1/messages` / `reply` calls:
 * - Plain text + `@` mentions -> `msg_type: 'text'`
 * - Rich formatting or text + inline images -> `msg_type: 'post'`
 * - `<markdown>`, `<card>`, `<button>` / `<button-group>` -> Card JSON 2.0 `msg_type: 'interactive'`
 * - Standalone `<img>`, `<audio>`, `<video>`, `<file>` -> uploaded via `im/v1/images` / `im/v1/files`
 */
export class MessageEncoder {
  private readonly target: ReceiveTarget
  private readonly results: NeutralResource[] = []
  private replyTo?: string

  /** Plain text buffer (for `text` messages) */
  private textBuf = ''
  /** Markdown buffer (for `interactive` cards) */
  private mdBuf = ''
  /** Post lines (for `post` rich text) */
  private postLines: PostElement[][] = [[]]
  private styleStack: string[] = []
  private hasFormatting = false
  private hasMarkdown = false
  private cards: CardSpec[] = []
  private buttonRows: CardButton[][] = []
  private inlineImages: h[] = []
  private attachments: PendingAttachment[] = []

  constructor(private readonly host: EncoderHost, channelId: string) {
    this.target = parseReceiveTarget(channelId)
  }

  async send(elements: h[]): Promise<NeutralResource[]> {
    await this.render(elements)
    await this.flush()
    return this.results
  }

  /** Encodes a single batch into one Feishu `{ msg_type, content }` payload (used by `editMessage`). */
  async encodeSingle(elements: h[]): Promise<EncodedMessagePayload | undefined> {
    await this.render(elements)
    const payloads = await this.buildPayloads()
    return payloads[0]
  }

  private async render(elements: h[]) {
    for (const element of elements) await this.visit(element)
  }

  private currentLine(): PostElement[] {
    return this.postLines[this.postLines.length - 1]
  }

  private pushNewline() {
    this.textBuf += '\n'
    this.mdBuf += '\n'
    this.postLines.push([])
  }

  private pushText(text: string) {
    if (!text) return
    this.textBuf += text
    this.mdBuf += text
    const lines = text.split('\n')
    for (let i = 0; i < lines.length; i++) {
      if (i > 0) this.postLines.push([])
      if (lines[i]) {
        const node: PostElement = { tag: 'text', text: lines[i] }
        if (this.styleStack.length) node.style = [...new Set(this.styleStack)]
        this.currentLine().push(node)
      }
    }
  }

  private async withStyle(postStyle: string | undefined, mdWrap: [string, string], children: h[]) {
    this.hasFormatting = true
    if (postStyle) this.styleStack.push(postStyle)
    this.mdBuf += mdWrap[0]
    await this.render(children)
    this.mdBuf += mdWrap[1]
    if (postStyle) this.styleStack.pop()
  }

  private async visit(element: h) {
    const { type, attrs, children } = element
    switch (type) {
      case 'text':
        this.pushText(String(attrs.content ?? ''))
        return
      case 'br':
        this.pushNewline()
        return
      case 'p':
        if (this.textBuf && !this.textBuf.endsWith('\n')) this.pushNewline()
        await this.render(children)
        this.pushNewline()
        return
      case 'b': case 'strong':
        return this.withStyle('bold', ['**', '**'], children)
      case 'i': case 'em':
        return this.withStyle('italic', ['*', '*'], children)
      case 'u': case 'ins':
        return this.withStyle('underline', ['', ''], children)
      case 's': case 'del':
        return this.withStyle('lineThrough', ['~~', '~~'], children)
      case 'spl':
        return this.render(children)
      case 'code': {
        this.hasFormatting = true
        const code = attrs.content !== undefined ? String(attrs.content) : plainText(children)
        this.textBuf += code
        this.mdBuf += `\`${code}\``
        this.currentLine().push({ tag: 'text', text: code })
        return
      }
      case 'pre': {
        this.hasFormatting = true
        const code = plainText(children)
        if (this.textBuf && !this.textBuf.endsWith('\n')) this.pushNewline()
        this.textBuf += code
        this.mdBuf += `\`\`\`\n${code}\n\`\`\``
        this.currentLine().push({ tag: 'code_block', text: code })
        this.pushNewline()
        return
      }
      case 'a': {
        const href = String(attrs.href ?? '')
        const label = plainText(children) || href
        if (!href) {
          this.pushText(label)
          return
        }
        this.hasFormatting = true
        this.textBuf += label === href ? href : `${label} (${href})`
        this.mdBuf += `[${label}](${href})`
        this.currentLine().push({ tag: 'a', text: label, href })
        return
      }
      case 'at': {
        if (attrs.type === 'all' || attrs.type === 'here') {
          this.textBuf += '<at user_id="all">所有人</at>'
          this.mdBuf += '<at id="all"></at>'
          this.currentLine().push({ tag: 'at', user_id: 'all', user_name: '所有人' })
        } else if (attrs.id) {
          const id = String(attrs.id)
          const name = String(attrs.name ?? id)
          this.textBuf += `<at user_id="${escapeAttr(id)}">${name}</at>`
          this.mdBuf += `<at id="${escapeAttr(id)}"></at>`
          this.currentLine().push({ tag: 'at', user_id: id, user_name: name })
        } else if (attrs.name) {
          this.pushText(`@${attrs.name}`)
        }
        return
      }
      case 'sharp':
        this.pushText('#' + String(attrs.name || attrs.id || ''))
        return
      case 'quote':
        if (attrs.id !== undefined && String(attrs.id)) {
          this.replyTo = String(attrs.id)
          return
        }
        await this.render(children)
        return
      case 'markdown': {
        this.hasMarkdown = true
        const content = attrs.content !== undefined ? String(attrs.content) : plainText(children)
        if (this.mdBuf && !this.mdBuf.endsWith('\n')) this.mdBuf += '\n'
        this.mdBuf += content
        this.textBuf += content
        this.currentLine().push({ tag: 'md', text: content })
        return
      }
      case 'card': {
        this.cards.push({
          title: String(attrs.title ?? ''),
          url: attrs.url ? String(attrs.url) : undefined,
          desc: attrs.desc ? String(attrs.desc) : undefined,
          image: attrs.image ? String(attrs.image) : undefined,
        })
        return
      }
      case 'img': case 'image':
        this.inlineImages.push(element)
        return
      case 'video':
        this.attachments.push({ kind: 'video', element })
        return
      case 'audio':
        this.attachments.push({ kind: 'audio', element })
        return
      case 'file':
        this.attachments.push({ kind: 'file', element })
        return
      case 'button':
        this.addButton(attrs, plainText(children))
        return
      case 'button-group':
        this.buttonRows.push([])
        await this.render(children)
        this.buttonRows.push([])
        return
      case 'message':
        await this.flush()
        await this.render(children)
        await this.flush()
        return
      case 'author':
        return
      default:
        return this.render(children)
    }
  }

  private addButton(attrs: Record<string, any>, label: string) {
    let button: CardButton | undefined
    if (attrs.type === 'link') {
      if (attrs.href) {
        button = {
          tag: 'button',
          type: 'default',
          text: { tag: 'plain_text', content: label || String(attrs.href) },
          behaviors: [{ type: 'open_url', default_url: String(attrs.href) }],
        }
      }
    } else if (attrs.type === 'action') {
      const id = String(attrs.id ?? '')
      if (id) {
        button = {
          tag: 'button',
          type: 'primary',
          text: { tag: 'plain_text', content: label || id },
          behaviors: [{ type: 'callback', value: encodeActionValue(id) }],
        }
      } else {
        this.host.warn(`按钮 ${label} 缺少 id，已丢弃`)
      }
    } else {
      const text = String(attrs.text ?? label)
      if (text) {
        button = {
          tag: 'button',
          type: 'default',
          text: { tag: 'plain_text', content: label || text },
          behaviors: [{ type: 'callback', value: encodeCommandValue(text) }],
        }
      }
    }
    if (!button) return
    if (!this.buttonRows.length) this.buttonRows.push([])
    this.buttonRows[this.buttonRows.length - 1].push(button)
  }

  private resetBatch() {
    this.textBuf = ''
    this.mdBuf = ''
    this.postLines = [[]]
    this.styleStack = []
    this.hasFormatting = false
    this.hasMarkdown = false
    this.cards = []
    this.buttonRows = []
    this.inlineImages = []
    this.attachments = []
  }

  private async buildPayloads(): Promise<EncodedMessagePayload[]> {
    const text = this.textBuf.trim()
    const md = this.mdBuf.trim()
    const postLines = trimPostLines(this.postLines)
    const hasFormatting = this.hasFormatting
    const hasMarkdown = this.hasMarkdown
    const cards = this.cards
    const buttonRows = this.buttonRows.filter(row => row.length > 0)
    const inlineImages = this.inlineImages
    const attachments = this.attachments
    this.resetBatch()

    const payloads: EncodedMessagePayload[] = []
    const needsCard = hasMarkdown || cards.length > 0 || buttonRows.length > 0

    if (needsCard) {
      const card = await this.buildInteractiveCard(md, cards, inlineImages, buttonRows)
      payloads.push({ msg_type: 'interactive', content: JSON.stringify(card) })
    } else if (inlineImages.length > 0 && !text && !hasFormatting) {
      // Pure image(s): send each as native `image` message
      for (const imgEl of inlineImages) {
        const imageKey = await this.ensureImageKey(imgEl)
        payloads.push({ msg_type: 'image', content: JSON.stringify({ image_key: imageKey }) })
      }
    } else if (hasFormatting || inlineImages.length > 0) {
      // Rich text (`post`) with formatting and/or inline images
      const lines: PostElement[][] = [...postLines]
      for (const imgEl of inlineImages) {
        const imageKey = await this.ensureImageKey(imgEl)
        lines.push([{ tag: 'img', image_key: imageKey }])
      }
      payloads.push({
        msg_type: 'post',
        content: JSON.stringify({ zh_cn: { title: '', content: lines } }),
      })
    } else if (text) {
      for (const chunk of splitFeishuText(text)) {
        payloads.push({ msg_type: 'text', content: JSON.stringify({ text: chunk }) })
      }
    }

    for (const item of attachments) {
      payloads.push(await this.buildAttachmentPayload(item))
    }

    return payloads
  }

  private async buildInteractiveCard(
    md: string,
    cards: CardSpec[],
    inlineImages: h[],
    buttonRows: CardButton[][],
  ): Promise<Record<string, unknown>> {
    const bodyElements: object[] = []
    let headerTitle = ''

    if (md) {
      bodyElements.push({ tag: 'markdown', content: md })
    }

    for (const card of cards) {
      if (!headerTitle && card.title) {
        headerTitle = card.title
      } else if (card.title) {
        bodyElements.push({ tag: 'markdown', content: `**${card.title}**` })
      }
      if (card.desc) {
        bodyElements.push({ tag: 'markdown', content: card.desc })
      }
      if (card.image) {
        try {
          const imageKey = await this.uploadImageFromSrc(card.image)
          bodyElements.push({
            tag: 'img',
            img_key: imageKey,
            alt: { tag: 'plain_text', content: card.title || '' },
          })
        } catch (e) {
          this.host.warn(`上传卡片图片失败: ${(e as Error).message}`)
        }
      }
      if (card.url) {
        bodyElements.push({
          tag: 'button',
          type: 'primary',
          text: { tag: 'plain_text', content: card.title ? '打开链接' : card.url },
          behaviors: [{ type: 'open_url', default_url: card.url }],
        })
      }
    }

    for (const imgEl of inlineImages) {
      const imageKey = await this.ensureImageKey(imgEl)
      bodyElements.push({
        tag: 'img',
        img_key: imageKey,
        alt: { tag: 'plain_text', content: String(imgEl.attrs.title ?? '') },
      })
    }

    for (const row of buttonRows) {
      if (row.length === 1) {
        bodyElements.push(row[0])
      } else {
        bodyElements.push({
          tag: 'column_set',
          flex_mode: 'none',
          horizontal_spacing: 'small',
          columns: row.map(btn => ({
            tag: 'column',
            width: 'auto',
            elements: [btn],
          })),
        })
      }
    }

    const result: Record<string, unknown> = {
      schema: '2.0',
      config: {
        update_multi: true,
        width_mode: 'fill',
      },
      body: {
        elements: bodyElements,
      },
    }
    if (headerTitle) {
      result.header = {
        title: { tag: 'plain_text', content: headerTitle },
        template: 'blue',
      }
    }
    return result
  }

  private async buildAttachmentPayload(item: PendingAttachment): Promise<EncodedMessagePayload> {
    const reusedKey = typeof item.element.attrs.feishuFileKey === 'string' && item.element.attrs.feishuFileKey
      ? item.element.attrs.feishuFileKey
      : undefined
    const duration = typeof item.element.attrs.duration === 'number' ? item.element.attrs.duration : undefined

    if (item.kind === 'audio') {
      const src = String(item.element.attrs.src ?? item.element.attrs.url ?? '')
      const mime = String(item.element.attrs.mime ?? '').toLowerCase()
      const isOpus = /\.(opus|ogg|oga)($|\?)/i.test(src) || mime === 'audio/ogg' || mime === 'audio/opus' || src.startsWith('data:audio/ogg') || src.startsWith('data:audio/opus')
      const fileKey = reusedKey ?? await this.uploadElementFile(item.element, isOpus ? 'opus' : 'stream', 'audio.opus', duration)
      return isOpus
        ? { msg_type: 'audio', content: JSON.stringify({ file_key: fileKey, ...duration ? { duration } : {} }) }
        : { msg_type: 'file', content: JSON.stringify({ file_key: fileKey }) }
    }

    if (item.kind === 'video') {
      const src = String(item.element.attrs.src ?? item.element.attrs.url ?? '')
      const mime = String(item.element.attrs.mime ?? '').toLowerCase()
      const isMp4 = /\.mp4($|\?)/i.test(src) || mime === 'video/mp4' || src.startsWith('data:video/mp4')
      const fileKey = reusedKey ?? await this.uploadElementFile(item.element, isMp4 ? 'mp4' : 'stream', 'video.mp4', duration)
      return isMp4
        ? { msg_type: 'media', content: JSON.stringify({ file_key: fileKey, ...duration ? { duration } : {} }) }
        : { msg_type: 'file', content: JSON.stringify({ file_key: fileKey }) }
    }

    const fileName = String(item.element.attrs.title ?? item.element.attrs.filename ?? '')
    const fileType = detectFeishuFileType(fileName || String(item.element.attrs.src ?? ''))
    const fileKey = reusedKey ?? await this.uploadElementFile(item.element, fileType, fileName || 'file', duration)
    return { msg_type: 'file', content: JSON.stringify({ file_key: fileKey }) }
  }

  private async ensureImageKey(element: h): Promise<string> {
    const reused = element.attrs.feishuImageKey
    if (typeof reused === 'string' && reused) return reused
    const loaded = await this.load(element, 'image.png')
    return this.host.api.uploadImage(loaded.blob, loaded.filename, 'message')
  }

  private async uploadImageFromSrc(src: string): Promise<string> {
    const loaded = await this.loadSrc(src, 'image.png', 'card')
    return this.host.api.uploadImage(loaded.blob, loaded.filename, 'message')
  }

  private async uploadElementFile(
    element: h,
    fileType: 'opus' | 'mp4' | 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream',
    fallbackName: string,
    duration?: number,
  ): Promise<string> {
    const loaded = await this.load(element, fallbackName)
    return this.host.api.uploadFile(loaded.blob, loaded.filename, fileType, duration)
  }

  private async load(element: h, fallbackName: string): Promise<{ blob: Blob; filename: string }> {
    const src = String(element.attrs.src ?? element.attrs.url ?? '')
    const name = String(element.attrs.title ?? element.attrs.filename ?? '')
    return this.loadSrc(src, name || fallbackName, element.type)
  }

  private async loadSrc(src: string, fallbackName: string, elementType: string): Promise<{ blob: Blob; filename: string }> {
    if (!src) throw new Error(`${elementType} 元素缺少 src`)
    if (src.startsWith('base64://')) {
      const buf = Buffer.from(src.slice(9), 'base64')
      return { blob: new Blob([buf]), filename: fallbackName }
    }
    if (/^(https?|data):/i.test(src)) {
      const file = await fetchHttpFile(this.host.http, src)
      return {
        blob: new Blob([file.data], { type: file.type }),
        filename: file.filename || fallbackName,
      }
    }
    const local = src.startsWith('file:') ? fileURLToPath(src) : src
    const data = await readFile(local)
    return {
      blob: new Blob([data]),
      filename: path.basename(local) || fallbackName,
    }
  }

  private async flush() {
    const payloads = await this.buildPayloads()
    for (const payload of payloads) {
      const replyId = this.replyTo
      this.replyTo = undefined
      let sent: FeishuApiMessage
      if (replyId) {
        sent = await this.host.api.request<FeishuApiMessage>(
          'POST',
          `/open-apis/im/v1/messages/${encodeURIComponent(replyId)}/reply`,
          { data: { msg_type: payload.msg_type, content: payload.content } },
        )
      } else {
        sent = await this.host.api.request<FeishuApiMessage>(
          'POST',
          '/open-apis/im/v1/messages',
          {
            params: { receive_id_type: this.target.receive_id_type },
            data: {
              receive_id: this.target.receive_id,
              msg_type: payload.msg_type,
              content: payload.content,
            },
          },
        )
      }
      this.results.push(await decodeApiMessage(sent, { ...this.host.decodeContext, media: undefined }))
    }
  }
}

function trimPostLines(lines: PostElement[][]): PostElement[][] {
  let start = 0
  let end = lines.length
  while (start < end && lines[start].length === 0) start++
  while (end > start && lines[end - 1].length === 0) end--
  return lines.slice(start, end)
}

function detectFeishuFileType(name: string): 'opus' | 'mp4' | 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream' {
  const clean = name.split('?')[0].toLowerCase()
  if (clean.endsWith('.opus') || clean.endsWith('.ogg')) return 'opus'
  if (clean.endsWith('.mp4')) return 'mp4'
  if (clean.endsWith('.pdf')) return 'pdf'
  if (clean.endsWith('.doc') || clean.endsWith('.docx')) return 'doc'
  if (clean.endsWith('.xls') || clean.endsWith('.xlsx')) return 'xls'
  if (clean.endsWith('.ppt') || clean.endsWith('.pptx')) return 'ppt'
  return 'stream'
}

function escapeAttr(value: string): string {
  return value.replace(/"/g, '&quot;')
}
