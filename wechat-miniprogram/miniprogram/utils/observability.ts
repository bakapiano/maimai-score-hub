import { getApiBaseUrl, STORAGE_KEYS } from './config'
import { getMiniProgramProvider } from './platform'

export type MiniProgramDisplayMode = 'wechat_miniprogram' | 'qq_miniprogram'

type AttrValue = string | number | boolean | null
type Attrs = Record<string, AttrValue | AttrValue[]>

interface RumEventPayload {
  ts: string
  sessionId: string
  routeTemplate: string
  browser: string
  os: string
  deviceType: string
  loadMs?: number
  apiWaitMs?: number
  jsError?: boolean
  networkError?: boolean
  errorName?: string
  errorMessage?: string
  errorStack?: string
  appVersion: string
  displayMode: MiniProgramDisplayMode
  attrs?: Attrs
}

interface AnalyticsEventPayload {
  ts: string
  eventName: string
  sessionId: string
  routeTemplate: string
  source: 'frontend'
  appVersion: string
  displayMode: MiniProgramDisplayMode
  properties?: Attrs
}

const MAX_QUEUE_SIZE = 40
const FLUSH_BATCH_THRESHOLD = 10
const FLUSH_INTERVAL_MS = 10_000
const ERROR_DEDUPE_WINDOW_MS = 30_000

const rumQueue: RumEventPayload[] = []
const eventQueue: AnalyticsEventPayload[] = []
const recentErrorTimestamps = new Map<string, number>()

let flushTimer: number | null = null
let cachedSessionId = ''
let cachedMeta: {
  displayMode: MiniProgramDisplayMode
  browser: string
  os: string
  deviceType: string
  appVersion: string
} | null = null
let lastRouteTemplate = '/sync'

function truncate(val: string, maxLen: number): string {
  return val.length > maxLen ? val.slice(0, maxLen) : val
}

function getSessionId(): string {
  if (cachedSessionId) return cachedSessionId
  const rand = Math.random().toString(36).slice(2, 10)
  cachedSessionId = `mp_${Date.now().toString(36)}_${rand}`
  return cachedSessionId
}

function normalizePlatform(raw?: string): string {
  const p = String(raw || '').toLowerCase()
  if (p.includes('ios')) return 'iOS'
  if (p.includes('android')) return 'Android'
  if (p.includes('win')) return 'Windows'
  if (p.includes('mac')) return 'macOS'
  if (p.includes('devtools')) return 'devtools'
  return p || 'unknown'
}

function getClientMeta() {
  if (cachedMeta) return cachedMeta
  const provider = getMiniProgramProvider()
  let platform = 'unknown'
  let version = 'mp-0.2.0'
  try {
    const wxAny = wx as unknown as {
      getDeviceInfo?: () => { platform?: string }
      getAccountInfoSync?: () => { miniProgram?: { version?: string } }
    }
    if (typeof wxAny.getDeviceInfo === 'function') {
      platform = wxAny.getDeviceInfo()?.platform || 'unknown'
    } else if (typeof wx.getSystemInfoSync === 'function') {
      platform = wx.getSystemInfoSync()?.platform || 'unknown'
    }
    const mpVer =
      typeof wxAny.getAccountInfoSync === 'function'
        ? wxAny.getAccountInfoSync()?.miniProgram?.version
        : ''
    if (mpVer) {
      version = `mp-${mpVer}`
    }
  } catch {
    // Ignore platform detection failures on restricted runtimes
  }
  const os = normalizePlatform(platform)
  const deviceType = os === 'Windows' || os === 'macOS' ? 'desktop' : 'mobile'
  cachedMeta = {
    displayMode: provider === 'qq' ? 'qq_miniprogram' : 'wechat_miniprogram',
    browser: provider === 'qq' ? 'QQMiniProgram' : 'WeChatMiniProgram',
    os,
    deviceType,
    appVersion: version,
  }
  return cachedMeta
}

function sanitizeApiPath(rawPath: string): string {
  const noQuery = rawPath.split('?')[0].split('#')[0] || '/'
  return noQuery
    .replace(/\/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, '/:id')
    .replace(/\/\d{6,}/g, '/:id')
    .slice(0, 64)
}

function ensureFlushTimer(): void {
  if (flushTimer !== null) return
  flushTimer = setTimeout(() => {
    flushTimer = null
    flushObservability()
  }, FLUSH_INTERVAL_MS) as unknown as number
}

function pushRum(event: RumEventPayload): void {
  if (rumQueue.length >= MAX_QUEUE_SIZE) {
    rumQueue.shift()
  }
  rumQueue.push(event)
  if (rumQueue.length >= FLUSH_BATCH_THRESHOLD) {
    flushObservability()
  } else {
    ensureFlushTimer()
  }
}

function pushEvent(event: AnalyticsEventPayload): void {
  if (eventQueue.length >= MAX_QUEUE_SIZE) {
    eventQueue.shift()
  }
  eventQueue.push(event)
  if (eventQueue.length >= FLUSH_BATCH_THRESHOLD) {
    flushObservability()
  } else {
    ensureFlushTimer()
  }
}

