import {
  ApiError,
  createFriendLoginRequest,
  getAccessToken,
  loginWithMiniProgram,
  loginWithMiniProgramTicket,
  loginWithPassword,
  loginWithQrCode,
  loginWithQrImage,
  persistLastAccount,
  pollFriendLoginRequest,
  pollQrLoginAttempt,
  saveAuthTokens,
  setMpAutoLoginPaused,
  verifyFriendLoginRequest,
} from '../../utils/api'
import { STORAGE_KEYS } from '../../utils/config'
import { pickIcons } from '../../utils/icons'
import {
  clearAllPendingLogins,
  clearPendingFriendLogin,
  clearPendingQrLogin,
  persistPendingFriendLogin,
  persistPendingQrLogin,
  readPendingFriendLogin,
  readPendingQrLogin,
  updatePendingFriendLogin,
} from '../../utils/loginTaskCache'
import {
  autoBindCurrentMiniProgramAfterLogin,
  consumeLaunchBoundPromptSuccess,
  getCachedBoundPrompt,
  probeMiniProgramBoundOnLaunch,
} from '../../utils/mpAuth'
import { trackPageView } from '../../utils/observability'
import {
  chooseSingleImage,
  getMiniProgramProvider,
  getMiniProgramProviderLabel,
  miniProgramLogin,
} from '../../utils/platform'
import { invalidateDataCache } from '../../utils/store'
import { applyNavigationBarTheme, resolveThemeClass } from '../../utils/theme'
import type { UserProfile } from '../../utils/types'

type LoginTab = 'friendCode' | 'password' | 'qr'
type FriendMethod = 'bot_sends_request' | 'user_sends_request'
type PwdIdentifier = 'username' | 'friendCode'

let loginPollTimer: number | null = null
let mpPromptChecked = false
let pageActive = false

interface TutorialStep {
  shortLabel: string
  caption: string
  image: string
}

const QR_GUIDE_STEPS: TutorialStep[] = [
  {
    shortLabel: '获取二维码',
    caption: '微信打开「舞萌｜中二」公众号，点底部「玩家二维码」并点开登入二维码卡片',
    image: 'https://cdn.maiscorehub.bakapiano.com/guides/qr-step1-open-card.webp',
  },
  {
    shortLabel: '长按图片',
    caption: '长按页面中间的个人二维码',
    image: 'https://cdn.maiscorehub.bakapiano.com/guides/qr-step2-longpress.webp',
  },
  {
    shortLabel: '保存或识别',
    caption: '选「保存图片」点击下方上传，或选「识别图中二维码」复制内容粘贴，即可完成登录',
    image: 'https://cdn.maiscorehub.bakapiano.com/guides/qr-step3-actions.webp',
  },
]

const FC_BOT_SENDS_STEPS: TutorialStep[] = [
  {
    shortLabel: '进入 DX NET',
    caption: '微信打开「舞萌｜中二」公众号，点左下角「我的记录」→「舞萌DX」进入 maimai NET',
    image: 'https://cdn.maiscorehub.bakapiano.com/guides/fc-step1-enter.webp',
  },
  {
    shortLabel: '复制好友码',
    caption: '点「好友&社团」→ 右下角「你的好友号码」，复制 15 位好友码填到上方并提交',
    image: 'https://cdn.maiscorehub.bakapiano.com/guides/fc-step2-code.webp',
  },
  {
    shortLabel: '同意申请',
    caption: '在 maimai NET「欢迎添加好友」中点击「同意」接受 Bot 申请，即可自动完成登录',
    image: 'https://cdn.maiscorehub.bakapiano.com/guides/fc-step3-accept.webp',
  },
]

