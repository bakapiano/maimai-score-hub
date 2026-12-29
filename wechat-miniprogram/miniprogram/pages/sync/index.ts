import {
  ApiError,
  bindCabinetByText,
  createCabinetScoreJobByImage,
  createCabinetScoreJobByText,
  createDxnetFriendshipJob,
  createDxnetScoreJob,
  fetchDxnetRecentStats,
  fetchScoreHistoryCalendar,
  getAccessToken,
  getActiveCabinetScoreJob,
  getActiveDxnetScoreJob,
  getCabinetScoreJob,
  getDxnetScoreJob,
  pollFriendLoginRequest,
  pollQrLoginAttempt,
  recognizeScoreOcrImage,
  saveAuthTokens,
  triggerProberExport,
  unbindCabinet,
  updateMyProfile,
  verifyDxnetScoreJob,
  verifyFriendLoginRequest,
} from '../../utils/api'
import { formatRelativeTime } from '../../utils/b50'
import { normalizeMaimaiImgUrl } from '../../utils/config'
import {
  formatDxnetErrorMessage,
  formatFriendRequestSentAt,
  formatUserFacingError,
} from '../../utils/errorMessages'
import { initialCalendarRange } from '../../utils/history'
import { pickIcons } from '../../utils/icons'
import {
  clearAllPendingLogins,
  clearPendingFriendLogin,
  clearPendingQrLogin,
  readPendingFriendLogin,
  readPendingQrLogin,
  updatePendingFriendLogin,
} from '../../utils/loginTaskCache'
import {
  autoBindCurrentMiniProgramAfterLogin,
  consumeLaunchBoundPromptSuccess,
  dismissLaunchBoundPrompt,
  getPendingLaunchBoundPrompt,
} from '../../utils/mpAuth'
import { chooseSingleImage } from '../../utils/platform'
import { recordPageLoad, trackPageView } from '../../utils/observability'
import { invalidateDataCache, loadAppData } from '../../utils/store'
import { applyNavigationBarTheme, resolveIsDark, resolveThemeClass, syncCustomTabBar } from '../../utils/theme'
import { CabinetScoreJob, DxnetScoreJob, ScoreHistoryDayOption } from '../../utils/types'

type SyncMethod = 'dxnet_bot' | 'cabinet_qr' | 'image_ocr'

const METHOD_OPTIONS: Array<{ value: SyncMethod; name: string }> = [
  { value: 'dxnet_bot', name: 'DX Net' },
  { value: 'cabinet_qr', name: '二维码' },
  { value: 'image_ocr', name: '成绩图识别' },
]

const CABINET_STAGE: Record<string, { label: string; pct: number }> = {
  queued: { label: '排队中', pct: 12 },
  qr_auth: { label: '验证二维码', pct: 26 },
  preview: { label: '检查登录状态', pct: 40 },
  login: { label: '登录机台服务', pct: 56 },
  get_music: { label: '读取完整成绩', pct: 76 },
  logout: { label: '安全退出', pct: 88 },
  cleanup: { label: '清理登录状态', pct: 90 },
  persist: { label: '保存成绩', pct: 95 },
}

const DXNET_STAGE_LABEL: Record<string, string> = {
  send_request: '发送好友申请',
  wait_acceptance: '等待好友确认',
  update_score: '更新成绩',
}

const DIFFICULTY_BADGES: Record<number, { label: string; bg: string }> = {
  0: { label: 'BASIC', bg: '#40c057' },
  1: { label: 'ADVANCED', bg: '#fab005' },
  2: { label: 'EXPERT', bg: '#fa5252' },
  3: { label: 'MASTER', bg: '#be4bdb' },
  4: { label: 'Re:MASTER', bg: '#7950f2' },
  5: { label: 'U·TA·GE', bg: '#e64980' },
}

const DXNET_STATS_MIN_TERMINAL_COUNT = 5
const DXNET_LOW_SUCCESS_RATE_THRESHOLD = 80
const FRIEND_REQUEST_WAIT_SECONDS = 5 * 60
const VERIFY_COOLDOWN_SECONDS = 5

const SYNC_METHOD_STORAGE_KEY = 'sync_update_method'
const DXNET_ALL_DIFFS_STORAGE_KEY = 'dxnet_update_all_difficulties_v2'

function readStoredSyncMethod(): SyncMethod {
  try {
    const val = String(wx.getStorageSync(SYNC_METHOD_STORAGE_KEY) || '')
    if (val === 'cabinet_qr' || val === 'image_ocr' || val === 'dxnet_bot') return val
  } catch {}
  return 'dxnet_bot'
}

function readStoredAllDiffs(): boolean {
  try {
    const val = wx.getStorageSync(DXNET_ALL_DIFFS_STORAGE_KEY)
    if (val === '0' || val === false) return false
    if (val === '1' || val === true) return true
  } catch {}
  return true
}

let friendWaitTimer: number | null = null
let verifyCooldownTimer: number | null = null
let syncPageActive = false
let pendingLoginPollTimer: number | null = null
let syncFirstLoadReported = false
let syncLastRenderedRevision = -1
let syncLastAuthRendered: boolean | null = null
let syncLastHeatmapFetchAt = 0
let syncLastStatsFetchAt = 0
let syncLastActiveJobCheckAt = 0

function getRatingGradient(rating: number): string {
  if (rating >= 15000) return 'linear-gradient(135deg, #228be6 0%, #be4bdb 50%, #f06595 100%)'
  if (rating >= 14500) return 'linear-gradient(135deg, #15aabf 0%, #228be6 100%)'
  if (rating >= 14000) return 'linear-gradient(135deg, #f59f00 0%, #e67700 100%)'
  if (rating >= 13000) return 'linear-gradient(135deg, #495057 0%, #868e96 100%)'
  if (rating >= 12000) return 'linear-gradient(135deg, #d9480f 0%, #a61e4d 100%)'
  if (rating >= 10000) return 'linear-gradient(135deg, #9c36b5 0%, #6741d9 100%)'
  return 'linear-gradient(135deg, #228be6 0%, #1971c2 100%)'
}

function getTitleColors(color?: string | null): { bg: string; fg: string } {
  const norm = (color || '').trim().toLowerCase()
  if (norm === 'gold') return { bg: 'rgba(255, 171, 9, 0.14)', fg: '#d97706' }
  if (norm === 'silver') return { bg: 'rgba(9, 184, 255, 0.14)', fg: '#0284c7' }
  if (norm === 'bronze' || norm === 'copper') return { bg: 'rgba(240, 100, 24, 0.14)', fg: '#ea580c' }
  if (norm === 'normal') return { bg: 'rgba(101, 106, 126, 0.13)', fg: '#656a7e' }
  return { bg: 'rgba(137, 49, 178, 0.13)', fg: '#8931b2' }
}

