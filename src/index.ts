import type { Context } from '@luckylillia-dev/plugin-sdk'
import { FeishuApi, FeishuError, isFeishuAuthError, sleep } from './api.js'
import { FeishuBot, Status, type FeishuInternal } from './bot.js'
import { APP_ID_PATTERN, Config, DOMAIN_ENDPOINTS, resolveBaseUrl } from './config.js'
import { MediaStore } from './media.js'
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
  type PbHeader,
} from './protobuf.js'
import { STALE_AFTER, UpdateQueue } from './receive.js'
import { registerTestRoute } from './testRoute.js'
import { FeishuWsClient } from './ws.js'

export { Config, DOMAIN_ENDPOINTS, resolveBaseUrl }
export { FeishuApi, FeishuBot, FeishuError, Status, type FeishuInternal }
export {
  createAckFrame,
  createPingFrame,
  decodeFrame,
  encodeFrame,
  FrameAssembler,
  FrameType,
  getHeader,
  HeaderKey,
  MessageType,
  STALE_AFTER,
  type PbFrame,
  type PbHeader,
}
export type * as Feishu from './types.js'

export const name = 'feishu'
export const inject = ['bots', 'std:http', 'webuiServer']

declare module '@luckylillia-dev/plugin-sdk' {
  interface PlatformInternals {
    feishu: FeishuInternal
  }
}

const HTTP_TIMEOUT = 120_000
const LOGIN_TIMEOUT = 20_000
const CLEANUP_INTERVAL = 12 * 60 * 60 * 1000

/** One Feishu / Lark app bot per plugin entry; add another entry for another app. */
export async function apply(ctx: Context, config: Config) {
  const logger = ctx.logger('feishu')
  registerTestRoute(ctx, () => config)

  const appId = config.appId.trim()
  const appSecret = config.appSecret.trim()
  // Wait for settings instead of failing on fresh install: saving starts the bot.
  if (!appId || !appSecret) {
    logger.info('还没有填写飞书 / Lark 的 App ID 或 App Secret，在设置中填好保存后连接')
    return
  }
  if (!APP_ID_PATTERN.test(appId)) {
    throw new Error('App ID 格式不对，应以 cli_ 开头（在开放平台「凭证与基础信息」中查看）')
  }

  const baseUrl = resolveBaseUrl(config.domain, config.apiBase)
  try {
    const parsed = new URL(baseUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('invalid protocol')
  } catch {
    throw new Error('自定义接口地址格式不正确，需要 http:// 或 https:// 开头')
  }

  // Uses ctx.http so the builtin「代理」plugin applies automatically when enabled.
  const http = ctx.std.http.extend({ timeout: HTTP_TIMEOUT })
  const api = new FeishuApi(http, { appId, appSecret, baseUrl })
  let bot!: FeishuBot
  const media = config.mediaMaxSize > 0
    ? new MediaStore(api, () => ctx.storage.dir('bot', bot.sid), config.mediaMaxSize, msg => logger.warn(msg))
    : undefined
  bot = new FeishuBot(ctx, api, http, appId, { media })

  // Invalid credentials fail startup so the plugin card shows why; transient network errors retry below.
  try {
    const info = await bot.login(AbortSignal.timeout(LOGIN_TIMEOUT))
    logger.info('飞书 / Lark 机器人 %s (%s) 已登录', info.app_name ?? appId, bot.selfId)
  } catch (e) {
    if (isFeishuAuthError(e)) {
      throw new Error('App ID 或 App Secret 无效，或服务区域（飞书 / Lark）选择错误，请到开放平台核对')
    }
    logger.warn('连接飞书 / Lark 失败: %s，将在后台重试', (e as Error).message)
  }

  let unregister = ctx.bots.register(bot)
  const controller = new AbortController()
  const { signal } = controller
  const queue = new UpdateQueue(bot, logger)
  const wsClient = new FeishuWsClient(
    ctx,
    http,
    api,
    {
      onEvent: (envelope, frameType) => queue.push(envelope, frameType),
      onOnline: () => bot.setStatus(Status.ONLINE),
      onReconnecting: () => bot.setStatus(Status.RECONNECT),
      onOffline: () => bot.setStatus(Status.OFFLINE),
    },
    logger,
  )

  ctx.effect(() => {
    run().catch(e => logger.error(e))
    const cleanup = media && setInterval(() => {
      media.cleanup(config.mediaCacheDays).catch(e => logger.warn('清理飞书媒体缓存失败: %s', (e as Error).message))
    }, CLEANUP_INTERVAL)
    return () => {
      controller.abort()
      if (cleanup) clearInterval(cleanup)
      unregister()
      bot.dispose()
    }
  })

  async function run() {
    await media?.cleanup(config.mediaCacheDays).catch(e => logger.warn('清理飞书媒体缓存失败: %s', (e as Error).message))

    // Ensure login succeeds before starting WS so `bot.selfId` (open_id) matches @mentions immediately.
    for (let failures = 1; !bot.loggedIn && !signal.aborted; failures++) {
      try {
        const info = await api.getBotInfo(signal)
        if (signal.aborted) return
        // Unregister BEFORE mutating `bot.sid` so `ctx.bots` removes the temporary `feishu:<appId>` entry cleanly.
        unregister()
        bot.applyBotInfo(info)
        unregister = ctx.bots.register(bot)
        logger.info('飞书 / Lark 机器人 %s (%s) 已登录', info.app_name ?? appId, bot.selfId)
      } catch (e) {
        if (signal.aborted) return
        if (isFeishuAuthError(e)) {
          logger.error('App ID 或 App Secret 无效，已停止重试')
          bot.setStatus(Status.OFFLINE)
          return
        }
        bot.setStatus(Status.RECONNECT)
        await sleep(Math.min(30_000, 1000 * 2 ** Math.min(failures, 5)), signal)
      }
    }

    if (signal.aborted) return
    await wsClient.run(signal)
  }
}
