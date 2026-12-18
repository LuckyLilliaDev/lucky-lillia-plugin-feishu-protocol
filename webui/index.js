// Plain ES module, no build step: React and the SDK come from the WebUI's import map.
import { createElement as h, useEffect, useMemo, useState } from 'react'
import {
  Icon,
  SchemaForm,
  useBots,
  usePluginConfig,
  usePluginContext,
  usePlugins,
  usePluginStatus,
} from '@luckylillia-dev/plugin-sdk/webui'

export const name = '@luckylillia-dev/plugin-feishu-protocol'

const LINKS = [
  { label: '飞书开放平台', href: 'https://open.feishu.cn/app' },
  { label: 'Lark 开放平台', href: 'https://open.larksuite.com/app' },
  { label: '使用说明', href: 'https://github.com/LuckyLilliaDev/lucky-lillia-plugin-feishu-protocol#readme' },
]

const PRIMARY_FIELDS = ['domain', 'appId', 'appSecret']
const ADVANCED_FIELDS = ['apiBase', 'mediaMaxSize', 'mediaCacheDays']

const stack = { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 16, minWidth: 0 }
const sectionStack = { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 14, minWidth: 0 }
const cardPadding = 'clamp(14px, 4vw, 24px)'
const subCardPadding = 'clamp(14px, 4vw, 20px)'
const accordionHeaderPadding = '12px clamp(12px, 3.5vw, 18px)'
const accordionBodyPadding = '16px clamp(12px, 3.5vw, 20px)'
const mutedStyle = { fontSize: 12, lineHeight: 1.6, margin: 0, overflowWrap: 'anywhere', minWidth: 0 }
const errorStyle = { fontSize: 12, lineHeight: 1.6, margin: 0, color: 'rgb(239 68 68)', overflowWrap: 'anywhere', minWidth: 0 }
const actionBtnStyle = { whiteSpace: 'nowrap', flexShrink: 0, maxWidth: '100%' }
const iconBtnStyle = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 8,
  whiteSpace: 'nowrap',
  flexShrink: 0,
  maxWidth: '100%',
}

const BADGE_STYLE = {
  green: { color: 'rgb(22 163 74)', background: 'rgba(34, 197, 94, 0.14)' },
  blue: { color: 'rgb(2 132 199)', background: 'rgba(14, 165, 233, 0.14)' },
  amber: { color: 'rgb(217 119 6)', background: 'rgba(245, 158, 11, 0.14)' },
  red: { color: 'rgb(220 38 38)', background: 'rgba(239, 68, 68, 0.14)' },
}

const STATUS_INFO = {
  1: { label: '在线', ...BADGE_STYLE.green },
  2: { label: '连接中', ...BADGE_STYLE.blue },
  3: { label: '断开中', ...BADGE_STYLE.amber },
  4: { label: '重连中', ...BADGE_STYLE.amber },
  0: { label: '离线', ...BADGE_STYLE.red },
}

function statusOf(status) {
  return STATUS_INFO[status] ?? STATUS_INFO[0]
}

function pill(label, palette) {
  return h('span', {
    style: {
      fontSize: 12,
      fontWeight: 500,
      padding: '3px 10px',
      borderRadius: 9999,
      flexShrink: 0,
      whiteSpace: 'nowrap',
      maxWidth: '100%',
      color: palette.color,
      background: palette.background,
    },
  }, label)
}

function Chevron({ open }) {
  return h('svg', {
    xmlns: 'http://www.w3.org/2000/svg',
    viewBox: '0 0 24 24',
    width: 18,
    height: 18,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
    style: {
      flexShrink: 0,
      transform: open ? 'rotate(180deg)' : 'rotate(0deg)',
      transition: 'transform 0.18s ease',
    },
  }, h('path', { d: 'm6 9 6 6 6-6' }))
}