function mapExportTone(status?: string | null): string {
  if (status === 'success') return 'green'
  if (status === 'pending' || status === 'processing') return 'blue'
  if (status === 'skipped') return 'yellow'
  if (status === 'failed') return 'red'
  return 'gray'
}

let pollTimer: number | null = null

Page({
  data: {
    themeClass: '',
    isDark: false,
    icons: pickIcons([
      'alertTriangleOrange',
      'chartBar',
      'checkGreen',
      'clock',
      'cloudUpload',
      'cloudUploadDark',
      'infoCircleBlue',
      'key',
      'linkOffRed',
      'linkWhite',
      'photo',
      'qrcode',
      'qrcodeDark',
      'qrcodeHeading',
      'refreshBlue',
      'refreshGray',
      'refreshGreen',
      'send',
      'sendDark',
      'sendHeading',
      'uploadBlue',
      'xRed',
    ]),
    loading: true,
    isAuthenticated: false,
    attendanceDays: [] as ScoreHistoryDayOption[],
    ocrBusy: false,

    // ProfileCard
    playerName: '-',
    friendCode: '',
    avatarUrl: '',
    avatarLoaded: false,
    courseRankUrl: '',
    classRankUrl: '',
    profileTitle: '',
    titleBg: 'rgba(137, 49, 178, 0.13)',
    titleColor: '#8931b2',
    profileRating: 0,
    ratingGradient: getRatingGradient(0),
    awakeningCount: null as number | null,

    // Sync section
    methodOptions: METHOD_OPTIONS,
    syncMethod: readStoredSyncMethod(),
    qrText: '',
    updateAllDifficulties: readStoredAllDiffs(),

    cabinetJob: null as CabinetScoreJob | null,
    dxnetJob: null as DxnetScoreJob | null,
    cabinetSyncing: false,
    dxnetSyncing: false,
    selectedSyncing: false,
    syncError: '',
    dxnetStatusError: '',
    dxnetFriendLimitAlert: false,
    cabinetStatusError: '',

    // DX Net health warning
    showDxnetHealthWarning: false,
    dxnetSuccessRateText: '',
    dxnetTerminalCount: 0,

    // Friend request acceptance alert
    showFriendAcceptanceAlert: false,
    friendRequestSentAtText: '',
    friendWaitLeftSec: 0,
    friendWaitPercent: 0,
    verifyLoading: false,
    verifyCooldownSec: 0,

    // Status summary
    statusColor: 'gray',
    statusState: 'idle' as 'idle' | 'loading' | 'completed' | 'failed',
    statusSymbol: '↻',
    statusLabel: '未同步',
    statusBadge: '',
    statusText: '',
    syncActionLabel: '更新成绩',
    syncActionDisabled: true,

    showProgress: false,
    progressTitle: '',
    progressPercent: 0,
    hasDiffBadges: false,
    progressDiffBadges: [] as Array<{ diff: number; label: string; bg: string }>,

    // Bottom metrics
    lastSyncTimeText: '暂无记录',
    scoreCount: 0,
    scoreCountText: '-',
    dfExportTone: 'gray',
    lxnsExportTone: 'gray',

    // Cabinet binding
    hasCabinetUserId: false,
    autoUpdate: false,
    bindQrText: '',
    bindingBusy: '',

    // Prober update card
    hasDivingFish: false,
    hasLxns: false,
    editingDf: false,
    dfTokenInput: '',
    editingLxns: false,
    lxnsTokenInput: '',
    exportingTarget: '',

    // Launch-time bound account bottom sheet
    mpSheetVisible: false,
    mpBoundLabel: '',
    mpBoundFriendCode: '',
    mpLoginTicket: '',

    // In-place pending login takeover card (zero redirect when returning from DX NET)
    pendingLoginMode: '' as '' | 'friend' | 'qr',
    pendingJobId: '',
    pendingBotCode: '',
    pendingLoginStage: '',
    pendingLoginTitle: '',
    pendingLoginDesc: '',
    pendingVerifying: false,
  },

  onShow() {
    syncPageActive = true
    trackPageView('/sync')
    const tc = resolveThemeClass()
    const isDark = tc === 'theme-dark' || (tc === '' && resolveIsDark())
    if (this.data.themeClass !== tc || this.data.isDark !== (tc === 'theme-dark')) {
      this.setData({ themeClass: tc, isDark: tc === 'theme-dark' })
    }
    applyNavigationBarTheme()
    syncCustomTabBar(this, 0, isDark)
    const app = getApp<IAppOption>()
    const force = Boolean(app.globalData.needRefresh)
    if (force) app.globalData.needRefresh = false
    void this.loadState(force)
    if (!getAccessToken()) {
      this.syncPendingLoginOnShow()
    } else {
      this.stopPendingLoginPoll()
      if (this.data.pendingLoginMode) {
        this.setData({
          pendingLoginMode: '',
          pendingJobId: '',
          pendingBotCode: '',
          pendingLoginStage: '',
          pendingVerifying: false,
        })
      }
    }
  },

  stopPendingLoginPoll() {
    if (pendingLoginPollTimer !== null) {
      clearTimeout(pendingLoginPollTimer)
      pendingLoginPollTimer = null
    }
  },

  applyPendingFriendUi(jobId: string, stage: string, status: string, botCode: string) {
    let title = '正在发起好友码登录...'
    let desc =
      status === 'queued'
        ? '任务排队中，即将为你发送好友申请'
        : '正在处理好友申请（约 30-60 秒），完成后将自动登录'
    if (stage === 'wait_acceptance') {
      title = '请通过 Bot 的好友申请'
      desc = '请在微信「舞萌丨中二」→ 好友中同意 Bot 的申请，回来后点下方按钮加速确认。'
    } else if (stage === 'wait_user_request' || stage === 'accept_request') {
      title = '请向 Bot 发送好友申请'
      desc = '请在「舞萌丨中二」→ 添加好友，向下方 Bot 好友码发送申请。'
    }
    this.setData({
      pendingLoginMode: 'friend',
      pendingJobId: jobId,
      pendingBotCode: botCode,
      pendingLoginStage: stage,
      pendingLoginTitle: title,
      pendingLoginDesc: desc,
      mpSheetVisible: false,
    })
  },

  syncPendingLoginOnShow() {
    const pendingFriend = readPendingFriendLogin()
    if (pendingFriend) {
      this.applyPendingFriendUi(
        pendingFriend.jobId,
        pendingFriend.stage,
        pendingFriend.status,
        pendingFriend.botFriendCode,
      )
      this.pollPendingFriendOnHome(pendingFriend.jobId, pendingFriend.expiresAt, 0)
      return
    }

    const pendingQr = readPendingQrLogin()
    if (pendingQr) {
      this.setData({
        pendingLoginMode: 'qr',
        pendingJobId: pendingQr.attemptId,
        pendingBotCode: '',
        pendingLoginStage: '',
        pendingLoginTitle: '正在验证二维码登录...',
        pendingLoginDesc: '后台正在匹配好友档案，请稍候',
        mpSheetVisible: false,
      })
      this.pollPendingQrOnHome(pendingQr.attemptId, pendingQr.expiresAt, 0)
      return
    }

    this.stopPendingLoginPoll()
    if (this.data.pendingLoginMode) {
      this.setData({
        pendingLoginMode: '',
        pendingJobId: '',
        pendingBotCode: '',
        pendingLoginStage: '',
        pendingVerifying: false,
      })
    }
    void this.checkLaunchMpPrompt()
  },

  pollPendingFriendOnHome(jobId: string, expiresAt: number, initialDelayMs = 1500) {
    this.stopPendingLoginPoll()
    const tick = async () => {
      if (!syncPageActive || getAccessToken()) return
      if (Date.now() > expiresAt) {
        this.clearPendingLoginUi('登录请求已超过 5 分钟，请重新发起')
        return
      }
      try {
        const res = await pollFriendLoginRequest(jobId)
        if (!syncPageActive || getAccessToken()) return
        if (res.token) {
          this.stopPendingLoginPoll()
          clearAllPendingLogins()
          saveAuthTokens(res.token, res.refreshToken)
          consumeLaunchBoundPromptSuccess()
          void autoBindCurrentMiniProgramAfterLogin()
          invalidateDataCache()
          this.setData({
            pendingLoginMode: '',
            pendingJobId: '',
            pendingBotCode: '',
            pendingLoginStage: '',
            pendingVerifying: false,
          })
          wx.showToast({ title: '登录成功', icon: 'success' })
          await this.loadState(true)
          return
        }
        const stage = String(res.job?.stage || '')
        const status = String(res.job?.status || res.status || '')
        const botCode = String(res.job?.botUserFriendCode || this.data.pendingBotCode || '')
        if (status === 'failed' || status === 'canceled') {
          this.clearPendingLoginUi(res.job?.error || res.error || '登录请求失败或已取消')
          return
        }
        updatePendingFriendLogin(jobId, { botFriendCode: botCode, stage, status })
        this.applyPendingFriendUi(jobId, stage, status, botCode)
        pendingLoginPollTimer = setTimeout(() => void tick(), 1500) as unknown as number
      } catch (err) {
        if (!syncPageActive || getAccessToken()) return
        if (err instanceof ApiError && (err.status === 404 || err.status === 410)) {
          this.clearPendingLoginUi('登录任务不存在或已过期，请重新发起')
          return
        }
        pendingLoginPollTimer = setTimeout(() => void tick(), 2500) as unknown as number
      }
    }
    pendingLoginPollTimer = setTimeout(() => void tick(), initialDelayMs) as unknown as number
  },

  pollPendingQrOnHome(attemptId: string, expiresAt: number, initialDelayMs = 1500) {
    this.stopPendingLoginPoll()
    const tick = async () => {
      if (!syncPageActive || getAccessToken()) return
      if (Date.now() > expiresAt) {
        this.clearPendingLoginUi('二维码登录已超时，请重试', 'qr')
        return
      }
      try {
        const res = await pollQrLoginAttempt(attemptId)
        if (!syncPageActive || getAccessToken()) return
        if (res.status === 'matched' && res.token) {
          this.stopPendingLoginPoll()
          clearAllPendingLogins()
          saveAuthTokens(res.token, res.refreshToken)
          consumeLaunchBoundPromptSuccess()
          void autoBindCurrentMiniProgramAfterLogin()
          invalidateDataCache()
          this.setData({
            pendingLoginMode: '',
            pendingJobId: '',
            pendingBotCode: '',
            pendingLoginStage: '',
          })
          wx.showToast({ title: '登录成功', icon: 'success' })
          await this.loadState(true)
          return
        }
        if (res.status === 'failed') {
          this.clearPendingLoginUi(res.error || '二维码验证失败', 'qr')
          return
        }
        const labelMap: Record<string, string> = {
          pending: '等待机台服务响应...',
          adding_rival: '正在验证好友档案...',
          waiting_snapshot: '正在拉取初始资料...',
        }
        this.setData({ pendingLoginDesc: labelMap[res.status] || '后台处理中...' })
        pendingLoginPollTimer = setTimeout(() => void tick(), 1500) as unknown as number
      } catch (err) {
        if (!syncPageActive || getAccessToken()) return
        if (err instanceof ApiError && (err.status === 404 || err.status === 410)) {
          this.clearPendingLoginUi('二维码登录已过期，请重试', 'qr')
          return
        }
        pendingLoginPollTimer = setTimeout(() => void tick(), 2000) as unknown as number
      }
    }
    pendingLoginPollTimer = setTimeout(() => void tick(), initialDelayMs) as unknown as number
  },

  clearPendingLoginUi(toastMsg = '', mode: 'friend' | 'qr' | 'all' = 'all') {
    this.stopPendingLoginPoll()
    if (mode === 'friend') clearPendingFriendLogin()
    else if (mode === 'qr') clearPendingQrLogin()
    else clearAllPendingLogins()
    this.setData({
      pendingLoginMode: '',
      pendingJobId: '',
      pendingBotCode: '',
      pendingLoginStage: '',
      pendingLoginTitle: '',
      pendingLoginDesc: '',
      pendingVerifying: false,
    })
    if (toastMsg) {
      wx.showToast({ title: toastMsg, icon: 'none' })
    }
  },

  async handleVerifyPendingFriend() {
    if (!this.data.pendingJobId || this.data.pendingVerifying) return
    this.setData({ pendingVerifying: true })
    try {
      await verifyFriendLoginRequest(this.data.pendingJobId)
      wx.showToast({ title: '已通知后台立即验证', icon: 'none' })
    } catch (err) {
      wx.showToast({
        title: err instanceof Error ? err.message : '触发验证失败',
        icon: 'none',
      })
    } finally {
      this.setData({ pendingVerifying: false })
    }
  },

  handleCopyPendingBotCode() {
    if (!this.data.pendingBotCode) return
    wx.setClipboardData({
      data: this.data.pendingBotCode,
      success: () => wx.showToast({ title: '已复制 Bot 好友码', icon: 'success' }),
    })
  },

  handleCancelPendingLogin() {
    this.clearPendingLoginUi('')
  },

  async checkLaunchMpPrompt() {
    const prompt = await getPendingLaunchBoundPrompt()
    if (!prompt || !syncPageActive || getAccessToken()) return
    this.setData({
      mpSheetVisible: true,
      mpBoundLabel: prompt.label,
      mpBoundFriendCode: prompt.friendCode,
      mpLoginTicket: prompt.loginTicket,
    })
  },

  onCloseMpSheet() {
    dismissLaunchBoundPrompt()
    this.setData({ mpSheetVisible: false })
  },

  onOtherMpSheet() {
    dismissLaunchBoundPrompt()
    this.setData({ mpSheetVisible: false })
    wx.navigateTo({ url: '/pages/login/index' })
  },

  onMpSheetSuccess() {
    this.setData({ mpSheetVisible: false })
    void this.loadState(true)
  },

  navigateToLogin() {
    wx.navigateTo({ url: '/pages/login/index' })
  },

  requireAuth(): boolean {
    if (this.data.isAuthenticated) return true
    this.navigateToLogin()
    return false
  },

  onTapProfileCard() {
    if (!this.data.isAuthenticated) {
      this.navigateToLogin()
    }
  },

  onHide() {
    syncPageActive = false
    this.stopPolling()
    this.stopFriendWaitTimer()
    this.stopPendingLoginPoll()
  },

  onUnload() {
    syncPageActive = false
    this.stopPolling()
    this.stopFriendWaitTimer()
    this.stopPendingLoginPoll()
  },

  async onPullDownRefresh() {
    invalidateDataCache()
    await this.loadState(true)
    wx.stopPullDownRefresh()
  },

  onAvatarLoad() {
    if (!this.data.avatarLoaded) {
      this.setData({ avatarLoaded: true })
    }
  },

  onAvatarError() {
    if (this.data.avatarLoaded) {
      this.setData({ avatarLoaded: false })
    }
  },

  async loadState(force: boolean) {
    const t0 = Date.now()
    try {
      const snap = await loadAppData(force)
      if (!syncFirstLoadReported) {
        syncFirstLoadReported = true
        recordPageLoad('/sync', Date.now() - t0)
      }
      const now = Date.now()
      if (force) {
        syncLastHeatmapFetchAt = 0
        syncLastStatsFetchAt = 0
        syncLastActiveJobCheckAt = 0
      }

      if (
        !force &&
        !this.data.loading &&
        syncLastRenderedRevision === snap.revision &&
        syncLastAuthRendered === snap.isAuthenticated
      ) {
        if (snap.isAuthenticated) {
          if (now - syncLastActiveJobCheckAt >= 15_000) {
            syncLastActiveJobCheckAt = now
            void this.restoreActiveJobs()
          }
          if (now - syncLastHeatmapFetchAt >= 60_000) {
            syncLastHeatmapFetchAt = now
            void this.loadAttendanceHeatmap()
          }
          if (this.data.syncMethod === 'dxnet_bot' && now - syncLastStatsFetchAt >= 15_000) {
            syncLastStatsFetchAt = now
            void this.loadDxnetStats()
          }
        }
        return
      }

      syncLastRenderedRevision = snap.revision
      syncLastAuthRendered = snap.isAuthenticated

      if (!snap.isAuthenticated) {
        this.setData({
          loading: false,
          isAuthenticated: false,
          playerName: '未登录',
          friendCode: '',
          avatarUrl: '',
          avatarLoaded: false,
          courseRankUrl: '',
          classRankUrl: '',
          profileTitle: '',
          profileRating: 0,
          ratingGradient: getRatingGradient(0),
          awakeningCount: null,
          attendanceDays: [],
          hasCabinetUserId: false,
          autoUpdate: false,
          hasDivingFish: false,
          hasLxns: false,
          lastSyncTimeText: '暂无记录',
          scoreCount: 0,
          scoreCountText: '-',
          dfExportTone: 'gray',
          lxnsExportTone: 'gray',
          cabinetJob: null,
          dxnetJob: null,
          cabinetSyncing: false,
          dxnetSyncing: false,
          syncError: '',
          dxnetStatusError: '',
          cabinetStatusError: '',
          dxnetFriendLimitAlert: false,
          showFriendAcceptanceAlert: false,
        })
        this.recomputeStatusView()
        return
      }

      const p = snap.profile
      const rawProfile = p?.profile
      const playerName =
        (rawProfile?.username as string) ||
        (rawProfile?.playerName as string) ||
        p?.username ||
        p?.friendCode ||
        '玩家'
      const rating =
        snap.b50.totalSum > 0
          ? snap.b50.totalSum
          : Number(rawProfile?.rating || 0)
      const titleColors = getTitleColors(rawProfile?.titleColor as string | null)
      const scoreCount = snap.enrichedScores.length

      const autoExp = snap.sync?.autoExportResult
      const providers = snap.sync?.proberExportState?.providers
      const dfTone = mapExportTone(
        autoExp?.divingFish?.status || (providers?.divingFish?.enabled ? 'success' : null),
      )
      const lxTone = mapExportTone(
        autoExp?.lxns?.status || (providers?.lxns?.enabled ? 'success' : null),
      )

      const nextAvatarUrl = normalizeMaimaiImgUrl(rawProfile?.avatarUrl as string | null)
      const keepAvatarLoaded = Boolean(nextAvatarUrl && nextAvatarUrl === this.data.avatarUrl && this.data.avatarLoaded)

      this.setData({
        loading: false,
        isAuthenticated: true,
        playerName,
        friendCode: p?.friendCode || '',
        avatarUrl: nextAvatarUrl,
        avatarLoaded: keepAvatarLoaded,
        courseRankUrl: normalizeMaimaiImgUrl(rawProfile?.courseRankUrl as string | null),
        classRankUrl: normalizeMaimaiImgUrl(rawProfile?.classRankUrl as string | null),
        profileTitle: (rawProfile?.title as string) || '',
        titleBg: titleColors.bg,
        titleColor: titleColors.fg,
        profileRating: rating,
        ratingGradient: getRatingGradient(rating),
        awakeningCount:
          typeof rawProfile?.awakeningCount === 'number' ? rawProfile.awakeningCount : null,

        hasCabinetUserId: Boolean(p?.hasCabinetUserId),
        autoUpdate: Boolean(p?.autoUpdate),
        hasDivingFish: Boolean(p?.hasDivingFishImportToken),
        hasLxns: Boolean(p?.hasLxnsImportToken),

        lastSyncTimeText: formatRelativeTime(
          snap.sync?.lastMergedAt || snap.sync?.scoreUpdatedAt || snap.sync?.updatedAt,
        ),
        scoreCount,
        scoreCountText: scoreCount > 0 ? String(scoreCount) : '-',
        dfExportTone: dfTone,
        lxnsExportTone: lxTone,
      })

      syncLastActiveJobCheckAt = now
      syncLastHeatmapFetchAt = now
      void this.restoreActiveJobs()
      void this.loadAttendanceHeatmap()
      if (this.data.syncMethod === 'dxnet_bot') {
        syncLastStatsFetchAt = now
        void this.loadDxnetStats()
      }
      this.recomputeStatusView()
    } catch {
      if (!this.data.isAuthenticated) {
        this.setData({ loading: false })
      }
    }
  },

  async loadDxnetStats() {
    try {
      const res = await fetchDxnetRecentStats()
      const stats = res?.dxnetJobs
      if (!stats) return
      const terminalCount = (stats.completedCount || 0) + (stats.failedCount || 0)
      const rate = Number(stats.successRate || 0)
      this.setData({
        dxnetTerminalCount: terminalCount,
        dxnetSuccessRateText: rate.toFixed(1),
        showDxnetHealthWarning:
          terminalCount >= DXNET_STATS_MIN_TERMINAL_COUNT &&
          rate < DXNET_LOW_SUCCESS_RATE_THRESHOLD,
      })
    } catch {
      // Ignore stats error
    }
  },

  async loadAttendanceHeatmap() {
    try {
      const range = initialCalendarRange(6)
      const res = await fetchScoreHistoryCalendar({
        from: range.from,
        to: range.to,
        timeZone: 'Asia/Shanghai',
        dayStartHour: 6,
      })
      this.setData({ attendanceDays: res.days || [] })
    } catch {
      // Ignore heatmap fetch error on sync page
    }
  },

  onOpenHistoryTab() {
    getApp<IAppOption>().globalData.pendingScoreTab = 'history'
    wx.switchTab({ url: '/pages/scores/index' })
  },

  async restoreActiveJobs() {
    try {
      const [cab, dx] = await Promise.all([
        getActiveCabinetScoreJob().catch(() => ({ job: null })),
        getActiveDxnetScoreJob().catch(() => ({ job: null })),
      ])
      if (cab.job) {
        this.setData({
          cabinetJob: cab.job,
          cabinetSyncing: cab.job.status === 'queued' || cab.job.status === 'processing',
        })
        if (cab.job.status === 'queued' || cab.job.status === 'processing') {
          this.startCabinetPolling(cab.job.id)
        }
      }
      if (dx.job) {
        this.setData({
          dxnetJob: dx.job,
          dxnetSyncing: dx.job.status === 'queued' || dx.job.status === 'processing',
        })
        if (dx.job.status === 'queued' || dx.job.status === 'processing') {
          this.startDxnetPolling(dx.job.id)
        }
      }
      this.recomputeStatusView()
    } catch {
      // ignore
    }
  },

  stopFriendWaitTimer() {
    if (friendWaitTimer !== null) {
      clearInterval(friendWaitTimer)
      friendWaitTimer = null
    }
    if (verifyCooldownTimer !== null) {
      clearTimeout(verifyCooldownTimer)
      verifyCooldownTimer = null
    }
  },

  syncFriendWaitCountdown(sentAt: string | null | undefined) {
    if (friendWaitTimer !== null) {
      clearInterval(friendWaitTimer)
      friendWaitTimer = null
    }
    if (!sentAt) {
      this.setData({ friendWaitLeftSec: 0, friendWaitPercent: 0, friendRequestSentAtText: '' })
      return
    }
    const update = () => {
      const ts = new Date(sentAt).getTime()
      const left = Number.isFinite(ts)
        ? Math.max(0, Math.ceil((ts + FRIEND_REQUEST_WAIT_SECONDS * 1000 - Date.now()) / 1000))
        : 0
      const pct = Math.min(100, Math.max(0, (left / FRIEND_REQUEST_WAIT_SECONDS) * 100))
      this.setData({
        friendRequestSentAtText: formatFriendRequestSentAt(sentAt),
        friendWaitLeftSec: left,
        friendWaitPercent: pct,
      })
    }
    update()
    friendWaitTimer = setInterval(update, 1000) as unknown as number
  },

  recomputeStatusView() {
    const {
      syncMethod,
      cabinetJob,
      dxnetJob,
      cabinetSyncing,
      dxnetSyncing,
      lastSyncTimeText,
      qrText,
      hasCabinetUserId,
      scoreCount,
    } = this.data

    if (syncMethod === 'cabinet_qr') {
      let color = 'gray'
      let statusState: 'idle' | 'loading' | 'completed' | 'failed' = 'idle'
      let symbol = '↻'
      let label = '等待二维码'
      let text = ''
      let badge = ''
      let showProgress = false
      let progressPercent = 0
      let progressTitle = ''
      let cabinetStatusError = ''

      if (cabinetJob) {
        const st = CABINET_STAGE[cabinetJob.stage] || { label: cabinetJob.stage, pct: 50 }
        badge = st.label
        if (cabinetJob.cleanupStatus === 'pending' && cabinetJob.status === 'processing') {
          color = 'orange'
          statusState = 'loading'
          label = '清理中'
          text = '正在退出机台会话'
          showProgress = true
          progressTitle = st.label
          progressPercent = st.pct
        } else if (cabinetJob.cleanupStatus === 'unconfirmed') {
          color = 'red'
          statusState = 'failed'
          label = '等待会话释放'
          text = '暂未确认会话退出，请稍后重试'
        } else if (cabinetJob.status === 'completed') {
          color = 'green'
          statusState = 'completed'
          symbol = '✓'
          label = '已完成'
          text = ''
          showProgress = false
        } else if (cabinetJob.status === 'failed') {
          color = 'red'
          statusState = 'failed'
          symbol = '✕'
          label = '同步失败'
          if (cabinetJob.error) {
            const msg = formatUserFacingError(cabinetJob.error.message, {
              fallback: '二维码同步失败，请稍后重试',
            })
            const retryNote = cabinetJob.error.retryAfter
              ? `（${new Date(cabinetJob.error.retryAfter).toLocaleString('zh-CN')} 后可重试）`
              : ''
            cabinetStatusError = `${msg}${retryNote}`
          }
        } else if (cabinetJob.status === 'queued') {
          color = 'gray'
          statusState = 'loading'
          symbol = '…'
          label = '排队中'
          showProgress = true
          progressTitle = st.label
          progressPercent = st.pct
        } else {
          color = 'blue'
          statusState = 'loading'
          symbol = '↻'
          label = '同步中'
          text = '正在读取完整机台成绩'
          showProgress = true
          progressTitle = st.label
          progressPercent = st.pct
        }
      }

      this.setData({
        selectedSyncing: cabinetSyncing,
        statusColor: color,
        statusState,
        statusSymbol: symbol,
        statusLabel: label,
        statusBadge: badge,
        statusText: text,
        syncActionLabel: cabinetSyncing ? '更新中' : '更新成绩',
        syncActionDisabled:
          this.data.isAuthenticated && (cabinetSyncing || !hasCabinetUserId || !qrText.trim()),
        showProgress,
        progressTitle,
        progressPercent,
        hasDiffBadges: false,
        progressDiffBadges: [],
        dxnetStatusError: '',
        dxnetFriendLimitAlert: false,
        cabinetStatusError,
        showFriendAcceptanceAlert: false,
      })
      return
    }

    if (syncMethod === 'dxnet_bot') {
      const hasScores = scoreCount > 0
      let color = hasScores ? 'green' : 'gray'
      let statusState: 'idle' | 'loading' | 'completed' | 'failed' = 'idle'
      let symbol = '↻'
      let label = hasScores ? `上次更新 ${lastSyncTimeText}` : '未同步'
      let text = ''
      let badge = ''
      let showProgress = false
      let progressPercent = 0
      let progressTitle = ''
      let progressDiffBadges: Array<{ diff: number; label: string; bg: string }> = []
      let dxnetStatusError = ''
      let dxnetFriendLimitAlert = false
      let showFriendAcceptanceAlert = false

      if (dxnetJob) {
        const stageLabel =
          (dxnetJob.stage && DXNET_STAGE_LABEL[dxnetJob.stage]) ||
          (dxnetJob.status === 'queued'
            ? '排队中'
            : dxnetJob.status === 'completed'
              ? '已完成'
              : dxnetJob.status === 'failed'
                ? '失败'
                : dxnetJob.status === 'canceled'
                  ? '已取消'
                  : '同步中')
        badge = stageLabel

        if (dxnetJob.status === 'completed') {
          color = 'green'
          statusState = 'completed'
          symbol = '✓'
          label = '已完成'
        } else if (dxnetJob.status === 'failed' || dxnetJob.status === 'canceled') {
          color = 'red'
          statusState = 'failed'
          symbol = '✕'
          label = '同步失败'
          if (dxnetJob.errorCode === 'cabinet_friend_limit_reached') {
            dxnetFriendLimitAlert = true
          } else if (dxnetJob.error) {
            dxnetStatusError = formatDxnetErrorMessage(dxnetJob.errorCode, dxnetJob.error)
          }
        } else if (dxnetJob.status === 'queued') {
          color = 'gray'
          statusState = 'loading'
          symbol = '…'
          label = '排队中'
        } else {
          color = 'blue'
          statusState = 'loading'
          symbol = '↻'
          label = '同步中'
          text = '正在从 maimai DX NET 更新成绩'
          if (dxnetJob.stage === 'wait_acceptance' && dxnetSyncing) {
            showFriendAcceptanceAlert = true
            this.syncFriendWaitCountdown(dxnetJob.friendRequestSentAt)
          }
          if (
            dxnetJob.stage === 'update_score' &&
            dxnetJob.scoreProgress &&
            dxnetJob.scoreProgress.totalDiffs > 0
          ) {
            showProgress = true
            progressTitle = '正在更新成绩'
            const done = dxnetJob.scoreProgress.completedDiffs || []
            progressPercent = Math.round((done.length / dxnetJob.scoreProgress.totalDiffs) * 100)
            progressDiffBadges = done.map((diff) => ({
              diff,
              label: DIFFICULTY_BADGES[diff]?.label || `Diff ${diff}`,
              bg: DIFFICULTY_BADGES[diff]?.bg || '#868e96',
            }))
          }
        }
      }

      if (!showFriendAcceptanceAlert && friendWaitTimer !== null) {
        clearInterval(friendWaitTimer)
        friendWaitTimer = null
      }

      this.setData({
        selectedSyncing: dxnetSyncing,
        statusColor: color,
        statusState,
        statusSymbol: symbol,
        statusLabel: label,
        statusBadge: badge,
        statusText: text,
        syncActionLabel: dxnetSyncing ? (hasScores ? '更新中' : '同步中') : hasScores ? '更新成绩' : '开始同步',
        syncActionDisabled: dxnetSyncing,
        showProgress,
        progressTitle,
        progressPercent,
        hasDiffBadges: progressDiffBadges.length > 0,
        progressDiffBadges,
        dxnetStatusError,
        dxnetFriendLimitAlert,
        cabinetStatusError: '',
        showFriendAcceptanceAlert,
      })
    }
  },

  onSelectMethod(e: WechatMiniprogram.BaseEvent) {
    const value = e.currentTarget.dataset.value as SyncMethod
    if (!value) return
    try {
      wx.setStorageSync(SYNC_METHOD_STORAGE_KEY, value)
    } catch {}
    this.setData({
      syncMethod: value,
      syncError: '',
      qrText: value === 'cabinet_qr' ? this.data.qrText : '',
    })
    if (value === 'dxnet_bot' && this.data.isAuthenticated) {
      void this.loadDxnetStats()
    }
    this.recomputeStatusView()
  },

  onSwitchToCabinetQr() {
    try {
      wx.setStorageSync(SYNC_METHOD_STORAGE_KEY, 'cabinet_qr')
    } catch {}
    this.setData({ syncMethod: 'cabinet_qr', syncError: '' })
    this.recomputeStatusView()
  },

  onQrTextInput(e: WechatMiniprogram.Input) {
    this.setData({ qrText: e.detail.value })
    this.recomputeStatusView()
  },

  onToggleAllDiffs(e: WechatMiniprogram.SwitchChange) {
    const checked = Boolean(e.detail.value)
    try {
      wx.setStorageSync(DXNET_ALL_DIFFS_STORAGE_KEY, checked ? '1' : '0')
    } catch {}
    this.setData({ updateAllDifficulties: checked })
  },

  async handleManualFriendFallback() {
    if (!this.requireAuth()) return
    this.setData({ dxnetSyncing: true, syncError: '', dxnetFriendLimitAlert: false })
    this.recomputeStatusView()
    try {
      const res = await createDxnetFriendshipJob()
      const jobId = res.jobId || res.job.id
      this.setData({ dxnetJob: res.job, dxnetSyncing: true })
      this.recomputeStatusView()
      this.startDxnetPolling(jobId)
    } catch (err) {
      this.setData({
        dxnetSyncing: false,
        syncError: `创建手动加好友任务失败: ${err instanceof Error ? err.message : '未知错误'}`,
      })
      this.recomputeStatusView()
    }
  },

  async handleVerifyDxnetFriend() {
    if (!this.requireAuth()) return
    const jobId = this.data.dxnetJob?.id
    if (!jobId || this.data.verifyLoading || this.data.verifyCooldownSec > 0) return
    this.setData({ verifyLoading: true, verifyCooldownSec: VERIFY_COOLDOWN_SECONDS })
    const tickCd = () => {
      const next = Math.max(0, this.data.verifyCooldownSec - 1)
      this.setData({ verifyCooldownSec: next })
      if (next > 0) {
        verifyCooldownTimer = setTimeout(tickCd, 1000) as unknown as number
      }
    }
    verifyCooldownTimer = setTimeout(tickCd, 1000) as unknown as number
    try {
      const res = await verifyDxnetScoreJob(jobId)
      this.setData({ dxnetJob: res.job, dxnetSyncing: true })
      this.recomputeStatusView()
      wx.showToast({ title: '后台正在确认好友状态', icon: 'success' })
    } catch (err) {
      wx.showToast({
        title: err instanceof Error ? err.message : '触发检查失败',
        icon: 'none',
      })
    } finally {
      this.setData({ verifyLoading: false })
    }
  },

  stopPolling() {
    if (pollTimer !== null) {
      clearTimeout(pollTimer)
      pollTimer = null
    }
  },

  startCabinetPolling(jobId: string) {
    this.stopPolling()
    const tick = async () => {
      try {
        const job = await getCabinetScoreJob(jobId)
        const running = job.status === 'queued' || job.status === 'processing'
        this.setData({ cabinetJob: job, cabinetSyncing: running })
        this.recomputeStatusView()
        if (!running) {
          if (job.status === 'completed') {
            invalidateDataCache()
            getApp<IAppOption>().globalData.needRefresh = true
            wx.showToast({ title: '同步完成', icon: 'success' })
            void this.loadState(true)
          }
          return
        }
        pollTimer = setTimeout(() => void tick(), 1500) as unknown as number
      } catch {
        pollTimer = setTimeout(() => void tick(), 2500) as unknown as number
      }
    }
    pollTimer = setTimeout(() => void tick(), 1200) as unknown as number
  },

  startDxnetPolling(jobId: string) {
    this.stopPolling()
    const tick = async () => {
      try {
        const job = await getDxnetScoreJob(jobId)
        const running = job.status === 'queued' || job.status === 'processing'
        this.setData({ dxnetJob: job, dxnetSyncing: running })
        this.recomputeStatusView()
        if (!running) {
          if (job.status === 'completed') {
            invalidateDataCache()
            getApp<IAppOption>().globalData.needRefresh = true
            wx.showToast({ title: 'DX Net 同步完成', icon: 'success' })
            void this.loadState(true)
          }
          return
        }
        pollTimer = setTimeout(() => void tick(), 2000) as unknown as number
      } catch {
        pollTimer = setTimeout(() => void tick(), 3000) as unknown as number
      }
    }
    pollTimer = setTimeout(() => void tick(), 1500) as unknown as number
  },

  handleScanQr() {
    if (!this.requireAuth()) return
    wx.scanCode({
      scanType: ['qrCode'],
      success: (res) => {
        if (res.result) {
          this.setData({ qrText: res.result })
          this.recomputeStatusView()
          void this.submitCabinetText(res.result)
        }
      },
    })
  },

  async handleChooseQrImage() {
    if (!this.requireAuth()) return
    const path = await chooseSingleImage(['album', 'camera'])
    if (!path) return
    this.setData({ cabinetSyncing: true, syncError: '' })
    this.recomputeStatusView()
    try {
      const created = await createCabinetScoreJobByImage(path)
      this.setData({ cabinetJob: created.job, cabinetSyncing: true })
      this.recomputeStatusView()
      this.startCabinetPolling(created.jobId)
    } catch (err) {
      this.setData({
        cabinetSyncing: false,
        syncError: err instanceof Error ? err.message : '上传二维码图片失败',
      })
      this.recomputeStatusView()
    }
  },

  async submitCabinetText(qrCode: string) {
    this.setData({ cabinetSyncing: true, syncError: '' })
    this.recomputeStatusView()
    try {
      const created = await createCabinetScoreJobByText(qrCode)
      this.setData({ qrText: '', cabinetJob: created.job, cabinetSyncing: true })
      this.recomputeStatusView()
      this.startCabinetPolling(created.jobId)
    } catch (err) {
      this.setData({
        cabinetSyncing: false,
        syncError: err instanceof Error ? err.message : '提交二维码任务失败',
      })
      this.recomputeStatusView()
    }
  },

  async handleStartSync() {
    if (!this.requireAuth()) return
    if (this.data.syncMethod === 'cabinet_qr') {
      if (!this.data.qrText.trim()) return
      await this.submitCabinetText(this.data.qrText.trim())
      return
    }

    if (this.data.syncMethod === 'dxnet_bot') {
      this.setData({ dxnetSyncing: true, syncError: '' })
      this.recomputeStatusView()
      try {
        const diffs = this.data.updateAllDifficulties ? [0, 1, 2, 3, 4] : [3, 4]
        const created = await createDxnetScoreJob(diffs)
        const jobId = created.jobId || created.job.id
        this.setData({ dxnetJob: created.job, dxnetSyncing: true })
        this.recomputeStatusView()
        this.startDxnetPolling(jobId)
      } catch (err) {
        this.setData({
          dxnetSyncing: false,
          syncError: err instanceof Error ? err.message : '创建 DX Net 任务失败',
        })
        this.recomputeStatusView()
      }
    }
  },

  async handlePickOcrImage() {
    if (!this.requireAuth()) return
    const path = await chooseSingleImage(['album', 'camera'])
    if (!path) return
    this.setData({ ocrBusy: true, syncError: '' })
    try {
      const result = (await recognizeScoreOcrImage(path)) as { items?: unknown[] }
      const count = Array.isArray(result?.items) ? result.items.length : 0
      wx.showModal({
        title: '成绩图识别完成',
        content: count > 0 ? `已成功识别 ${count} 条成绩记录，请前往主站或下拉刷新查看最新同步。` : '图片已处理完成，未检测到可导入的新成绩。',
        showCancel: false,
      })
    } catch (err) {
      this.setData({
        syncError: err instanceof Error ? err.message : '成绩图识别失败',
      })
    } finally {
      this.setData({ ocrBusy: false })
    }
  },

  // Cabinet binding card
  onBindQrInput(e: WechatMiniprogram.Input) {
    this.setData({ bindQrText: e.detail.value })
  },

  handleScanBindQr() {
    wx.scanCode({
      scanType: ['qrCode'],
      success: (res) => {
        if (res.result) this.setData({ bindQrText: res.result })
      },
    })
  },

  async handleSubmitBindQr() {
    if (!this.requireAuth()) return
    const text = this.data.bindQrText.trim()
    if (!text) return
    this.setData({ bindingBusy: 'bind' })
    try {
      const res = await bindCabinetByText(text)
      if (res.ok) {
        invalidateDataCache()
        this.setData({ hasCabinetUserId: true, bindQrText: '' })
        wx.showToast({ title: '绑定成功', icon: 'success' })
        this.recomputeStatusView()
      } else if (res.pending) {
        wx.showModal({
          title: '正在确认身份',
          content: '后台正在比对二维码身份，请稍后下拉刷新查看绑定状态。',
          showCancel: false,
        })
      }
    } catch (err) {
      wx.showModal({
        title: '绑定失败',
        content: err instanceof Error ? err.message : '绑定失败',
        showCancel: false,
      })
    } finally {
      this.setData({ bindingBusy: '' })
    }
  },

  handleUnbindCabinet() {
    if (!this.requireAuth()) return
    wx.showModal({
      title: '解绑二维码',
      content: '确定要解绑当前账号的二维码吗？解绑后自动更新会一并关闭。',
      success: async (res) => {
        if (!res.confirm) return
        this.setData({ bindingBusy: 'unbind' })
        try {
          await unbindCabinet()
          invalidateDataCache()
          this.setData({ hasCabinetUserId: false, autoUpdate: false })
          this.recomputeStatusView()
          wx.showToast({ title: '已解绑', icon: 'success' })
        } catch (err) {
          wx.showModal({
            title: '解绑失败',
            content: err instanceof Error ? err.message : '解绑失败',
            showCancel: false,
          })
        } finally {
          this.setData({ bindingBusy: '' })
        }
      },
    })
  },

  async handleToggleAutoUpdate(e: WechatMiniprogram.SwitchChange) {
    if (!this.requireAuth()) return
    const next = Boolean(e.detail.value)
    this.setData({ bindingBusy: 'toggle' })
    try {
      const updated = await updateMyProfile({ autoUpdate: next })
      invalidateDataCache()
      this.setData({ autoUpdate: Boolean(updated.autoUpdate) })
      wx.showToast({ title: next ? '自动更新已开启' : '自动更新已关闭', icon: 'success' })
    } catch (err) {
      this.setData({ autoUpdate: !next })
      wx.showModal({
        title: '切换失败',
        content: err instanceof Error ? err.message : '更新失败',
        showCancel: false,
      })
    } finally {
      this.setData({ bindingBusy: '' })
    }
  },

  // ProberUpdateCard actions
  beginEditDf() {
    this.setData({ editingDf: true, dfTokenInput: '' })
  },
  cancelEditDf() {
    this.setData({ editingDf: false, dfTokenInput: '' })
  },
  onDfTokenInput(e: WechatMiniprogram.Input) {
    this.setData({ dfTokenInput: e.detail.value })
  },

  beginEditLxns() {
    this.setData({ editingLxns: true, lxnsTokenInput: '' })
  },
  cancelEditLxns() {
    this.setData({ editingLxns: false, lxnsTokenInput: '' })
  },
  onLxnsTokenInput(e: WechatMiniprogram.Input) {
    this.setData({ lxnsTokenInput: e.detail.value })
  },

  async handleExportProber(e: WechatMiniprogram.BaseEvent) {
    if (!this.requireAuth()) return
    const target = e.currentTarget.dataset.target as 'diving-fish' | 'lxns'
    this.setData({ exportingTarget: target })
    try {
      await triggerProberExport(target)
      wx.showToast({ title: '已加入导出队列', icon: 'success' })
    } catch (err) {
      wx.showModal({
        title: '导出失败',
        content: err instanceof Error ? err.message : '导出失败',
        showCancel: false,
      })
    } finally {
      this.setData({ exportingTarget: '' })
    }
  },

  async handleSaveAndExportDf() {
    if (!this.requireAuth()) return
    this.setData({ exportingTarget: 'diving-fish' })
    try {
      await updateMyProfile({ divingFishImportToken: this.data.dfTokenInput.trim() })
      await triggerProberExport('diving-fish')
      invalidateDataCache()
      this.setData({ hasDivingFish: true, editingDf: false, dfTokenInput: '' })
      wx.showToast({ title: '已保存并触发更新', icon: 'success' })
    } catch (err) {
      wx.showModal({
        title: '操作失败',
        content: err instanceof Error ? err.message : '操作失败',
        showCancel: false,
      })
    } finally {
      this.setData({ exportingTarget: '' })
    }
  },

  async handleSaveAndExportLxns() {
    if (!this.requireAuth()) return
    this.setData({ exportingTarget: 'lxns' })
    try {
      await updateMyProfile({ lxnsImportToken: this.data.lxnsTokenInput.trim() })
      await triggerProberExport('lxns')
      invalidateDataCache()
      this.setData({ hasLxns: true, editingLxns: false, lxnsTokenInput: '' })
      wx.showToast({ title: '已保存并触发更新', icon: 'success' })
    } catch (err) {
      wx.showModal({
        title: '操作失败',
        content: err instanceof Error ? err.message : '操作失败',
        showCancel: false,
      })
    } finally {
      this.setData({ exportingTarget: '' })
    }
  },

  goHome() {
    wx.navigateTo({ url: '/pages/login/index' })
  },
})
