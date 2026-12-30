import {
  ApiError,
  bindMiniProgramIdentity,
  changeStatsCardState,
  clearNonSessionCache,
  deleteMyAccount,
  getAccessToken,
  getMiniProgramBindings,
  getStatsCardState,
  listMySessions,
  logoutSession,
  persistLastAccount,
  revokeMySession,
  revokeOtherMySessions,
  unbindMiniProgramIdentity,
  updateMyPassword,
} from '../../utils/api'
import { DEFAULT_WEB_ORIGIN, STORAGE_KEYS } from '../../utils/config'
import { pickIcons } from '../../utils/icons'
import {
  dismissLaunchBoundPrompt,
  getPendingLaunchBoundPrompt,
  markLoggedOutSession,
} from '../../utils/mpAuth'
import { trackPageView } from '../../utils/observability'
import {
  getMiniProgramProvider,
  getMiniProgramProviderLabel,
  miniProgramLogin,
} from '../../utils/platform'
import { extractNavProfile, invalidateDataCache, loadAppData } from '../../utils/store'
import {
  applyNavigationBarTheme,
  getThemePref,
  resolveIsDark,
  resolveThemeClass,
  setThemePref,
  syncCustomTabBar,
  ThemePref,
} from '../../utils/theme'
import { AuthSessionSummary, StatsCardState } from '../../utils/types'

interface SessionView extends AuthSessionSummary {
  activeText: string
  createdText: string
  isMobile: boolean
}

function formatRelTime(iso: string): string {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return iso
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (sec >= 86400) return `${Math.floor(sec / 86400)}天前`
  if (sec >= 3600) return `${Math.floor(sec / 3600)}小时前`
  if (sec >= 60) return `${Math.floor(sec / 60)}分钟前`
  return '刚刚'
}

let settingsPageActive = false
let settingsLastRevision = -1
let settingsLastMetaFetchAt = 0