function FeishuLogo({ size = 48 }) {
  return h('svg', {
    xmlns: 'http://www.w3.org/2000/svg',
    viewBox: '0 0 512 512',
    width: size,
    height: size,
    style: { display: 'block', flexShrink: 0, borderRadius: size >= 44 ? 12 : '9999px' },
    'aria-hidden': 'true',
  },
  h('rect', { width: '512', height: '512', rx: '115.68', fill: '#ffffff' }),
  h('g', { transform: 'translate(5.3 14.3) scale(30.2)' },
    h('path', {
      d: 'M8.5611 8.26287L8.59322 8.23075C8.6141 8.20988 8.63658 8.18739 8.65906 8.16652L8.70402 8.12316L8.8373 7.99148L9.02037 7.81324L9.17613 7.65908L9.32226 7.51456L9.47481 7.36361L9.61452 7.22551L9.81043 7.03281C9.84737 6.99588 9.8859 6.96055 9.92444 6.92522C9.9951 6.86099 10.069 6.79836 10.1428 6.73734C10.2119 6.68274 10.2825 6.62975 10.3548 6.57836C10.456 6.5061 10.5603 6.44026 10.6663 6.37603C10.7707 6.31501 10.8783 6.2572 10.9875 6.2026C11.0903 6.15282 11.1963 6.10625 11.3038 6.0645C11.3633 6.04041 11.4243 6.01954 11.4853 5.99866C11.5158 5.98903 11.5463 5.97779 11.5784 5.96815C11.3071 4.90028 10.8109 3.90468 10.122 3.04556C9.98868 2.88016 9.78634 2.78381 9.57438 2.78381H3.94598C3.88817 2.78381 3.84 2.83038 3.84 2.8898C3.84 2.92352 3.85605 2.95403 3.88335 2.97491C5.80391 4.38321 7.39689 6.19297 8.54826 8.27732L8.5611 8.26287Z',
      fill: '#00D6B9',
    }),
    h('path', {
      d: 'M6.32424 13.2168C9.23077 13.2168 11.7631 11.6126 13.0831 9.24238C13.1297 9.15887 13.1747 9.07537 13.218 8.99026C13.1522 9.11712 13.0783 9.23917 12.9964 9.35478C12.9675 9.39493 12.9386 9.43508 12.9081 9.47522C12.8696 9.525 12.831 9.57157 12.7909 9.61814C12.7588 9.65507 12.7266 9.6904 12.6929 9.72573C12.6255 9.79638 12.5548 9.86383 12.4809 9.92646C12.4392 9.96178 12.3991 9.99551 12.3557 10.0276C12.3059 10.0662 12.2545 10.1031 12.2031 10.1368C12.171 10.1593 12.1373 10.1802 12.1036 10.2011C12.0699 10.2219 12.0345 10.2428 11.9976 10.2637C11.9253 10.3038 11.8499 10.3424 11.7744 10.3761C11.7085 10.405 11.6411 10.4323 11.5737 10.458C11.4998 10.4853 11.4259 10.5094 11.3488 10.5302C11.2348 10.5624 11.1208 10.5864 11.0036 10.6041C10.9201 10.617 10.8334 10.6266 10.7483 10.633C10.6583 10.6394 10.5668 10.641 10.4753 10.641C10.3741 10.6394 10.2729 10.633 10.1702 10.6218C10.0947 10.6137 10.0192 10.6025 9.94375 10.5897C9.87791 10.5784 9.81208 10.564 9.74624 10.5479C9.71091 10.5399 9.67719 10.5302 9.64186 10.5206C9.54551 10.4949 9.44916 10.4676 9.35281 10.4403C9.30464 10.4259 9.25646 10.413 9.20989 10.3986C9.13763 10.3777 9.06698 10.3552 8.99632 10.3327C8.93851 10.3151 8.8807 10.2958 8.82289 10.2765C8.76829 10.2589 8.71209 10.2412 8.65749 10.2219L8.54508 10.1834C8.50012 10.1673 8.45355 10.1513 8.40859 10.1352L8.31224 10.0999C8.24801 10.0774 8.18378 10.0533 8.12115 10.0292C8.08421 10.0148 8.04728 10.0019 8.01035 9.98748C7.96057 9.96821 7.91239 9.94894 7.86261 9.92967C7.81123 9.90879 7.75823 9.88792 7.70685 9.86704L7.60568 9.82529L7.48043 9.7739L7.38408 9.73376L7.28452 9.6904L7.1978 9.65186L7.11912 9.61653L7.03883 9.5796L6.95693 9.54106L6.85255 9.49288L6.74336 9.4415C6.70482 9.42223 6.66628 9.40456 6.62774 9.38529L6.52978 9.33712C4.80192 8.4748 3.24267 7.31218 1.92269 5.90227C1.88254 5.86052 1.8167 5.85731 1.77335 5.89746C1.75247 5.91673 1.73962 5.94563 1.73962 5.97454L1.74284 10.9413V11.3444C1.74284 11.5788 1.85845 11.7972 2.05276 11.9273C3.31654 12.772 4.80353 13.22 6.32424 13.2168Z',
      fill: '#3370FF',
    }),
    h('path', {
      d: 'M14.8656 6.21539C13.8844 5.73525 12.7619 5.63248 11.7101 5.92795C11.6652 5.94079 11.6218 5.95364 11.5784 5.96649C11.5479 5.97612 11.5174 5.98576 11.4853 5.997C11.4243 6.01787 11.3633 6.04036 11.3039 6.06284C11.1963 6.10459 11.0919 6.15116 10.9875 6.20094C10.8783 6.25393 10.7707 6.31174 10.6663 6.37276C10.5588 6.43539 10.456 6.50283 10.3548 6.57509C10.2825 6.62648 10.2119 6.67947 10.1428 6.73407C10.0674 6.79509 9.99511 6.85611 9.92445 6.92195C9.88591 6.95728 9.84898 6.99261 9.81044 7.02954L9.61453 7.22224L9.47482 7.36034L9.32227 7.51129L9.17614 7.65581L9.02038 7.80997L8.83892 7.98982L8.70564 8.1215L8.66067 8.16485C8.6398 8.18573 8.61732 8.20821 8.59483 8.22909L8.56272 8.2612L8.51294 8.30777C8.49367 8.32544 8.476 8.34149 8.45673 8.35916C7.97338 8.80397 7.43383 9.18455 6.85413 9.49447L6.9585 9.54265L7.0404 9.58119L7.12069 9.61812L7.19938 9.65345L7.28609 9.69199L7.38565 9.73534L7.482 9.77549L7.60725 9.82688L7.70842 9.86863C7.75981 9.8895 7.8128 9.91038 7.86419 9.93125C7.91236 9.95052 7.96214 9.9698 8.01192 9.98907C8.04886 10.0035 8.08579 10.0164 8.12272 10.0308C8.18696 10.0549 8.25119 10.0774 8.31382 10.1015L8.41016 10.1368C8.45513 10.1529 8.50009 10.1689 8.54666 10.185L8.65907 10.2235C8.71366 10.2412 8.76826 10.2604 8.82447 10.2781C8.88228 10.2974 8.94008 10.315 8.99789 10.3343C9.06855 10.3568 9.14081 10.3777 9.21147 10.4002C9.25964 10.4146 9.30782 10.4291 9.35439 10.4419C9.45073 10.4692 9.54708 10.4965 9.64343 10.5222C9.67876 10.5318 9.71248 10.5399 9.74781 10.5495C9.81365 10.5656 9.87949 10.5784 9.94533 10.5912C10.0208 10.6041 10.0963 10.6153 10.1717 10.6234C10.2745 10.6346 10.3757 10.641 10.4769 10.6426C10.5684 10.6442 10.6599 10.641 10.7498 10.6346C10.8366 10.6282 10.9217 10.6185 11.0052 10.6057C11.1208 10.588 11.2364 10.5623 11.3504 10.5318C11.4259 10.511 11.5014 10.4869 11.5752 10.4596C11.6427 10.4355 11.7101 10.4082 11.776 10.3777C11.8514 10.344 11.9269 10.3054 11.9992 10.2653C12.0345 10.246 12.0698 10.2251 12.1052 10.2026C12.1405 10.1818 12.1726 10.1593 12.2047 10.1384C12.2561 10.1031 12.3075 10.0677 12.3573 10.0292C12.4006 9.99709 12.4424 9.96337 12.4825 9.92804C12.5548 9.86542 12.6254 9.79797 12.6929 9.72732C12.7266 9.69199 12.7587 9.65666 12.7908 9.61973C12.831 9.57316 12.8711 9.52498 12.9081 9.47681C12.9386 9.43827 12.9675 9.39812 12.9964 9.35637C13.0767 9.24075 13.1505 9.12032 13.2164 8.99506L13.2919 8.84572L13.9631 7.50807L13.9711 7.49202C14.1927 7.01348 14.4946 6.58312 14.8656 6.21539Z',
      fill: '#133C9A',
    }),
  ))
}

