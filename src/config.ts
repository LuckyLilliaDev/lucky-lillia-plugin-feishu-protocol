import { Schema } from '@luckylillia-dev/plugin-sdk'

export type FeishuDomain = 'feishu' | 'lark'

export interface Config {
  domain: FeishuDomain
  appId: string
  appSecret: string
  /** Custom API origin override, e.g. https://open.feishu.cn; empty uses the selected domain's official host */
  apiBase: string
  /** Max inbound media size in MB (0 disables downloads; Feishu allows up to 100 MB) */
  mediaMaxSize: number
  /** Days to retain downloaded inbound media files */
  mediaCacheDays: number
}

export const DOMAIN_ENDPOINTS: Record<FeishuDomain, string> = {
  feishu: 'https://open.feishu.cn',
  lark: 'https://open.larksuite.com',
}

export const APP_ID_PATTERN = /^cli_[A-Za-z0-9_-]{4,}$/

/** Resolves the Open Platform root origin (without trailing slash or `/open-apis`). */
export function resolveBaseUrl(domain: FeishuDomain | string, apiBase?: string): string {
  const custom = typeof apiBase === 'string' ? apiBase.trim() : ''
  const raw = custom || DOMAIN_ENDPOINTS[domain === 'lark' ? 'lark' : 'feishu']
  return raw.replace(/\/+$/, '').replace(/\/open-apis$/i, '')
}

// Flat root Schema.object so WebUI SchemaForm renders native inputs instead of falling back to raw JSON.
export const Config: Schema<Config> = Schema.object({
  domain: Schema.union([
    Schema.const('feishu').description('飞书（国内版，open.feishu.cn）'),
    Schema.const('lark').description('Lark（国际版，open.larksuite.com）'),
  ]).default('feishu').description('服务区域：选择应用所在的开放平台区域'),
  appId: Schema.string().default('')
    .description('App ID：在飞书 / Lark 开放平台「凭证与基础信息」中获取，形如 cli_xxxxxxxxxxxx'),
  appSecret: Schema.string().role('secret').default('')
    .description('App Secret：与 App ID 配套的应用密钥'),
  apiBase: Schema.string().role('link').default('')
    .description('自定义接口地址：留空则按所选服务区域使用官方域名，私有化部署或反代时填写（如 https://open.feishu.cn）'),
  mediaMaxSize: Schema.natural().min(0).max(100).default(20)
    .description('媒体下载上限（MB）：收到的图片、语音、视频和文件不超过此大小时下载到本地供插件使用（0 为不下载，飞书资源接口上限 100 MB）'),
  mediaCacheDays: Schema.natural().min(1).default(7)
    .description('媒体缓存保留天数：下载到本地的媒体文件保留天数'),
}) as Schema<Config>
