import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { FeishuApi } from './api.js'

const MB = 1024 * 1024
const DAY = 24 * 60 * 60 * 1000

const MIME_EXTENSIONS: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
  'image/tiff': '.tiff',
  'image/heic': '.heic',
  'audio/ogg': '.ogg',
  'audio/opus': '.opus',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/wav': '.wav',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'application/pdf': '.pdf',
}

/**
 * Downloads Feishu message resources (images, audio, video, files) into the bot's local data directory
 * so plugins receive `file://` URLs without ever exposing the app's `tenant_access_token`.
 */
export class MediaStore {
  /** sanitized key -> file name on disk */
  private known?: Map<string, string>
  private pending = new Map<string, Promise<string | undefined>>()

  constructor(
    private readonly api: FeishuApi,
    private readonly directory: () => Promise<string>,
    private readonly maxSizeMb: number,
    private readonly warn: (message: string) => void,
  ) {}

  private async dir(): Promise<string> {
    const dir = path.join(await this.directory(), 'media')
    if (!this.known) {
      await mkdir(dir, { recursive: true })
      this.known = new Map()
      for (const name of await readdir(dir)) this.known.set(stem(name), name)
    }
    return dir
  }

  /** Downloads (or returns cached) local `file://` URL for a Feishu message resource. */
  async url(
    messageId: string,
    fileKey: string,
    type: 'image' | 'file',
    fileName?: string,
  ): Promise<string | undefined> {
    if (!messageId || !fileKey || this.maxSizeMb <= 0) return undefined
    const safeKey = sanitizeKey(fileKey)
    let task = this.pending.get(safeKey)
    if (!task) {
      task = this.download(messageId, fileKey, safeKey, type, fileName).finally(() => {
        this.pending.delete(safeKey)
      })
      this.pending.set(safeKey, task)
    }
    return task
  }

  private async download(
    messageId: string,
    fileKey: string,
    safeKey: string,
    type: 'image' | 'file',
    fileName?: string,
  ): Promise<string | undefined> {
    const dir = await this.dir()
    const cached = this.known!.get(safeKey)
    if (cached) return pathToFileURL(path.join(dir, cached)).href
    try {
      const resource = await this.api.downloadResource(messageId, fileKey, type)
      if (resource.data.byteLength > this.maxSizeMb * MB) return undefined
      const ext = extOf(fileName) || extOf(resource.filename) || mimeExt(resource.contentType)
      const name = safeKey + ext
      await writeFile(path.join(dir, name), Buffer.from(resource.data))
      this.known!.set(safeKey, name)
      return pathToFileURL(path.join(dir, name)).href
    } catch (e) {
      this.warn(`下载飞书资源 ${fileName ?? fileKey} 失败: ${(e as Error).message}`)
      return undefined
    }
  }

  /** Removes cached files older than `days` days. */
  async cleanup(days: number): Promise<void> {
    const dir = await this.dir()
    const before = Date.now() - days * DAY
    for (const name of await readdir(dir)) {
      const full = path.join(dir, name)
      const info = await stat(full).catch(() => undefined)
      if (!info?.isFile() || info.mtimeMs >= before) continue
      await rm(full, { force: true })
      this.known!.delete(stem(name))
    }
  }
}

function sanitizeKey(key: string): string {
  return key.replace(/[^\w-]/g, '_')
}

function stem(name: string): string {
  const ext = path.extname(name)
  return ext ? name.slice(0, -ext.length) : name
}

function extOf(name?: string): string {
  return name ? path.extname(name).replace(/[^.\w]/g, '') : ''
}

function mimeExt(contentType: string): string {
  const mime = contentType.split(';')[0].trim().toLowerCase()
  return MIME_EXTENSIONS[mime] ?? ''
}