function formatBotIdentity(data) {
  const label = data.appName || data.openId
  const region = data.domain === 'lark' ? 'Lark 国际版' : '飞书国内版'
  const details = [region, `Open ID ${data.openId}`]
  if (typeof data.latency === 'number') details.push(`耗时 ${data.latency} ms`)
  return `${label}（${details.join('，')}）`
}

function describeProxyPlugin(plugins) {
  if (!plugins) {
    return {
      key: 'loading',
      badge: '检测中',
      palette: BADGE_STYLE.blue,
      text: '正在检测内置「代理」插件状态…',
      action: '',
    }
  }
  const entry = plugins.find(item => item.name === 'builtin:proxy')
  if (!entry || entry.disabled) {
    return {
      key: 'disabled',
      badge: '直连',
      palette: BADGE_STYLE.blue,
      text: '当前为直连。国内访问飞书无需代理；如接入海外 Lark 且网络受限，可启用内置「代理」插件。',
      action: '去配置代理',
    }
  }
  if (entry.notice) {
    return {
      key: `notice:${entry.notice}`,
      badge: '待配置',
      palette: BADGE_STYLE.amber,
      text: `「代理」插件已启用，但尚未完成配置：${entry.notice}`,
      action: '去配置代理',
    }
  }
  if (entry.state === 'failed') {
    return {
      key: `failed:${entry.error ?? ''}`,
      badge: '异常',
      palette: BADGE_STYLE.red,
      text: `「代理」插件启动失败${entry.error ? `：${entry.error}` : ''}，请前往插件页检查。`,
      action: '去查看',
    }
  }
  if (entry.state !== 'active') {
    return {
      key: `state:${entry.state}`,
      badge: '启动中',
      palette: BADGE_STYLE.blue,
      text: '「代理」插件正在准备中，就绪后会自动接管飞书 / Lark 请求。',
      action: '查看插件',
    }
  }
  return {
    key: 'active',
    badge: '已启用',
    palette: BADGE_STYLE.green,
    text: '已启用内置「代理」插件，API 请求、WebSocket 长连接与媒体下载均自动跟随全局代理。',
    action: '代理设置',
  }
}

