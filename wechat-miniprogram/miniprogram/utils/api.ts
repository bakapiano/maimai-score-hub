import { DEFAULT_CDN_BASE_URL, getApiBaseUrl, STORAGE_KEYS } from './config'
import { recordApiMetric } from './observability'
import {
  AuthSessionSummary,
  CabinetScoreJob,
  DxnetRecentStats,
  DxnetScoreJob,
  FriendLoginPollResponse,
  FriendLoginRequestResponse,
  LatestSyncData,
  LoginByQrAsyncResponse,
  LoginByQrFastResponse,
  ManualScoreUpdateItem,
  MusicAliasEntry,
  MusicRow,
  QrLoginPollResponse,
  ScoreChangeHistoryResponse,
  ScoreHistoryCalendarResponse,
  ScoreHistoryFeedResponse,
  StatsCardState,
  UserProfile,
} from './types'

export class ApiError extends Error {
  status: number
  code?: string
  constructor(status: number, message: string, code?: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

export function getAccessToken(): string {
  const token = wx.getStorageSync(STORAGE_KEYS.ACCESS_TOKEN)
  return typeof token === 'string' ? token : ''
}

export function getRefreshToken(): string {
  const token = wx.getStorageSync(STORAGE_KEYS.REFRESH_TOKEN)
  return typeof token === 'string' ? token : ''
}

export function isMpAutoLoginPaused(): boolean {
  try {
    return wx.getStorageSync(STORAGE_KEYS.MP_AUTO_LOGIN_PAUSED) === true
  } catch {
    return false
  }
}

export function setMpAutoLoginPaused(paused: boolean): void {
  try {
    if (paused) {
      wx.setStorageSync(STORAGE_KEYS.MP_AUTO_LOGIN_PAUSED, true)
    } else {
      wx.removeStorageSync(STORAGE_KEYS.MP_AUTO_LOGIN_PAUSED)
    }
  } catch {
    // ignore storage error
  }
}

export function saveAuthTokens(token: string, refreshToken?: string | null): void {
  wx.setStorageSync(STORAGE_KEYS.ACCESS_TOKEN, token)
  if (refreshToken) {
    wx.setStorageSync(STORAGE_KEYS.REFRESH_TOKEN, refreshToken)
  }
  setMpAutoLoginPaused(false)
}

export function persistLastAccount(user?: { friendCode?: string | null; username?: string | null }): void {
  if (user?.friendCode) {
    wx.setStorageSync(STORAGE_KEYS.LAST_FRIEND_CODE, String(user.friendCode))
  }
  if (user?.username) {
    wx.setStorageSync(STORAGE_KEYS.LAST_USERNAME, String(user.username))
  }
}

export function clearAuthState(): void {
  wx.removeStorageSync(STORAGE_KEYS.ACCESS_TOKEN)
  wx.removeStorageSync(STORAGE_KEYS.REFRESH_TOKEN)
  wx.removeStorageSync(STORAGE_KEYS.USER_PROFILE)
  wx.removeStorageSync(STORAGE_KEYS.LATEST_SYNC)
}

export function clearNonSessionCache(): void {
  memoryMusicMap = null
  memoryAliasMap = null
  wx.removeStorageSync(STORAGE_KEYS.MUSIC_CATALOG)
  wx.removeStorageSync(STORAGE_KEYS.MUSIC_CATALOG_AT)
  wx.removeStorageSync(STORAGE_KEYS.MUSIC_ALIASES)
}

function buildUrl(path: string, baseOverride?: string): string {
  if (/^https?:\/\//i.test(path)) return path
  const base = (baseOverride || getApiBaseUrl()).replace(/\/+$/, '')
  return `${base}${path.startsWith('/') ? '' : '/'}${path}`
}

function extractErrorMessage(data: unknown, statusCode: number): { message: string; code?: string } {
  if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>
    let msg = `请求失败 (${statusCode})`
    if (typeof obj.message === 'string') {
      msg = obj.message
    } else if (obj.message && typeof obj.message === 'object') {
      const inner = (obj.message as { message?: unknown }).message
      if (typeof inner === 'string') msg = inner
    } else if (Array.isArray(obj.message)) {
      msg = obj.message.join('；')
    } else if (typeof obj.error === 'string') {
      msg = obj.error
    }
    const code = typeof obj.code === 'string' ? obj.code : undefined
    return { message: msg, code }
  }
  if (typeof data === 'string' && data.trim()) {
    return { message: data.trim().slice(0, 120) }
  }
  return { message: `请求失败 (${statusCode})` }
}

let refreshingPromise: Promise<string | null> | null = null

async function tryRefreshToken(): Promise<string | null> {
  const refreshToken = getRefreshToken()
  if (!refreshToken) return null
  if (refreshingPromise) return refreshingPromise

  refreshingPromise = new Promise<string | null>((resolve) => {
    wx.request({
      url: buildUrl('/auth/refresh'),
      method: 'POST',
      data: { refreshToken },
      header: { 'Content-Type': 'application/json' },
      success(res) {
        if (res.statusCode >= 200 && res.statusCode < 300 && res.data && typeof res.data === 'object') {
          const body = res.data as { token?: string; refreshToken?: string }
          if (body.token) {
            saveAuthTokens(body.token, body.refreshToken || refreshToken)
            resolve(body.token)
            return
          }
        }
        resolve(null)
      },
      fail() {
        resolve(null)
      },
    })
  }).finally(() => {
    refreshingPromise = null
  })

  return refreshingPromise
}

export async function request<T>(
  path: string,
  options: {
    method?: 'GET' | 'POST' | 'PUT' | 'DELETE'
    data?: Record<string, unknown> | string
    auth?: boolean
    baseOverride?: string
    timeout?: number
  } = {},
): Promise<T> {
  const { method = 'GET', data, auth = true, baseOverride, timeout = 20000 } = options

  const exec = (tokenOverride?: string): Promise<{ statusCode: number; data: unknown }> =>
    new Promise((resolve, reject) => {
      const header: Record<string, string> = {
        'Content-Type': 'application/json',
      }
      const token = tokenOverride ?? (auth ? getAccessToken() : '')
      if (auth && token) {
        header.Authorization = `Bearer ${token}`
      }
      wx.request({
        url: buildUrl(path, baseOverride),
        method,
        data,
        header,
        timeout,
        success(res) {
          resolve({ statusCode: res.statusCode, data: res.data })
        },
        fail(err) {
          reject(new ApiError(0, err.errMsg || '网络请求失败，请检查网络连接'))
        },
      })
    })

  const t0 = Date.now()
  let res: { statusCode: number; data: unknown }
  try {
    res = await exec()
    if (res.statusCode === 401 && auth && !path.includes('/auth/')) {
      const refreshed = await tryRefreshToken()
      if (refreshed) {
        res = await exec(refreshed)
      }
    }
  } catch (err) {
    const apiErr = err instanceof ApiError ? err : null
    recordApiMetric({
      path,
      method,
      statusCode: apiErr?.status ?? 0,
      durationMs: Date.now() - t0,
      networkError: true,
      errorName: 'NetworkError',
      errorMessage: err instanceof Error ? err.message : String(err),
    })
    throw err
  }

  recordApiMetric({
    path,
    method,
    statusCode: res.statusCode,
    durationMs: Date.now() - t0,
    errorMessage:
      res.statusCode >= 500 ? extractErrorMessage(res.data, res.statusCode).message : undefined,
  })

  if (res.statusCode < 200 || res.statusCode >= 300) {
    const parsed = extractErrorMessage(res.data, res.statusCode)
    throw new ApiError(res.statusCode, parsed.message, parsed.code)
  }

  return res.data as T
}

export async function checkHealth(): Promise<{ status?: string }> {
  return request<{ status?: string }>('/health', { auth: false, timeout: 8000 })
}

/* ==================== Auth ==================== */

export async function loginWithPassword(
  account: string,
  password: string,
  identifier: 'username' | 'friendCode' = 'username',
): Promise<{ token: string; refreshToken?: string; user: UserProfile }> {
  const trimmed = account.trim()
  const body: Record<string, string> =
    identifier === 'friendCode' || /^\d{15}$/.test(trimmed)
      ? { friendCode: trimmed, password }
      : { username: trimmed, password }
  const res = await request<{ token: string; refreshToken?: string; user: UserProfile }>(
    '/auth/password-login',
    { method: 'POST', data: body, auth: false },
  )
  saveAuthTokens(res.token, res.refreshToken)
  persistLastAccount(res.user)
  wx.setStorageSync(STORAGE_KEYS.USER_PROFILE, res.user)
  return res
}

export async function loginWithQrCode(
  qrCode: string,
): Promise<LoginByQrFastResponse | LoginByQrAsyncResponse> {
  return request<LoginByQrFastResponse | LoginByQrAsyncResponse>('/auth/qr-login', {
    method: 'POST',
    data: { qrCode: qrCode.trim() },
    auth: false,
    timeout: 30000,
  })
}

export async function loginWithQrImage(
  filePath: string,
): Promise<LoginByQrFastResponse | LoginByQrAsyncResponse> {
  return new Promise((resolve, reject) => {
    wx.uploadFile({
      url: buildUrl('/auth/qr-login'),
      filePath,
      name: 'image',
      success(res) {
        let parsed: unknown = res.data
        try {
          parsed = typeof res.data === 'string' ? JSON.parse(res.data) : res.data
        } catch {
          // keep raw
        }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(parsed as LoginByQrFastResponse | LoginByQrAsyncResponse)
          return
        }
        const err = extractErrorMessage(parsed, res.statusCode)
        reject(new ApiError(res.statusCode, err.message, err.code))
      },
      fail(err) {
        reject(new ApiError(0, err.errMsg || '上传二维码图片失败'))
      },
    })
  })
}

export async function pollQrLoginAttempt(attemptId: string): Promise<QrLoginPollResponse> {
  return request<QrLoginPollResponse>(`/auth/qr-login/${encodeURIComponent(attemptId)}`, {
    method: 'GET',
    auth: false,
  })
}

export async function createFriendLoginRequest(
  friendCode: string,
  method: 'bot_sends_request' | 'user_sends_request',
): Promise<FriendLoginRequestResponse> {
  return request<FriendLoginRequestResponse>('/auth/login-requests', {
    method: 'POST',
    data: { friendCode: friendCode.trim(), method },
    auth: false,
    timeout: 15000,
  })
}

export async function pollFriendLoginRequest(jobId: string): Promise<FriendLoginPollResponse> {
  return request<FriendLoginPollResponse>(`/auth/login-requests/${encodeURIComponent(jobId)}`, {
    method: 'GET',
    auth: false,
  })
}

export async function verifyFriendLoginRequest(jobId: string): Promise<FriendLoginPollResponse> {
  return request<FriendLoginPollResponse>(
    `/auth/login-requests/${encodeURIComponent(jobId)}/verify`,
    { method: 'POST', auth: false },
  )
}

export interface MiniProgramLoginBoundResponse {
  bound: true
  provider: 'wechat' | 'qq'
  token: string
  refreshToken?: string
  user: UserProfile & { displayName?: string | null }
}

export interface MiniProgramLoginCheckBoundResponse {
  bound: true
  provider: 'wechat' | 'qq'
  loginTicket: string
  user: UserProfile & { displayName?: string | null }
}

export interface MiniProgramLoginUnboundResponse {
  bound: false
  provider: 'wechat' | 'qq'
  bindTicket: string
}

export type MiniProgramLoginResponse =
  | MiniProgramLoginBoundResponse
  | MiniProgramLoginUnboundResponse

export type MiniProgramLoginCheckResponse =
  | MiniProgramLoginCheckBoundResponse
  | MiniProgramLoginUnboundResponse

export interface MiniProgramBindingSummary {
  bound: boolean
  boundAt: string | null
}

export interface MiniProgramBindingsResponse {
  wechat: MiniProgramBindingSummary
  qq: MiniProgramBindingSummary
}

export async function loginWithMiniProgram(
  provider: 'wechat' | 'qq',
  code: string,
): Promise<MiniProgramLoginResponse> {
  return request<MiniProgramLoginResponse>('/auth/miniprogram/login', {
    method: 'POST',
    data: { provider, code },
    auth: false,
    timeout: 15000,
  })
}

export async function checkMiniProgramLogin(
  provider: 'wechat' | 'qq',
  code: string,
): Promise<MiniProgramLoginCheckResponse> {
  return request<MiniProgramLoginCheckResponse>('/auth/miniprogram/login', {
    method: 'POST',
    data: { provider, code, checkOnly: true },
    auth: false,
    timeout: 15000,
  })
}

export async function loginWithMiniProgramTicket(
  loginTicket: string,
): Promise<MiniProgramLoginBoundResponse> {
  return request<MiniProgramLoginBoundResponse>('/auth/miniprogram/login', {
    method: 'POST',
    data: { loginTicket },
    auth: false,
    timeout: 15000,
  })
}

export async function getMiniProgramBindings(): Promise<MiniProgramBindingsResponse> {
  return request<MiniProgramBindingsResponse>('/me/miniprogram-bindings', {
    method: 'GET',
  })
}

export async function bindMiniProgramIdentity(body: {
  bindTicket?: string
  provider?: 'wechat' | 'qq'
  code?: string
  replace?: boolean
}): Promise<{ ok: true; provider: 'wechat' | 'qq'; bindings: MiniProgramBindingsResponse }> {
  return request<{
    ok: true
    provider: 'wechat' | 'qq'
    bindings: MiniProgramBindingsResponse
  }>('/me/miniprogram-bindings', {
    method: 'POST',
    data: body as unknown as Record<string, unknown>,
    timeout: 15000,
  })
}

export async function unbindMiniProgramIdentity(
  provider: 'wechat' | 'qq',
): Promise<{ ok: true; provider: 'wechat' | 'qq'; bindings: MiniProgramBindingsResponse }> {
  return request<{
    ok: true
    provider: 'wechat' | 'qq'
    bindings: MiniProgramBindingsResponse
  }>(`/me/miniprogram-bindings/${encodeURIComponent(provider)}`, {
    method: 'DELETE',
  })
}

export async function logoutSession(): Promise<void> {
  const refreshToken = getRefreshToken()
  try {
    if (getAccessToken()) {
      await request('/auth/logout', {
        method: 'POST',
        data: refreshToken ? { refreshToken } : {},
        auth: true,
      })
    }
  } catch {
    // Ignore logout network error; always clear local state
  } finally {
    clearAuthState()
  }
}

/* ==================== User Profile & Account ==================== */

export async function fetchMyProfile(): Promise<UserProfile> {
  const profile = await request<UserProfile>('/me')
  persistLastAccount(profile)
  wx.setStorageSync(STORAGE_KEYS.USER_PROFILE, profile)
  return profile
}

export async function updateMyProfile(
  patch: Partial<{
    autoUpdate: boolean
    divingFishImportToken: string | null
    lxnsImportToken: string | null
  }>,
): Promise<UserProfile> {
  const profile = await request<UserProfile>('/me', {
    method: 'PUT',
    data: patch as Record<string, unknown>,
  })
  wx.setStorageSync(STORAGE_KEYS.USER_PROFILE, profile)
  return profile
}

export async function updateMyPassword(body: {
  username?: string
  currentPassword?: string
  newPassword?: string
}): Promise<{ username?: string | null; hasPassword?: boolean }> {
  return request<{ username?: string | null; hasPassword?: boolean }>('/me/password', {
    method: 'PUT',
    data: body as Record<string, unknown>,
  })
}

export async function deleteMyAccount(): Promise<void> {
  await request('/me', { method: 'DELETE' })
  clearAuthState()
}

export async function listMySessions(): Promise<AuthSessionSummary[]> {
  return request<AuthSessionSummary[]>('/me/sessions')
}

export async function revokeMySession(id: string): Promise<void> {
  await request(`/me/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

export async function revokeOtherMySessions(): Promise<void> {
  await request('/me/sessions/revoke-others', { method: 'POST', data: {} })
}

export async function getStatsCardState(): Promise<StatsCardState> {
  return request<StatsCardState>('/me/stats-card')
}

export async function changeStatsCardState(
  action: 'enable' | 'rotate' | 'disable',
): Promise<StatsCardState> {
  const suffix = action === 'rotate' ? '/rotate' : ''
  const method = action === 'disable' ? 'DELETE' : 'POST'
  return request<StatsCardState>(`/me/stats-card${suffix}`, {
    method,
    data: method === 'POST' ? {} : undefined,
  })
}

/* ==================== Cabinet & Prober Sync ==================== */

export async function bindCabinetByText(
  qrCode: string,
): Promise<{ ok: boolean; pending?: boolean; attemptId?: string }> {
  return request<{ ok: boolean; pending?: boolean; attemptId?: string }>('/me/cabinet', {
    method: 'PUT',
    data: { qrCode: qrCode.trim() },
    timeout: 30000,
  })
}

export async function unbindCabinet(): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>('/me/cabinet', { method: 'DELETE' })
}

export async function fetchDivingFishImportToken(
  username: string,
  password: string,
): Promise<{ importToken?: string; token?: string; message?: string }> {
  return request<{ importToken?: string; token?: string; message?: string }>(
    '/me/prober-tokens/diving-fish',
    {
      method: 'POST',
      data: { username, password },
    },
  )
}

export async function createDxnetScoreJob(
  diffsToScrape?: number[],
): Promise<{ jobId?: string; job: DxnetScoreJob }> {
  const data: Record<string, unknown> = { jobType: 'update_score' }
  if (diffsToScrape && diffsToScrape.length > 0) {
    data.diffsToScrape = diffsToScrape
  }
  return request<{ jobId?: string; job: DxnetScoreJob }>('/me/dxnet-jobs', {
    method: 'POST',
    data,
  })
}

export async function getActiveDxnetScoreJob(): Promise<{ job: DxnetScoreJob | null }> {
  return request<{ job: DxnetScoreJob | null }>('/me/dxnet-jobs/active')
}

export async function getDxnetScoreJob(jobId: string): Promise<DxnetScoreJob> {
  return request<DxnetScoreJob>(`/me/dxnet-jobs/${encodeURIComponent(jobId)}`)
}

export async function verifyDxnetScoreJob(jobId: string): Promise<{ job: DxnetScoreJob }> {
  return request<{ job: DxnetScoreJob }>(`/me/dxnet-jobs/${encodeURIComponent(jobId)}/verify`, {
    method: 'POST',
    data: {},
  })
}

export async function createDxnetFriendshipJob(): Promise<{ jobId?: string; job: DxnetScoreJob }> {
  return request<{ jobId?: string; job: DxnetScoreJob }>('/me/dxnet-jobs', {
    method: 'POST',
    data: { jobType: 'send_friend_request' },
  })
}

export async function fetchDxnetRecentStats(): Promise<{ dxnetJobs: DxnetRecentStats }> {
  return request<{ dxnetJobs: DxnetRecentStats }>('/statistics', {
    method: 'GET',
    auth: false,
  })
}

export async function createCabinetScoreJobByText(
  qrCode: string,
): Promise<{ jobId: string; job: CabinetScoreJob }> {
  return request<{ jobId: string; job: CabinetScoreJob }>('/me/cabinet-score-jobs', {
    method: 'POST',
    data: { qrCode: qrCode.trim() },
    timeout: 25000,
  })
}

export async function createCabinetScoreJobByImage(
  filePath: string,
): Promise<{ jobId: string; job: CabinetScoreJob }> {
  const token = getAccessToken()
  return new Promise((resolve, reject) => {
    wx.uploadFile({
      url: buildUrl('/me/cabinet-score-jobs'),
      filePath,
      name: 'image',
      header: token ? { Authorization: `Bearer ${token}` } : {},
      success(res) {
        let parsed: unknown = res.data
        try {
          parsed = typeof res.data === 'string' ? JSON.parse(res.data) : res.data
        } catch {
          // keep raw string
        }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(parsed as { jobId: string; job: CabinetScoreJob })
          return
        }
        const err = extractErrorMessage(parsed, res.statusCode)
        reject(new ApiError(res.statusCode, err.message, err.code))
      },
      fail(err) {
        reject(new ApiError(0, err.errMsg || '上传图片失败'))
      },
    })
  })
}

export async function getCabinetScoreJob(jobId: string): Promise<CabinetScoreJob> {
  return request<CabinetScoreJob>(`/me/cabinet-score-jobs/${encodeURIComponent(jobId)}`)
}

export async function getActiveCabinetScoreJob(): Promise<{ job: CabinetScoreJob | null }> {
  return request<{ job: CabinetScoreJob | null }>('/me/cabinet-score-jobs/active')
}

export async function recognizeScoreOcrImage(filePath: string): Promise<unknown> {
  const token = getAccessToken()
  return new Promise((resolve, reject) => {
    wx.uploadFile({
      url: buildUrl('/me/ocr/recognize'),
      filePath,
      name: 'images',
      header: token ? { Authorization: `Bearer ${token}` } : {},
      timeout: 35000,
      success(res) {
        let parsed: unknown = res.data
        try {
          parsed = typeof res.data === 'string' ? JSON.parse(res.data) : res.data
        } catch {
          // keep raw
        }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(parsed)
          return
        }
        const err = extractErrorMessage(parsed, res.statusCode)
        reject(new ApiError(res.statusCode, err.message, err.code))
      },
      fail(err) {
        reject(new ApiError(0, err.errMsg || '上传成绩图失败'))
      },
    })
  })
}

export async function triggerProberExport(
  target: 'diving-fish' | 'lxns',
): Promise<{ exportJobId: string; status: string }> {
  return request<{ exportJobId: string; status: string }>(
    `/me/sync/latest/exports/${target}`,
    { method: 'POST' },
  )
}

/* ==================== Scores, History & Exports ==================== */

export async function fetchLatestSync(): Promise<LatestSyncData> {
  const data = await request<LatestSyncData>('/me/sync/latest', { timeout: 30000 })
  try {
    wx.setStorageSync(STORAGE_KEYS.LATEST_SYNC, data)
  } catch {
    // Storage quota fallback
  }
  return data
}

export async function fetchScoreHistoryCalendar(params: {
  from: number
  to: number
  timeZone: string
  dayStartHour: number
}): Promise<ScoreHistoryCalendarResponse> {
  const q = `from=${encodeURIComponent(String(params.from))}&to=${encodeURIComponent(
    String(params.to),
  )}&timeZone=${encodeURIComponent(params.timeZone)}&dayStartHour=${encodeURIComponent(
    String(params.dayStartHour),
  )}`
  return request<ScoreHistoryCalendarResponse>(`/me/score-history/calendar?${q}`)
}

export async function fetchScoreHistoryFeed(params: {
  start: number
  end: number
}): Promise<ScoreHistoryFeedResponse> {
  const q = `start=${encodeURIComponent(String(params.start))}&end=${encodeURIComponent(
    String(params.end),
  )}`
  return request<ScoreHistoryFeedResponse>(`/me/score-history?${q}`)
}

export async function fetchScoreChangeHistory(params: {
  musicId: string
  chartIndex: number
  type: string
  limit?: number
  cursor?: string
}): Promise<ScoreChangeHistoryResponse> {
  let q = `musicId=${encodeURIComponent(params.musicId)}&chartIndex=${encodeURIComponent(
    String(params.chartIndex),
  )}&type=${encodeURIComponent(params.type)}&limit=${encodeURIComponent(String(params.limit ?? 20))}`
  if (params.cursor) {
    q += `&cursor=${encodeURIComponent(params.cursor)}`
  }
  return request<ScoreChangeHistoryResponse>(`/me/score-changes?${q}`)
}

export async function submitRecognizedScores(
  scores: ManualScoreUpdateItem[],
): Promise<{ updatedCount?: number; message?: string }> {
  return request<{ updatedCount?: number; message?: string }>('/me/sync/scores', {
    method: 'POST',
    data: { scores } as unknown as Record<string, unknown>,
  })
}

export async function downloadScoreExportImage(relativePath: string): Promise<string> {
  const token = getAccessToken()
  return new Promise((resolve, reject) => {
    wx.downloadFile({
      url: buildUrl(relativePath),
      header: token ? { Authorization: `Bearer ${token}` } : {},
      timeout: 35000,
      success(res) {
        if (res.statusCode === 200 && res.tempFilePath) {
          resolve(res.tempFilePath)
          return
        }
        reject(new ApiError(res.statusCode, `导出图片失败 (${res.statusCode})`))
      },
      fail(err) {
        reject(new ApiError(0, err.errMsg || '下载导出图片失败'))
      },
    })
  })
}

export async function downloadBest50Image(): Promise<string> {
  return downloadScoreExportImage('/me/score-exports/best50')
}

export interface CustomViewExportPayload {
  viewTitle: string
  filterSummary?: string
  items: Array<{ musicId: string; chartIndex: number }>
  totalMatched?: number
  format?: 'jpeg' | 'png'
}

export async function downloadCustomViewExportImage(
  payload: CustomViewExportPayload,
): Promise<string> {
  const res = await request<{ url?: string; filename?: string }>(
    '/me/score-exports/custom-view?delivery=url',
    {
      method: 'POST',
      data: {
        ...payload,
        delivery: 'url',
      } as unknown as Record<string, unknown>,
      timeout: 35000,
    },
  )
  if (!res || typeof res.url !== 'string' || !res.url.trim()) {
    throw new ApiError(500, '导出接口未返回图片地址')
  }
  return new Promise((resolve, reject) => {
    wx.downloadFile({
      url: res.url as string,
      timeout: 35000,
      success(dl) {
        if (dl.statusCode === 200 && dl.tempFilePath) {
          resolve(dl.tempFilePath)
          return
        }
        reject(new ApiError(dl.statusCode, `下载导出图片失败 (${dl.statusCode})`))
      },
      fail(err) {
        reject(new ApiError(0, err.errMsg || '下载导出图片失败'))
      },
    })
  })
}

/* ==================== Music Catalog ==================== */

const CATALOG_CACHE_TTL_MS = 6 * 60 * 60 * 1000
let memoryMusicMap: Record<string, MusicRow> | null = null
let memoryAliasMap: Record<string, string[]> | null = null

function computeNotesTotal(notes: unknown): number | null {
  if (Array.isArray(notes)) {
    let sum = 0
    let ok = false
    for (const v of notes) {
      const n = Number(v)
      if (Number.isFinite(n)) {
        sum += n
        ok = true
      }
    }
    return ok ? sum : null
  }
  if (notes && typeof notes === 'object') {
    const rec = notes as Record<string, unknown>
    if (rec.total !== undefined && Number.isFinite(Number(rec.total))) {
      return Number(rec.total)
    }
    if (rec.notes !== undefined) {
      return computeNotesTotal(rec.notes)
    }
    let sum = 0
    let ok = false
    for (const k of ['tap', 'hold', 'slide', 'touch', 'break']) {
      const n = Number(rec[k])
      if (Number.isFinite(n)) {
        sum += n
        ok = true
      }
    }
    return ok ? sum : null
  }
  return null
}

function extractCompactNotes(notes: unknown): number[] | null {
  if (Array.isArray(notes) && notes.length >= 4) {
    const nums = notes.slice(0, 5).map((v) => Number(v) || 0)
    return nums.some((n) => n > 0) ? nums : null
  }
  if (notes && typeof notes === 'object') {
    const rec = notes as Record<string, unknown>
    if (rec.notes !== undefined) return extractCompactNotes(rec.notes)
    const tap = Number(rec.tap) || 0
    const hold = Number(rec.hold) || 0
    const slide = Number(rec.slide) || 0
    const touch = Number(rec.touch) || 0
    const brk = Number(rec.break) || 0
    if (tap + hold + slide + touch + brk > 0) {
      return [tap, hold, slide, touch, brk]
    }
  }
  return null
}

export async function fetchMusicCatalogMap(force = false): Promise<Record<string, MusicRow>> {
  if (!force && memoryMusicMap) return memoryMusicMap
  const cachedAt = Number(wx.getStorageSync(STORAGE_KEYS.MUSIC_CATALOG_AT) || 0)
  if (!force && Date.now() - cachedAt < CATALOG_CACHE_TTL_MS) {
    const cached = wx.getStorageSync(STORAGE_KEYS.MUSIC_CATALOG)
    if (cached && typeof cached === 'object') {
      memoryMusicMap = cached as Record<string, MusicRow>
      return memoryMusicMap
    }
  }

  const rows = await request<MusicRow[]>('/catalog/music', {
    auth: false,
    baseOverride: `${DEFAULT_CDN_BASE_URL}/api/v1`,
    timeout: 30000,
  })

  const map: Record<string, MusicRow> = {}
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    map[String(row.id)] = {
      id: String(row.id),
      title: row.title,
      type: row.type,
      artist: row.artist,
      category: row.category,
      bpm: row.bpm,
      version: row.version,
      isNew: row.isNew,
      charts: row.charts?.map((c) => {
        const compactNotes = extractCompactNotes(c.notes)
        const total = compactNotes
          ? compactNotes.reduce((a, b) => a + b, 0)
          : computeNotesTotal(c.notes)
        return {
          level: c.level,
          detailLevel: c.detailLevel,
          dxMax: total !== null ? total * 3 : null,
          notes: compactNotes,
          charter: c.charter || null,
        }
      }),
    }
  }
  memoryMusicMap = map
  try {
    wx.setStorageSync(STORAGE_KEYS.MUSIC_CATALOG, map)
    wx.setStorageSync(STORAGE_KEYS.MUSIC_CATALOG_AT, Date.now())
  } catch {
    // Ignore storage quota exceeded on large catalog
  }
  return map
}

export async function fetchMusicAliasesMap(): Promise<Record<string, string[]>> {
  if (memoryAliasMap) return memoryAliasMap
  const cached = wx.getStorageSync(STORAGE_KEYS.MUSIC_ALIASES)
  if (cached && typeof cached === 'object') {
    memoryAliasMap = cached as Record<string, string[]>
    return memoryAliasMap
  }
  try {
    const res = await request<{ aliases?: MusicAliasEntry[] }>('/catalog/music/aliases', {
      auth: false,
      baseOverride: `${DEFAULT_CDN_BASE_URL}/api/v1`,
      timeout: 20000,
    })
    const map: Record<string, string[]> = {}
    for (const item of res.aliases || []) {
      map[String(item.musicId)] = item.aliases || []
    }
    memoryAliasMap = map
    try {
      wx.setStorageSync(STORAGE_KEYS.MUSIC_ALIASES, map)
    } catch {
      // ignore
    }
    return map
  } catch {
    return {}
  }
}

/* ==================== Score Views (AllScores AI / Saved Views) ==================== */

export interface SavedScoreViewItem {
  id: string
  name: string
  queryText?: string | null
  filter: Record<string, unknown>
}

export interface ParseScoreViewResult {
  filter: Record<string, unknown> & { unsupported?: boolean }
  source: string
  elapsedMs: number
}

export async function parseScoreViewNaturalLanguage(
  query: string,
): Promise<ParseScoreViewResult> {
  return request<ParseScoreViewResult>('/me/score-views/parse', {
    method: 'POST',
    data: { query },
    timeout: 15000,
  })
}

export async function listSavedScoreViews(): Promise<SavedScoreViewItem[]> {
  const res = await request<{ views?: SavedScoreViewItem[] }>('/me/score-views', {
    method: 'GET',
  })
  return res.views || []
}

export async function createSavedScoreView(body: {
  name: string
  queryText?: string | null
  filter: Record<string, unknown>
}): Promise<SavedScoreViewItem> {
  return request<SavedScoreViewItem>('/me/score-views', {
    method: 'POST',
    data: body as unknown as Record<string, unknown>,
  })
}

export async function deleteSavedScoreView(id: string): Promise<void> {
  await request<void>(`/me/score-views/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  })
}