function postBatch(endpoint: string, payload: Record<string, unknown>): void {
  try {
    const base = getApiBaseUrl().replace(/\/+$/, '')
    const header: Record<string, string> = {
      'Content-Type': 'application/json',
    }
    const token = wx.getStorageSync(STORAGE_KEYS.ACCESS_TOKEN)
    if (token && typeof token === 'string') {
      header.Authorization = `Bearer ${token}`
    }
    wx.request({
      url: `${base}${endpoint}`,
      method: 'POST',
      data: payload,
      header,
      timeout: 5000,
      fail() {
        // Silently drop telemetry failures to avoid affecting UX or recursive loops.
      },
    })
  } catch {
    // Ignore telemetry failures
  }
}

export function flushObservability(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  if (rumQueue.length > 0) {
    const batch = rumQueue.splice(0, rumQueue.length)
    postBatch('/observability/rum', { events: batch })
  }
  if (eventQueue.length > 0) {
    const batch = eventQueue.splice(0, eventQueue.length)
    postBatch('/observability/events', { events: batch })
  }
}

export function trackPageView(routeTemplate: string): void {
  lastRouteTemplate = routeTemplate
  const meta = getClientMeta()
  pushEvent({
    ts: new Date().toISOString(),
    eventName: 'page_view',
    sessionId: getSessionId(),
    routeTemplate,
    source: 'frontend',
    appVersion: meta.appVersion,
    displayMode: meta.displayMode,
  })
}

export function trackFeatureEvent(
  eventName: string,
  routeTemplate?: string,
  properties?: Attrs,
): void {
  const meta = getClientMeta()
  pushEvent({
    ts: new Date().toISOString(),
    eventName: truncate(eventName, 64),
    sessionId: getSessionId(),
    routeTemplate: routeTemplate || lastRouteTemplate,
    source: 'frontend',
    appVersion: meta.appVersion,
    displayMode: meta.displayMode,
    properties,
  })
}

export function trackScoreTabDwell(tab: string, dwellMs: number): void {
  if (!Number.isFinite(dwellMs) || dwellMs < 300) return
  const bounded = Math.min(Math.round(dwellMs), 600_000)
  trackFeatureEvent('score_tab_dwell', '/scores', {
    tab,
    dwellMs: bounded,
  })
}

export function recordPageLoad(routeTemplate: string, loadMs: number): void {
  if (!Number.isFinite(loadMs) || loadMs <= 0) return
  const meta = getClientMeta()
  pushRum({
    ts: new Date().toISOString(),
    sessionId: getSessionId(),
    routeTemplate,
    browser: meta.browser,
    os: meta.os,
    deviceType: meta.deviceType,
    loadMs: Math.round(loadMs),
    appVersion: meta.appVersion,
    displayMode: meta.displayMode,
  })
}

export function recordApiMetric(input: {
  path: string
  method: string
  statusCode: number
  durationMs: number
  networkError?: boolean
  errorName?: string
  errorMessage?: string
}): void {
  if (!input.path || input.path.includes('/observability/')) return
  const isErr = Boolean(input.networkError) || input.statusCode === 0 || input.statusCode >= 500
  const isSlow = input.durationMs >= 800
  // Report all errors and slow calls; lightly sample healthy fast calls (10%) to keep volume lean.
  if (!isErr && !isSlow && Math.random() > 0.1) return
  const meta = getClientMeta()
  pushRum({
    ts: new Date().toISOString(),
    sessionId: getSessionId(),
    routeTemplate: lastRouteTemplate,
    browser: meta.browser,
    os: meta.os,
    deviceType: meta.deviceType,
    apiWaitMs: Math.max(0, Math.round(input.durationMs)),
    networkError: isErr || undefined,
    errorName: isErr ? truncate(input.errorName || `HTTP_${input.statusCode}`, 48) : undefined,
    errorMessage:
      isErr && input.errorMessage ? truncate(input.errorMessage, 500) : undefined,
    appVersion: meta.appVersion,
    displayMode: meta.displayMode,
    attrs: {
      apiPath: sanitizeApiPath(input.path),
      method: input.method,
      statusCode: input.statusCode,
    },
  })
}

export function recordJsError(err: unknown, routeTemplate?: string): void {
  let errorName = 'Error'
  let errorMessage = ''
  let errorStack = ''
  if (err instanceof Error) {
    errorName = err.name || 'Error'
    errorMessage = err.message || String(err)
    errorStack = err.stack || ''
  } else if (typeof err === 'string') {
    errorMessage = err
    const firstLine = err.split('\n')[0] || ''
    if (firstLine.includes(':')) {
      errorName = firstLine.split(':')[0].trim().slice(0, 48) || 'Error'
    }
  } else {
    try {
      errorMessage = JSON.stringify(err)
    } catch {
      errorMessage = String(err)
    }
  }

  const dedupeKey = `${errorName}:${errorMessage.slice(0, 120)}`
  const now = Date.now()
  const prevAt = recentErrorTimestamps.get(dedupeKey) ?? 0
  if (now - prevAt < ERROR_DEDUPE_WINDOW_MS) return
  recentErrorTimestamps.set(dedupeKey, now)

  const meta = getClientMeta()
  pushRum({
    ts: new Date().toISOString(),
    sessionId: getSessionId(),
    routeTemplate: routeTemplate || lastRouteTemplate,
    browser: meta.browser,
    os: meta.os,
    deviceType: meta.deviceType,
    jsError: true,
    errorName: truncate(errorName, 48),
    errorMessage: truncate(errorMessage, 1000),
    errorStack: errorStack ? truncate(errorStack, 4000) : undefined,
    appVersion: meta.appVersion,
    displayMode: meta.displayMode,
  })
}