function ProxyStatusBanner({ proxyStatus }) {
  return h('div', {
    className: 'bg-theme-item rounded-xl',
    style: {
      display: 'grid',
      gridTemplateColumns: 'minmax(0, 1fr)',
      gap: 6,
      padding: '12px 14px',
      minWidth: 0,
    },
  },
  h('div', {
    style: {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: '6px 10px',
      flexWrap: 'wrap',
      minWidth: 0,
    },
  },
  h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 } },
    h('span', { className: 'text-sm font-medium text-theme', style: { whiteSpace: 'nowrap', flexShrink: 0 } }, '网络代理'),
    pill(proxyStatus.badge, proxyStatus.palette),
  ),
  proxyStatus.action && h('a', {
    href: '#plugins',
    className: 'text-xs text-pink-500 hover:underline',
    style: { flexShrink: 0, fontWeight: 500, whiteSpace: 'nowrap' },
  }, proxyStatus.action)),
  h('p', { className: 'text-theme-secondary', style: mutedStyle }, proxyStatus.text))
}

function LongConnectionNotice() {
  return h('div', {
    className: 'bg-theme-item rounded-xl',
    style: { padding: '12px 14px', display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 6, minWidth: 0 },
  },
  h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px 8px', flexWrap: 'wrap', minWidth: 0 } },
    pill('长连接提示', BADGE_STYLE.blue),
    h('span', { className: 'text-xs font-medium text-theme', style: { overflowWrap: 'anywhere', minWidth: 0 } }, '先保存并启动本插件，再去开放平台保存「长连接」'),
  ),
  h('p', { className: 'text-theme-secondary', style: mutedStyle },
    '在飞书 / Lark 开放平台「事件与回调」中选择「使用长连接接收事件 / 回调」并点击保存前，必须先在本页保存凭证并等待上方状态变为「在线」，否则开放平台会提示未检测到客户端在线。群内接收非 @ 消息需额外开通 im:message.group_msg 权限。'))
}