function formatShortDate(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`
}

const initialSettingsNav = extractNavProfile()

Page({
  data: {
    themeClass: '',
    isDark: false,
    navAvatarUrl: initialSettingsNav.avatarUrl,
    navUsername: initialSettingsNav.username,
    icons: pickIcons([
      'alertTriangle',
      'alertTriangleRed',
      'chevronDown',
      'chevronUp',
      'copyWhite',
      'deviceDesktop',
      'deviceDesktopBlue',
      'deviceMobile',
      'deviceMobileBlue',
      'linkWhite',
      'moon',
      'moonBlue',
      'refreshGray',
      'settings',
      'settingsDark',
      'sun',
      'sunAmber',
      'userCog',
      'userCogDark',
      'worldOffRed',
      'x',
      'xDark',
    ]),
    themePref: 'auto' as ThemePref,
    isAuthenticated: initialSettingsNav.isAuthenticated,
    friendCode: '',

    // Account password & username
    hasPassword: false,
    initialUsername: '',
    accountUsername: '',
    currentPassword: '',
    newPassword: '',
    savingPassword: false,

    // Sessions
    sessions: [] as SessionView[],
    visibleSessions: [] as SessionView[],
    sessionsExpanded: false,
    loadingSessions: false,
    revokingId: '',
    revokingOthers: false,
    otherSessionCount: 0,

    // Stats Card popup
    showStatsCard: false,
    statsPopupVisible: false,
    statsCard: null as StatsCardState | null,
    statsLoading: false,
    statsTheme: 'light' as 'light' | 'dark',
    statsCardUrl: '',

    // Cache & Danger Zone
    clearingCache: false,
    dangerExpanded: false,
    deletingAccount: false,

    // Mini Program binding
    mpProviderLabel: getMiniProgramProviderLabel(),
    mpBindingSupported: false,
    mpBound: false,
    mpBindingBusy: false,

    mpSheetVisible: false,
    mpBoundLabel: '',
    mpBoundFriendCode: '',
    mpLoginTicket: '',
  },

  onShow() {
    settingsPageActive = true
    trackPageView('/settings')
    const pref = getThemePref()
    const tc = resolveThemeClass(pref)
    const isDark = tc === 'theme-dark' || (pref === 'auto' && resolveIsDark(pref))
    if (this.data.themePref !== pref || this.data.themeClass !== tc || this.data.isDark !== (tc === 'theme-dark')) {
      this.setData({
        themePref: pref,
        themeClass: tc,
        isDark: tc === 'theme-dark',
      })
    }
    applyNavigationBarTheme(pref)
    syncCustomTabBar(this, 2, isDark)
    const curNav = extractNavProfile()
    if (
      this.data.isAuthenticated !== curNav.isAuthenticated ||
      this.data.navAvatarUrl !== curNav.avatarUrl ||
      this.data.navUsername !== curNav.username
    ) {
      this.setData({
        isAuthenticated: curNav.isAuthenticated,
        navAvatarUrl: curNav.avatarUrl,
        navUsername: curNav.username,
      })
    }
    void this.loadSettingsData(false)
    if (!getAccessToken()) {
      void this.checkLaunchMpPrompt()
    }
  },

  onHide() {
    settingsPageActive = false
  },

  onUnload() {
    settingsPageActive = false
  },

  async checkLaunchMpPrompt() {
    const prompt = await getPendingLaunchBoundPrompt()
    if (!prompt || !settingsPageActive || getAccessToken()) return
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
    settingsLastMetaFetchAt = 0
    void this.loadSettingsData(true)
  },

  navigateToLogin() {
    wx.navigateTo({ url: '/pages/login/index' })
  },

  async loadSettingsData(force = false) {
    const snap = await loadAppData(force)
    const now = Date.now()
    if (
      !force &&
      settingsLastRevision === snap.revision &&
      now - settingsLastMetaFetchAt < 30_000
    ) {
      return
    }
    settingsLastRevision = snap.revision
    if (!snap.isAuthenticated) {
      settingsLastMetaFetchAt = now
      this.setData({
        isAuthenticated: false,
        navAvatarUrl: '',
        navUsername: '未登录',
        friendCode: '',
        hasPassword: false,
        initialUsername: '',
        accountUsername: '',
        sessions: [],
        visibleSessions: [],
        otherSessionCount: 0,
        loadingSessions: false,
      })
      return
    }
    settingsLastMetaFetchAt = now
    const p = snap.profile
    const uname = p?.username || ''
    const navProfile = extractNavProfile(snap)
    this.setData({
      isAuthenticated: true,
      navAvatarUrl: navProfile.avatarUrl,
      navUsername: navProfile.username,
      friendCode: p?.friendCode || String(wx.getStorageSync(STORAGE_KEYS.LAST_FRIEND_CODE) || ''),
      hasPassword: Boolean(p?.hasPassword),
      initialUsername: uname,
      accountUsername: uname,
    })

    void this.fetchSessions()
    void this.fetchMiniProgramBinding()
  },

  async fetchMiniProgramBinding() {
    try {
      const provider = getMiniProgramProvider()
      const res = await getMiniProgramBindings()
      this.setData({
        mpBindingSupported: true,
        mpBound: Boolean(res[provider]?.bound),
      })
    } catch {
      this.setData({ mpBindingSupported: false })
    }
  },

  async handleBindMiniProgram(replace = false) {
    if (this.data.mpBindingBusy) return
    this.setData({ mpBindingBusy: true })
    try {
      const provider = getMiniProgramProvider()
      const code = await miniProgramLogin()
      const res = await bindMiniProgramIdentity({ provider, code, replace })
      this.setData({ mpBound: Boolean(res.bindings[provider]?.bound) })
      wx.showToast({ title: `已绑定${this.data.mpProviderLabel}账号`, icon: 'success' })
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && !replace) {
        this.setData({ mpBindingBusy: false })
        wx.showModal({
          title: `改绑${this.data.mpProviderLabel}账号`,
          content: `当前${this.data.mpProviderLabel}已绑定其他主站账号，是否改绑到当前账号？`,
          success: (res) => {
            if (res.confirm) {
              void this.handleBindMiniProgram(true)
            }
          },
        })
        return
      }
      wx.showToast({
        title: err instanceof Error ? err.message : '绑定失败',
        icon: 'none',
      })
    } finally {
      this.setData({ mpBindingBusy: false })
    }
  },

  handleTapMpBind() {
    if (this.data.mpBound) {
      this.handleUnbindMiniProgram()
    } else {
      void this.handleBindMiniProgram(false)
    }
  },

  handleUnbindMiniProgram() {
    wx.showModal({
      title: `解绑${this.data.mpProviderLabel}账号`,
      content: `解绑后下次需使用好友码、二维码或密码登录，确定继续？`,
      success: async (res) => {
        if (!res.confirm) return
        this.setData({ mpBindingBusy: true })
        try {
          const provider = getMiniProgramProvider()
          const result = await unbindMiniProgramIdentity(provider)
          this.setData({ mpBound: Boolean(result.bindings[provider]?.bound) })
          wx.showToast({ title: '已解绑', icon: 'success' })
        } catch (err) {
          wx.showToast({
            title: err instanceof Error ? err.message : '解绑失败',
            icon: 'none',
          })
        } finally {
          this.setData({ mpBindingBusy: false })
        }
      },
    })
  },

  async fetchSessions() {
    this.setData({ loadingSessions: true })
    try {
      const list = await listMySessions()
      const mapped: SessionView[] = (list || []).map((s) => ({
        ...s,
        activeText: formatRelTime(s.lastUsedAt),
        createdText: formatShortDate(s.createdAt),
        isMobile: /iPhone|iPad|Android|移动|微信/i.test(s.deviceLabel),
      }))
      this.setData({
        sessions: mapped,
        visibleSessions: this.data.sessionsExpanded ? mapped : mapped.slice(0, 3),
        otherSessionCount: mapped.filter((s) => !s.current).length,
      })
    } catch {
      // ignore transient error
    } finally {
      this.setData({ loadingSessions: false })
    }
  },

  /* ---------- General & Appearance ---------- */
  onChangeTheme(e: WechatMiniprogram.BaseEvent) {
    const pref = e.currentTarget.dataset.pref as ThemePref
    setThemePref(pref)
    const tc = resolveThemeClass(pref)
    this.setData({
      themePref: pref,
      themeClass: tc,
      isDark: tc === 'theme-dark',
    })
    applyNavigationBarTheme(pref)
    const tb = typeof this.getTabBar === 'function' ? this.getTabBar() : null
    if (tb) tb.setData({ selected: 2, hidden: false, isDark: tc === 'theme-dark' })
  },

  async openStatsCardModal() {
    this.setData({ statsPopupVisible: true, statsLoading: true })
    try {
      const st = await getStatsCardState()
      this.setData({
        statsCard: st,
        statsCardUrl:
          st.enabled && st.code
            ? `${DEFAULT_WEB_ORIGIN}/stats/${st.code}/card.svg?theme=${this.data.statsTheme}`
            : '',
      })
    } catch (err) {
      wx.showToast({
        title: err instanceof Error ? err.message : '加载名片外链失败',
        icon: 'none',
      })
    } finally {
      this.setData({ statsLoading: false })
    }
  },

  closeStatsCardModal() {
    this.setData({ statsPopupVisible: false })
  },

  onSwitchStatsTheme(e: WechatMiniprogram.BaseEvent) {
    const t = e.currentTarget.dataset.theme as 'light' | 'dark'
    const code = this.data.statsCard?.code
    this.setData({
      statsTheme: t,
      statsCardUrl:
        this.data.statsCard?.enabled && code
          ? `${DEFAULT_WEB_ORIGIN}/stats/${code}/card.svg?theme=${t}`
          : '',
    })
  },

  async handleStatsCardAction(e: WechatMiniprogram.BaseEvent) {
    const action = e.currentTarget.dataset.action as 'enable' | 'rotate' | 'disable'
    this.setData({ statsLoading: true })
    try {
      const st = await changeStatsCardState(action)
      this.setData({
        statsCard: st,
        statsCardUrl:
          st.enabled && st.code
            ? `${DEFAULT_WEB_ORIGIN}/stats/${st.code}/card.svg?theme=${this.data.statsTheme}`
            : '',
      })
      wx.showToast({ title: action === 'disable' ? '已关闭名片外链' : '操作成功', icon: 'success' })
    } catch (err) {
      wx.showToast({
        title: err instanceof Error ? err.message : '操作失败',
        icon: 'none',
      })
    } finally {
      this.setData({ statsLoading: false })
    }
  },

  copyStatsCardUrl() {
    if (!this.data.statsCardUrl) return
    wx.setClipboardData({
      data: this.data.statsCardUrl,
      success: () => wx.showToast({ title: '名片外链已复制', icon: 'success' }),
    })
  },

  handleClearCache() {
    this.setData({ clearingCache: true })
    try {
      clearNonSessionCache()
      invalidateDataCache()
      getApp<IAppOption>().globalData.needRefresh = true
      wx.showToast({ title: '已清除曲库与别名缓存', icon: 'success' })
    } finally {
      this.setData({ clearingCache: false })
    }
  },

  /* ---------- Account & Security ---------- */
  onUsernameInput(e: WechatMiniprogram.Input) {
    this.setData({ accountUsername: e.detail.value })
  },
  onCurrentPwdInput(e: WechatMiniprogram.Input) {
    this.setData({ currentPassword: e.detail.value })
  },
  onNewPwdInput(e: WechatMiniprogram.Input) {
    this.setData({ newPassword: e.detail.value })
  },

  async handleSavePassword() {
    const trimmed = this.data.accountUsername.trim()
    const normalized = trimmed.toLowerCase()
    const usernameChanged = normalized !== this.data.initialUsername
    const passwordChanged = this.data.newPassword.length > 0

    if (!usernameChanged && !passwordChanged) {
      wx.showToast({ title: '没有需要保存的更改', icon: 'none' })
      return
    }
    if (usernameChanged && !trimmed) {
      wx.showToast({ title: '用户名不能为空', icon: 'none' })
      return
    }
    if (!this.data.hasPassword && !passwordChanged) {
      wx.showToast({ title: '首次设置用户名时需同时设置密码', icon: 'none' })
      return
    }
    if (this.data.hasPassword && !this.data.currentPassword) {
      wx.showToast({ title: '请输入当前密码', icon: 'none' })
      return
    }

    this.setData({ savingPassword: true })
    try {
      const body: { username?: string; currentPassword?: string; newPassword?: string } = {}
      if (usernameChanged) body.username = normalized
      if (this.data.currentPassword) body.currentPassword = this.data.currentPassword
      if (passwordChanged) body.newPassword = this.data.newPassword

      const res = await updateMyPassword(body)
      const savedUsername = res.username || ''
      persistLastAccount({ username: savedUsername })
      invalidateDataCache()
      this.setData({
        initialUsername: savedUsername,
        accountUsername: savedUsername,
        hasPassword: Boolean(res.hasPassword),
        currentPassword: '',
        newPassword: '',
      })
      wx.showToast({
        title: passwordChanged ? '密码已更新，其他设备已下线' : '登录设置已保存',
        icon: 'success',
      })
      if (passwordChanged) void this.fetchSessions()
    } catch (err) {
      wx.showModal({
        title: '保存失败',
        content: err instanceof Error ? err.message : '保存失败',
        showCancel: false,
      })
    } finally {
      this.setData({ savingPassword: false })
    }
  },

  async handleRevokeSession(e: WechatMiniprogram.BaseEvent) {
    const id = e.currentTarget.dataset.id as string
    if (!id) return
    this.setData({ revokingId: id })
    try {
      await revokeMySession(id)
      const next = this.data.sessions.filter((s) => s.id !== id)
      this.setData({
        sessions: next,
        visibleSessions: this.data.sessionsExpanded ? next : next.slice(0, 3),
        otherSessionCount: next.filter((s) => !s.current).length,
      })
      wx.showToast({ title: '已下线该设备', icon: 'success' })
    } catch (err) {
      wx.showToast({ title: err instanceof Error ? err.message : '下线失败', icon: 'none' })
    } finally {
      this.setData({ revokingId: '' })
    }
  },

  async handleRevokeOtherSessions() {
    this.setData({ revokingOthers: true })
    try {
      await revokeOtherMySessions()
      const next = this.data.sessions.filter((s) => s.current)
      this.setData({
        sessions: next,
        visibleSessions: next,
        otherSessionCount: 0,
      })
      wx.showToast({ title: '已下线其他所有设备', icon: 'success' })
    } catch (err) {
      wx.showToast({ title: err instanceof Error ? err.message : '操作失败', icon: 'none' })
    } finally {
      this.setData({ revokingOthers: false })
    }
  },

  toggleSessionsExpand() {
    const next = !this.data.sessionsExpanded
    this.setData({
      sessionsExpanded: next,
      visibleSessions: next ? this.data.sessions : this.data.sessions.slice(0, 3),
    })
  },

  handleLogout() {
    wx.showModal({
      title: '退出登录',
      content: '退出后需重新登录以同步最新成绩，确定继续？',
      success: async (res) => {
        if (!res.confirm) return
        markLoggedOutSession()
        await logoutSession()
        invalidateDataCache()
        const app = getApp<IAppOption>()
        app.globalData.needRefresh = true
        wx.reLaunch({ url: '/pages/sync/index' })
      },
    })
  },

  /* ---------- Danger Zone ---------- */
  toggleDangerZone() {
    this.setData({ dangerExpanded: !this.data.dangerExpanded })
  },

  handleDeleteAccount() {
    wx.showModal({
      title: '删除我的账号',
      content: '确定要永久删除你的账号和所有相关成绩同步、变化历史数据吗？此操作不可撤销。',
      confirmColor: '#fa5252',
      success: (res1) => {
        if (!res1.confirm) return
        wx.showModal({
          title: '再次确认删除',
          content: '删除后所有数据将立即永久清除，无法恢复。确认继续？',
          confirmColor: '#fa5252',
          success: async (res2) => {
            if (!res2.confirm) return
            this.setData({ deletingAccount: true })
            try {
              await deleteMyAccount()
              invalidateDataCache()
              getApp<IAppOption>().globalData.needRefresh = true
              wx.showToast({ title: '账号已删除', icon: 'success' })
              wx.reLaunch({ url: '/pages/sync/index' })
            } catch (err) {
              wx.showModal({
                title: '删除失败',
                content: err instanceof Error ? err.message : '删除失败',
                showCancel: false,
              })
            } finally {
              this.setData({ deletingAccount: false })
            }
          },
        })
      },
    })
  },
})