const FC_USER_SENDS_STEPS: TutorialStep[] = [
  {
    shortLabel: '进入 DX NET',
    caption: '微信打开「舞萌｜中二」公众号，点左下角「我的记录」→「舞萌DX」进入 maimai NET',
    image: 'https://cdn.maiscorehub.bakapiano.com/guides/fc-step1-enter.webp',
  },
  {
    shortLabel: '复制好友码',
    caption: '点「好友&社团」→ 右下角「你的好友号码」，复制 15 位好友码填到上方并提交',
    image: 'https://cdn.maiscorehub.bakapiano.com/guides/fc-step2-code.webp',
  },
  {
    shortLabel: '搜索 Bot',
    caption: '在 maimai NET 点「搜索好友」，输入系统分配的 Bot 好友码并点击「搜索」',
    image: 'https://cdn.maiscorehub.bakapiano.com/guides/fc-step3-search.webp',
  },
  {
    shortLabel: '申请好友',
    caption: '点击右下角「申请好友」向 Bot 发送申请，即可自动完成登录',
    image: 'https://cdn.maiscorehub.bakapiano.com/guides/fc-step4-send.webp',
  },
]

Page({
  data: {
    themeClass: '',
    isDark: false,
    canGoBack: false,
    icons: pickIcons([
      'bookBlue',
      'brandQqCyan',
      'brandWechatGreen',
      'chevronLeft',
      'chevronRight',
      'chevronRightBlue',
      'id',
      'idWhite',
      'login',
      'loginWhite',
      'password',
      'qrcode',
      'qrcodeWhite',
      'robot',
      'robotWhite',
      'send',
      'sendWhite',
      'uploadBlue',
      'user',
      'userWhite',
      'x',
      'xDark',
    ]),
    activeTab: 'friendCode' as LoginTab,
    showGuide: true,
    guideTitle: '好友码使用教程',
    guideSteps: FC_BOT_SENDS_STEPS,
    guideModalVisible: false,
    guideStepIndex: 0,

    // Friend code login
    friendCode: '',
    friendMethod: 'bot_sends_request' as FriendMethod,
    friendJobId: '',
    friendStage: '',
    friendStatus: '',
    friendRequestSentAt: '',
    friendCreatedAt: '',
    friendProfile: null as UserProfile['profile'] | null,
    assignedBotCode: '',
    friendPolling: false,
    friendLoading: false,
    verifyingFriend: false,

    // Password login
    pwdIdentifier: 'username' as PwdIdentifier,
    pwdUsername: '',
    pwdFriendCode: '',
    pwdPassword: '',
    pwdLoading: false,

    // QR login
    qrText: '',
    qrBusy: false,
    qrStatusText: '',

    // Guide collapse
    guideExpanded: false,
    errorMsg: '',

    // Mini program OpenID quick login (footer inside login card only; no auto popup here)
    mpProvider: getMiniProgramProvider(),
    mpProviderLabel: getMiniProgramProviderLabel(),
    mpQuickLoading: false,
    mpBoundLabel: '',
    mpBoundFriendCode: '',
    mpLoginTicket: '',
  },

  onLoad() {
    mpPromptChecked = false
    const lastFc = String(wx.getStorageSync(STORAGE_KEYS.LAST_FRIEND_CODE) || '')
    const lastUser = String(wx.getStorageSync(STORAGE_KEYS.LAST_USERNAME) || '')
    this.setData({
      friendCode: lastFc,
      pwdFriendCode: lastFc,
      pwdUsername: lastUser,
    })
  },

  onShow() {
    pageActive = true
    trackPageView('/login')
    const tc = resolveThemeClass()
    const canGoBack = typeof getCurrentPages === 'function' ? getCurrentPages().length > 1 : false
    this.setData({ themeClass: tc, isDark: tc === 'theme-dark', canGoBack })
    applyNavigationBarTheme()
    if (getAccessToken()) {
      clearAllPendingLogins()
      wx.switchTab({ url: '/pages/sync/index' })
      return
    }

    const pendingFriend = readPendingFriendLogin()
    if (pendingFriend) {
      this.syncTutorialState('friendCode', pendingFriend.method)
      this.setData({
        activeTab: 'friendCode',
        friendCode: pendingFriend.friendCode || this.data.friendCode,
        friendMethod: pendingFriend.method,
        friendJobId: pendingFriend.jobId,
        assignedBotCode: pendingFriend.botFriendCode,
        friendStage: pendingFriend.stage,
        friendStatus: pendingFriend.status,
        friendRequestSentAt: pendingFriend.friendRequestSentAt || '',
        friendCreatedAt: pendingFriend.createdAt || '',
        friendProfile: pendingFriend.profile || null,
        friendPolling: true,
        friendLoading: false,
        pwdLoading: false,
        qrBusy: false,
        errorMsg: '',
      })
      this.pollFriendJob(pendingFriend.jobId, pendingFriend.expiresAt, 0)
    } else {
      const pendingQr = readPendingQrLogin()
      if (pendingQr) {
        this.syncTutorialState('qr', this.data.friendMethod)
        this.setData({
          activeTab: 'qr',
          qrBusy: true,
          qrStatusText: '正在恢复登录状态...',
          friendLoading: false,
          pwdLoading: false,
          errorMsg: '',
        })
        this.pollQrAttempt(pendingQr.attemptId, pendingQr.expiresAt, 0)
      } else {
        this.setData({ pwdLoading: false, friendLoading: false, qrBusy: false })
      }
    }

    if (!mpPromptChecked) {
      mpPromptChecked = true
      void this.checkBoundMiniProgram()
    }
  },

  onHide() {
    pageActive = false
    this.stopPoll()
  },

  onUnload() {
    pageActive = false
    mpPromptChecked = false
    this.stopPoll()
  },

  stopPoll() {
    if (loginPollTimer !== null) {
      clearTimeout(loginPollTimer)
      loginPollTimer = null
    }
  },

  syncTutorialState(tab: LoginTab, friendMethod: FriendMethod) {
    const showGuide = tab === 'friendCode' || tab === 'qr'
    const guideTitle = tab === 'qr' ? '二维码使用教程' : '好友码使用教程'
    const guideSteps =
      tab === 'qr'
        ? QR_GUIDE_STEPS
        : friendMethod === 'user_sends_request'
          ? FC_USER_SENDS_STEPS
          : FC_BOT_SENDS_STEPS
    this.setData({
      showGuide,
      guideTitle,
      guideSteps,
      guideStepIndex: 0,
    })
  },

  onTabChange(e: WechatMiniprogram.CustomEvent<{ value: LoginTab }>) {
    const tab = e.detail.value
    this.setData({ activeTab: tab, errorMsg: '' })
    this.syncTutorialState(tab, this.data.friendMethod)
  },

  onTapTab(e: WechatMiniprogram.BaseEvent) {
    const tab = e.currentTarget.dataset.tab as LoginTab
    if (tab) {
      this.setData({ activeTab: tab, errorMsg: '' })
      this.syncTutorialState(tab, this.data.friendMethod)
    }
  },

  /* ---------- Friend Code Login ---------- */
  onFriendCodeInput(e: WechatMiniprogram.Input) {
    const digits = e.detail.value.replace(/\D/g, '').slice(0, 15)
    this.setData({ friendCode: digits, errorMsg: '' })
  },

  onSelectFriendMethod(e: WechatMiniprogram.BaseEvent) {
    if (this.data.friendPolling) return
    const method = e.currentTarget.dataset.method as FriendMethod
    this.setData({ friendMethod: method })
    this.syncTutorialState(this.data.activeTab, method)
  },

  async handleStartFriendLogin() {
    const code = this.data.friendCode.trim()
    if (!/^\d{15}$/.test(code)) {
      this.setData({ errorMsg: '请输入 15 位数字好友码' })
      return
    }
    this.stopPoll()
    this.setData({
      friendLoading: true,
      errorMsg: '',
      friendJobId: '',
      friendStage: '',
      friendStatus: '',
      friendRequestSentAt: '',
      friendCreatedAt: '',
      friendProfile: null,
      assignedBotCode: '',
    })
    persistLastAccount({ friendCode: code })
    let loggedIn = false
    try {
      const res = await createFriendLoginRequest(code, this.data.friendMethod)
      if (res.skipAuth && res.token) {
        loggedIn = true
        clearAllPendingLogins()
        saveAuthTokens(res.token, res.refreshToken)
        void autoBindCurrentMiniProgramAfterLogin()
        invalidateDataCache()
        getApp<IAppOption>().globalData.needRefresh = true
        wx.showToast({ title: '登录成功', icon: 'success' })
        wx.switchTab({ url: '/pages/sync/index' })
        return
      }
      if (!res.jobId) {
        throw new Error('创建登录任务成功，但响应缺少任务编号')
      }
      const botCode = String(res.botFriendCode || res.job?.botUserFriendCode || '')
      const stage = String(res.job?.stage || '')
      const status = String(res.job?.status || 'queued')
      const createdAt = String(res.createdAt || res.job?.createdAt || '')
      const sentAt = typeof res.job?.friendRequestSentAt === 'string' ? res.job.friendRequestSentAt : ''
      const profilePreview = res.job?.profile ?? null
      const pending = persistPendingFriendLogin({
        jobId: res.jobId,
        botFriendCode: botCode,
        createdAt,
        friendCode: code,
        method: this.data.friendMethod,
        stage,
        status,
        friendRequestSentAt: sentAt,
        profile: profilePreview,
      })
      this.setData({
        friendJobId: res.jobId,
        assignedBotCode: botCode,
        friendStage: stage,
        friendStatus: status,
        friendRequestSentAt: sentAt,
        friendCreatedAt: createdAt,
        friendProfile: profilePreview,
        friendPolling: true,
      })
      this.pollFriendJob(res.jobId, pending.expiresAt, 1200)
    } catch (err) {
      this.setData({ errorMsg: err instanceof Error ? err.message : '创建登录任务失败' })
    } finally {
      if (!loggedIn) {
        this.setData({ friendLoading: false })
      }
    }
  },

  pollFriendJob(jobId: string, expiresAt: number, initialDelayMs = 1200) {
    this.stopPoll()
    const tick = async () => {
      if (!pageActive) return
      if (Date.now() > expiresAt) {
        this.resetFriendPending('登录请求已超过 5 分钟，请重新发起登录')
        return
      }
      try {
        const res = await pollFriendLoginRequest(jobId)
        if (!pageActive) return
        const stage = String(res.job?.stage || '')
        const status = String(res.job?.status || res.status || '')
        const botCode = String(res.job?.botUserFriendCode || this.data.assignedBotCode || '')
        const sentAt = typeof res.job?.friendRequestSentAt === 'string' ? res.job.friendRequestSentAt : this.data.friendRequestSentAt
        const createdAt = typeof res.job?.createdAt === 'string' ? res.job.createdAt : this.data.friendCreatedAt
        const profilePreview = res.profile ?? res.job?.profile ?? this.data.friendProfile
        updatePendingFriendLogin(jobId, { botFriendCode: botCode, stage, status, friendRequestSentAt: sentAt, profile: profilePreview })
        this.setData({
          friendStage: stage,
          friendStatus: status,
          assignedBotCode: botCode,
          friendRequestSentAt: sentAt,
          friendCreatedAt: createdAt,
          friendProfile: profilePreview,
        })
        if (res.token) {
          this.stopPoll()
          clearAllPendingLogins()
          saveAuthTokens(res.token, res.refreshToken)
          void autoBindCurrentMiniProgramAfterLogin()
          invalidateDataCache()
          getApp<IAppOption>().globalData.needRefresh = true
          wx.showToast({ title: '登录成功', icon: 'success' })
          wx.switchTab({ url: '/pages/sync/index' })
          return
        }
        if (status === 'failed' || status === 'canceled') {
          this.resetFriendPending(res.job?.error || res.error || '登录请求失败或已取消')
          return
        }
        loginPollTimer = setTimeout(() => void tick(), 1500) as unknown as number
      } catch (err) {
        if (!pageActive) return
        if (err instanceof ApiError && (err.status === 404 || err.status === 410)) {
          this.resetFriendPending('登录任务不存在或已过期，请重新发起登录')
          return
        }
        loginPollTimer = setTimeout(() => void tick(), 2500) as unknown as number
      }
    }
    loginPollTimer = setTimeout(() => void tick(), initialDelayMs) as unknown as number
  },

  resetFriendPending(msg = '') {
    this.stopPoll()
    clearPendingFriendLogin()
    this.setData({
      friendPolling: false,
      friendJobId: '',
      friendStage: '',
      friendStatus: '',
      friendRequestSentAt: '',
      friendCreatedAt: '',
      friendProfile: null,
      assignedBotCode: '',
      errorMsg: msg,
    })
  },

  async handleVerifyFriendRequest() {
    if (!this.data.friendJobId || this.data.verifyingFriend) return
    this.setData({ verifyingFriend: true })
    try {
      const res = await verifyFriendLoginRequest(this.data.friendJobId)
      const stage = res.job?.stage ? String(res.job.stage) : this.data.friendStage
      const sentAt = typeof res.job?.friendRequestSentAt === 'string' ? res.job.friendRequestSentAt : this.data.friendRequestSentAt
      updatePendingFriendLogin(this.data.friendJobId, { stage, friendRequestSentAt: sentAt })
      this.setData({ friendStage: stage, friendRequestSentAt: sentAt })
      wx.showToast({ title: '后台正在确认好友状态，请稍候', icon: 'none' })
    } catch (err) {
      wx.showToast({
        title: err instanceof Error ? err.message : '触发检查失败',
        icon: 'none',
      })
    } finally {
      this.setData({ verifyingFriend: false })
    }
  },

  handleCopyBotCode() {
    if (!this.data.assignedBotCode) return
    wx.setClipboardData({
      data: this.data.assignedBotCode,
      success: () => wx.showToast({ title: '已复制 Bot 好友码', icon: 'success' }),
    })
  },

  handleCancelFriendLogin() {
    this.resetFriendPending('')
  },

  /* ---------- Password Login ---------- */
  onSelectPwdIdentifier(e: WechatMiniprogram.BaseEvent) {
    const id = e.currentTarget.dataset.id as PwdIdentifier
    this.setData({ pwdIdentifier: id, errorMsg: '' })
  },

  onPwdUsernameInput(e: WechatMiniprogram.Input) {
    this.setData({ pwdUsername: e.detail.value, errorMsg: '' })
  },

  onPwdFriendCodeInput(e: WechatMiniprogram.Input) {
    const digits = e.detail.value.replace(/\D/g, '').slice(0, 15)
    this.setData({ pwdFriendCode: digits, errorMsg: '' })
  },

  onPwdPasswordInput(e: WechatMiniprogram.Input) {
    this.setData({ pwdPassword: e.detail.value, errorMsg: '' })
  },

  async handlePasswordLogin() {
    const { pwdIdentifier, pwdUsername, pwdFriendCode, pwdPassword } = this.data
    const account = pwdIdentifier === 'friendCode' ? pwdFriendCode.trim() : pwdUsername.trim()
    if (!account) {
      this.setData({ errorMsg: pwdIdentifier === 'friendCode' ? '请输入 15 位好友码' : '请输入用户名' })
      return
    }
    if (pwdIdentifier === 'friendCode' && !/^\d{15}$/.test(account)) {
      this.setData({ errorMsg: '好友码必须是 15 位数字' })
      return
    }
    if (!pwdPassword) {
      this.setData({ errorMsg: '请输入密码' })
      return
    }

    this.setData({ pwdLoading: true, errorMsg: '' })
    let loggedIn = false
    try {
      await loginWithPassword(account, pwdPassword, pwdIdentifier)
      loggedIn = true
      clearAllPendingLogins()
      void autoBindCurrentMiniProgramAfterLogin()
      invalidateDataCache()
      getApp<IAppOption>().globalData.needRefresh = true
      this.setData({ pwdPassword: '' })
      wx.showToast({ title: '登录成功', icon: 'success' })
      wx.switchTab({ url: '/pages/sync/index' })
    } catch (err) {
      this.setData({ errorMsg: err instanceof Error ? err.message : '账号或密码错误' })
    } finally {
      if (!loggedIn) {
        this.setData({ pwdLoading: false })
      }
    }
  },

  /* ---------- QR Login ---------- */
  onQrTextInput(e: WechatMiniprogram.Input) {
    this.setData({ qrText: e.detail.value, errorMsg: '' })
  },

  handleScanQr() {
    wx.scanCode({
      scanType: ['qrCode'],
      success: (res) => {
        if (res.result) {
          this.setData({ qrText: res.result })
          void this.submitQrText(res.result)
        }
      },
    })
  },

  async handlePickQrImage() {
    const path = await chooseSingleImage(['album', 'camera'])
    if (!path) return
    this.setData({ qrBusy: true, qrStatusText: '正在上传并识别二维码...', errorMsg: '' })
    try {
      const result = await loginWithQrImage(path)
      this.handleQrResult(result)
    } catch (err) {
      this.setData({
        qrBusy: false,
        qrStatusText: '',
        errorMsg: err instanceof Error ? err.message : '二维码登录失败',
      })
    }
  },

  handleSubmitQrText() {
    const code = this.data.qrText.trim()
    if (!code) return
    void this.submitQrText(code)
  },

  async submitQrText(qrCode: string) {
    this.setData({ qrBusy: true, qrStatusText: '正在验证二维码...', errorMsg: '' })
    try {
      const res = await loginWithQrCode(qrCode)
      this.handleQrResult(res)
    } catch (err) {
      this.setData({
        qrBusy: false,
        qrStatusText: '',
        errorMsg: err instanceof Error ? err.message : '二维码登录失败',
      })
    }
  },

  handleQrResult(res: { kind: 'fast'; token: string; refreshToken?: string } | { kind: 'async'; attemptId: string }) {
    if (res.kind === 'fast' && res.token) {
      clearAllPendingLogins()
      saveAuthTokens(res.token, res.refreshToken)
      void autoBindCurrentMiniProgramAfterLogin()
      invalidateDataCache()
      getApp<IAppOption>().globalData.needRefresh = true
      this.setData({ qrStatusText: '登录成功，正在跳转...', qrText: '' })
      wx.showToast({ title: '登录成功', icon: 'success' })
      wx.switchTab({ url: '/pages/sync/index' })
      return
    }
    if (res.kind === 'async' && res.attemptId) {
      const pending = persistPendingQrLogin(res.attemptId)
      this.setData({ qrStatusText: '首次登录匹配好友档案中，请稍候...' })
      this.pollQrAttempt(res.attemptId, pending.expiresAt, 1500)
    }
  },

  pollQrAttempt(attemptId: string, expiresAt: number, initialDelayMs = 1500) {
    this.stopPoll()
    const tick = async () => {
      if (!pageActive) return
      if (Date.now() > expiresAt) {
        clearPendingQrLogin()
        this.setData({ qrBusy: false, qrStatusText: '', errorMsg: '二维码登录超时，请重试' })
        return
      }
      try {
        const res = await pollQrLoginAttempt(attemptId)
        if (!pageActive) return
        if (res.status === 'matched' && res.token) {
          clearAllPendingLogins()
          saveAuthTokens(res.token, res.refreshToken)
          void autoBindCurrentMiniProgramAfterLogin()
          invalidateDataCache()
          getApp<IAppOption>().globalData.needRefresh = true
          this.setData({ qrStatusText: '登录成功，正在跳转...', qrText: '' })
          wx.showToast({ title: '登录成功', icon: 'success' })
          wx.switchTab({ url: '/pages/sync/index' })
          return
        }
        if (res.status === 'failed') {
          clearPendingQrLogin()
          this.setData({
            qrBusy: false,
            qrStatusText: '',
            errorMsg: res.error || '二维码验证失败',
          })
          return
        }
        const labelMap: Record<string, string> = {
          pending: '等待机台服务响应...',
          adding_rival: '正在验证好友档案...',
          waiting_snapshot: '正在拉取初始资料...',
        }
        this.setData({ qrStatusText: labelMap[res.status] || '处理中...' })
        loginPollTimer = setTimeout(() => void tick(), 1500) as unknown as number
      } catch (err) {
        if (!pageActive) return
        if (err instanceof ApiError && (err.status === 404 || err.status === 410)) {
          clearPendingQrLogin()
          this.setData({ qrBusy: false, qrStatusText: '', errorMsg: '二维码登录已过期，请重试' })
          return
        }
        loginPollTimer = setTimeout(() => void tick(), 2000) as unknown as number
      }
    }
    loginPollTimer = setTimeout(() => void tick(), initialDelayMs) as unknown as number
  },

  async checkBoundMiniProgram() {
    try {
      const prompt = await probeMiniProgramBoundOnLaunch(!getCachedBoundPrompt())
      if (!pageActive || getAccessToken()) return

      if (!prompt) {
        this.setData({
          mpBoundLabel: '',
          mpBoundFriendCode: '',
          mpLoginTicket: '',
        })
        return
      }

      // Only populate Option A footer inside login card; never auto-pop sheet on login page.
      this.setData({
        mpBoundLabel: prompt.label,
        mpBoundFriendCode: prompt.friendCode,
        mpLoginTicket: prompt.loginTicket,
      })
    } catch {
      // Silently ignore probe failures so main login flows remain unaffected.
    }
  },

  async handleQuickMiniProgramLogin() {
    if (this.data.mpQuickLoading) return
    this.stopPoll()
    setMpAutoLoginPaused(false)
    this.setData({ mpQuickLoading: true, errorMsg: '' })
    let loggedIn = false
    try {
      let res: Awaited<ReturnType<typeof loginWithMiniProgram>>
      if (this.data.mpLoginTicket) {
        try {
          res = await loginWithMiniProgramTicket(this.data.mpLoginTicket)
        } catch (err) {
          const code = (err as { code?: string; statusCode?: number })?.code
          const statusCode = (err as { statusCode?: number })?.statusCode
          if (code === 'LOGIN_TICKET_EXPIRED' || statusCode === 400) {
            this.setData({ mpLoginTicket: '' })
            const freshCode = await miniProgramLogin()
            res = await loginWithMiniProgram(getMiniProgramProvider(), freshCode)
          } else {
            throw err
          }
        }
      } else {
        const freshCode = await miniProgramLogin()
        res = await loginWithMiniProgram(getMiniProgramProvider(), freshCode)
      }

      if (res.bound && res.token) {
        loggedIn = true
        clearAllPendingLogins()
        saveAuthTokens(res.token, res.refreshToken)
        persistLastAccount(res.user)
        consumeLaunchBoundPromptSuccess()
        const app = getApp<IAppOption>()
        app.globalData.needRefresh = true
        invalidateDataCache()
        wx.showToast({ title: '登录成功', icon: 'success' })
        wx.switchTab({ url: '/pages/sync/index' })
        return
      }
      if (!res.bound && res.bindTicket) {
        getApp<IAppOption>().globalData.pendingBindTicket = res.bindTicket
        this.setData({
          mpBoundLabel: '',
          mpBoundFriendCode: '',
          mpLoginTicket: '',
          errorMsg: `该${this.data.mpProviderLabel}当前未绑定主站账号，请使用上方方式登录`,
        })
      }
    } catch (err) {
      this.setData({
        errorMsg: err instanceof Error ? err.message : `${this.data.mpProviderLabel}登录失败`,
      })
    } finally {
      if (!loggedIn) {
        this.setData({ mpQuickLoading: false })
      }
    }
  },

  /* ---------- Tutorial Modal (1:1 RegisterSteps.tsx) ---------- */
  toggleGuide() {
    this.openGuideModal()
  },

  openGuideModal() {
    this.setData({ guideModalVisible: true, guideStepIndex: 0 })
  },

  closeGuideModal() {
    this.setData({ guideModalVisible: false })
  },

  onSelectGuideStep(e: WechatMiniprogram.BaseEvent) {
    const idx = Number(e.currentTarget.dataset.index)
    if (Number.isFinite(idx) && idx >= 0 && idx < this.data.guideSteps.length) {
      this.setData({ guideStepIndex: idx })
    }
  },

  onPrevGuideStep() {
    this.setData({ guideStepIndex: Math.max(0, this.data.guideStepIndex - 1) })
  },

  onNextGuideStep() {
    const maxIdx = this.data.guideSteps.length - 1
    if (this.data.guideStepIndex >= maxIdx) {
      this.setData({ guideModalVisible: false })
      return
    }
    this.setData({ guideStepIndex: this.data.guideStepIndex + 1 })
  },

  onPreviewGuideImage() {
    const cur = this.data.guideSteps[this.data.guideStepIndex]
    if (!cur?.image) return
    wx.previewImage({
      current: cur.image,
      urls: this.data.guideSteps.map((s) => s.image),
    })
  },
})