function BotStatusCard({ bots }) {
  if (!bots.length) return null
  return h('div', { className: 'card', style: { padding: subCardPadding, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12, minWidth: 0 } },
    h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' } },
      h('span', { className: 'text-sm font-semibold text-theme' }, '连接状态'),
      bots.length > 1 && h('span', { className: 'text-theme-muted', style: { ...mutedStyle, whiteSpace: 'nowrap' } }, `${bots.length} 个机器人`),
    ),
    h('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 10, minWidth: 0 } },
      bots.map((bot) => {
        const badge = statusOf(bot.status)
        const displayName = bot.name && bot.name !== bot.selfId ? bot.name : `飞书机器人 ${bot.selfId}`
        return h('div', {
          key: bot.sid,
          className: 'bg-theme-item rounded-xl',
          style: { display: 'flex', alignItems: 'center', gap: 12, padding: '12px 14px', minWidth: 0 },
        },
        bot.avatar
          ? h('img', {
            src: bot.avatar,
            alt: displayName,
            style: { width: 40, height: 40, borderRadius: '9999px', objectFit: 'cover', flexShrink: 0 },
          })
          : h(FeishuLogo, { size: 40 }),
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('div', {
            className: 'text-sm font-medium text-theme',
            style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
          }, displayName),
          h('div', { className: 'text-xs text-theme-muted', style: { marginTop: 2, overflowWrap: 'anywhere', minWidth: 0 } }, `Open ID: ${bot.selfId}`),
        ),
        pill(badge.label, badge))
      }),
    ),
    bots.length > 1 && h('p', { className: 'text-theme-muted', style: mutedStyle },
      '当前运行了多个飞书 / Lark 机器人条目；下方配置对应第一个条目，其余条目请在「插件」页管理。'),
  )
}

function useConnectionTest(value, proxyKey) {
  const ctx = usePluginContext()
  const plugin = usePluginStatus()
  const available = !!plugin && !plugin.disabled && plugin.state === 'active'
  const [testing, setTesting] = useState(false)
  const [result, setResult] = useState(null)

  const domain = value?.domain ?? 'feishu'
  const appId = value?.appId ?? ''
  const appSecret = value?.appSecret ?? ''
  const apiBase = value?.apiBase ?? ''

  useEffect(() => {
    setResult(null)
  }, [domain, appId, appSecret, apiBase, proxyKey])

  const testConnection = async () => {
    if (!value || testing || !available) return
    setTesting(true)
    setResult(null)
    try {
      const data = await ctx.api('/api/feishu/test', { method: 'POST', body: { config: value } })
      setResult({ ok: true, data })
      ctx.toast(`连接成功：${data.appName || data.openId}`)
    } catch (e) {
      const message = e instanceof Error ? e.message : '连接测试失败'
      setResult({ ok: false, message })
      ctx.toast(message, 'error')
    } finally {
      setTesting(false)
    }
  }

  return { available, testing, result, testConnection }
}

function TestResultNotice({ result }) {
  if (!result) return null
  if (!result.ok) return h('p', { role: 'alert', style: errorStyle }, result.message)
  return h('div', {
    role: 'status',
    'aria-live': 'polite',
    className: 'bg-theme-item rounded-xl',
    style: { padding: '10px 14px', display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 4, minWidth: 0 },
  },
  h('p', { style: { ...mutedStyle, color: 'rgb(22 163 74)', fontWeight: 500 } },
    `连接成功：${formatBotIdentity(result.data)}`),
  h('p', { className: 'text-theme-muted', style: mutedStyle },
    '提示：凭证与机器人能力验证通过。保存设置使插件上线后，即可在开放平台「事件与回调」中保存长连接配置。'))
}

function AdvancedSettings({ proxyStatus, formProps, hasAdvancedError }) {
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (hasAdvancedError) setOpen(true)
  }, [hasAdvancedError])

  return h('section', {
    className: 'rounded-xl border border-theme-divider',
    style: { overflow: 'hidden', minWidth: 0 },
  },
  h('button', {
    type: 'button',
    'aria-expanded': open,
    onClick: () => setOpen(prev => !prev),
    className: 'text-theme hover:bg-theme-item',
    style: {
      width: '100%',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
      padding: accordionHeaderPadding,
      background: 'transparent',
      border: 0,
      cursor: 'pointer',
      textAlign: 'left',
    },
  },
  h('div', { style: { display: 'flex', alignItems: 'center', gap: '2px 10px', flexWrap: 'wrap', flex: 1, minWidth: 0 } },
    h('span', { className: 'text-sm font-semibold text-theme' }, '高级设置'),
    h('span', { className: 'text-theme-muted', style: mutedStyle }, '网络代理、自定义接口域名与媒体缓存'),
  ),
  h('span', { className: 'text-theme-muted', style: { display: 'inline-flex', alignItems: 'center', flexShrink: 0 } },
    h(Chevron, { open }))),
  open && h('div', {
    className: 'border-t border-theme-divider',
    style: { padding: accordionBodyPadding, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 20, minWidth: 0 },
  },
  h('div', { style: sectionStack },
    h('h5', { className: 'text-xs font-semibold text-theme-secondary', style: { margin: 0 } }, '网络'),
    h(ProxyStatusBanner, { proxyStatus }),
    h(SchemaForm, formProps(['apiBase'])),
  ),
  h('div', {
    className: 'border-t border-theme-divider',
    style: { paddingTop: 18, ...sectionStack },
  },
  h('h5', { className: 'text-xs font-semibold text-theme-secondary', style: { margin: 0 } }, '媒体缓存'),
  h(SchemaForm, formProps(['mediaMaxSize', 'mediaCacheDays'])))))
}

function FeishuFormBody({ schema, value, onChange, errors, onClearSecret, proxyStatus }) {
  const hasAdvancedError = Boolean(errors && ADVANCED_FIELDS.some(field => errors[field]))

  const formProps = fields => ({
    schema,
    value,
    onChange,
    errors,
    fields,
    ...(onClearSecret ? { onClearSecret } : {}),
  })

  return h('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 18, minWidth: 0 } },
    h('div', { style: sectionStack },
      h(SchemaForm, formProps(PRIMARY_FIELDS)),
      h(LongConnectionNotice),
    ),
    h(AdvancedSettings, { proxyStatus, formProps, hasAdvancedError }),
  )
}

function FeishuConfigEditor({ value, onChange, schema, errors }) {
  const plugins = usePlugins()
  const proxyStatus = useMemo(() => describeProxyPlugin(plugins), [plugins])
  return h(FeishuFormBody, { schema, value, onChange, errors, proxyStatus })
}

function FeishuSettings() {
  const config = usePluginConfig()
  const bots = useBots()
  const plugins = usePlugins()
  const proxyStatus = useMemo(() => describeProxyPlugin(plugins), [plugins])
  const feishuBots = (bots ?? []).filter(bot => bot.platform === 'feishu')
  const test = useConnectionTest(config.value, proxyStatus.key)

  const onSubmit = (event) => {
    event.preventDefault()
    if (!config.value || config.saving) return
    void config.save()
  }

  return h('div', { style: stack },
    h(BotStatusCard, { bots: feishuBots }),
    h('form', { className: 'card', style: { padding: cardPadding, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 20, minWidth: 0 }, onSubmit },
      h('div', {
        style: {
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          gap: '10px 16px',
          flexWrap: 'wrap',
          minWidth: 0,
        },
      },
      h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: 12, flex: '1 1 280px', minWidth: 0 } },
        h(FeishuLogo, { size: 44 }),
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('h3', { className: 'text-lg font-semibold text-theme', style: { margin: 0, overflowWrap: 'anywhere' } }, '飞书 / Lark'),
          h('p', { className: 'text-sm text-theme-secondary', style: { margin: '4px 0 0', overflowWrap: 'anywhere' } },
            '通过官方 WebSocket 长连接接入飞书（CN）或 Lark（海外）企业自建应用机器人，无需公网 IP'),
        ),
      ),
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px 14px', flexWrap: 'wrap', maxWidth: '100%', paddingTop: 2 } },
        LINKS.map(link => h('a', {
          key: link.href,
          href: link.href,
          target: '_blank',
          rel: 'noopener noreferrer',
          className: 'text-sm text-pink-500 hover:underline',
          style: { display: 'inline-flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap' },
        }, link.label)),
      )),
      config.error
        ? h('p', { role: 'alert', style: errorStyle }, `加载配置失败：${config.error}`)
        : !config.value
          ? h('p', { className: 'text-sm text-theme-muted', style: { margin: '12px 0' } }, '正在加载配置…')
          : h(FeishuFormBody, {
            schema: config.schema,
            value: config.value,
            onChange: config.setValue,
            errors: config.errors,
            onClearSecret: config.clearSecret,
            proxyStatus,
          }),
      h(TestResultNotice, { result: test.result }),
      config.errors?.[''] && h('p', { role: 'alert', style: errorStyle }, config.errors['']),
      config.value && !config.error && h('div', {
        style: { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 10, flexWrap: 'wrap' },
      },
      h('button', {
        type: 'button',
        onClick: test.testConnection,
        disabled: test.testing || config.saving || !test.available,
        title: test.available
          ? '用当前表单配置测试 App ID / App Secret 与机器人能力，无需先保存'
          : '启用并加载本插件后可测试连接',
        className: 'btn-glass',
        style: iconBtnStyle,
      },
      h(Icon, { name: 'send', size: 16 }),
      test.testing ? '正在测试连接…' : '测试连接'),
      h('button', {
        type: 'submit',
        disabled: config.saving,
        className: 'btn-primary',
        style: actionBtnStyle,
      }, config.saving ? '保存中…' : '保存设置')),
    ),
  )
}

/** @type {import('@luckylillia-dev/plugin-sdk/webui').WebUIPlugin} */
export default function apply(ctx) {
  ctx.config(FeishuConfigEditor)
  ctx.page({
    id: 'feishu',
    title: '飞书 / Lark',
    icon: 'send',
    component: FeishuSettings,
    order: 10,
    settings: true,
  })
}
