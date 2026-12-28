import {
  changeStatsCardState,
  clearAuthState,
  clearNonSessionCache,
  deleteMyAccount,
  getAccessToken,
  getStatsCardState,
  isDemoMode,
  listMySessions,
  logoutSession,
  persistLastAccount,
  revokeMySession,
  revokeOtherMySessions,
  updateMyPassword,
} from '../../utils/api'
import { DEFAULT_WEB_ORIGIN, STORAGE_KEYS } from '../../utils/config'
import { ICONS } from '../../utils/icons'
import { invalidateDataCache, loadAppData } from '../../utils/store'
import {
  applyNavigationBarTheme,
  getThemePref,
  resolveThemeClass,
  setThemePref,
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

function formatShortDate(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`
}

Page({
  data: {
    themeClass: '',
    isDark: false,
    icons: ICONS,
    themePref: 'auto' as ThemePref,
    isDemo: false,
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
  },

  onShow() {
    const pref = getThemePref()
    const tc = resolveThemeClass(pref)
    this.setData({
      themePref: pref,
      themeClass: tc,
      isDark: tc === 'theme-dark',
    })
    applyNavigationBarTheme(pref)
    const tb = typeof this.getTabBar === 'function' ? this.getTabBar() : null
    if (tb) tb.setData({ selected: 2, hidden: false, isDark: tc === 'theme-dark' })
    if (!getAccessToken() && !isDemoMode()) {
      wx.reLaunch({ url: '/pages/login/index' })
      return
    }
    void this.loadSettingsData()
  },

  async loadSettingsData() {
    const snap = await loadAppData(false)
    if (!snap.isAuthenticated) {
      wx.reLaunch({ url: '/pages/login/index' })
      return
    }
    const p = snap.profile
    const uname = p?.username || ''
    this.setData({
      isDemo: snap.isDemo,
      friendCode: p?.friendCode || String(wx.getStorageSync(STORAGE_KEYS.LAST_FRIEND_CODE) || ''),
      hasPassword: Boolean(p?.hasPassword),
      initialUsername: uname,
      accountUsername: uname,
    })

    if (snap.isDemo) {
      const now = new Date().toISOString()
      const yesterday = new Date(Date.now() - 86400 * 1000).toISOString()
      const demoSessions: SessionView[] = [
        {
          id: 'sess-1',
          deviceLabel: '微信小程序 · iPhone',
          createdAt: now,
          lastUsedAt: now,
          current: true,
          activeText: '刚刚',
          createdText: formatShortDate(now),
          isMobile: true,
        },
        {
          id: 'sess-2',
          deviceLabel: 'Chrome · Windows Desktop',
          createdAt: yesterday,
          lastUsedAt: yesterday,
          current: false,
          activeText: '1天前',
          createdText: formatShortDate(yesterday),
          isMobile: false,
        },
      ]
      this.setData({
        sessions: demoSessions,
        visibleSessions: demoSessions.slice(0, 3),
        otherSessionCount: 1,
        loadingSessions: false,
      })
      return
    }

    void this.fetchSessions()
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
    if (this.data.isDemo) {
      const code = 'demo1234'
      this.setData({
        statsCard: { enabled: true, code },
        statsCardUrl: `${DEFAULT_WEB_ORIGIN}/stats/${code}/card.svg?theme=${this.data.statsTheme}`,
        statsLoading: false,
      })
      return
    }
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
    if (this.data.isDemo) {
      const enabled = action !== 'disable'
      const code = action === 'rotate' ? 'demo9876' : 'demo1234'
      this.setData({
        statsCard: { enabled, code: enabled ? code : null },
        statsCardUrl: enabled
          ? `${DEFAULT_WEB_ORIGIN}/stats/${code}/card.svg?theme=${this.data.statsTheme}`
          : '',
      })
      wx.showToast({ title: enabled ? '演示：已更新外链' : '演示：已关闭外链', icon: 'none' })
      return
    }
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

  openAboutPage() {
    wx.navigateTo({ url: '/pages/about/index' })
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

    if (this.data.isDemo) {
      this.setData({
        initialUsername: normalized,
        accountUsername: normalized,
        hasPassword: true,
        currentPassword: '',
        newPassword: '',
      })
      wx.showToast({ title: '演示：已保存登录设置', icon: 'success' })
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
    if (this.data.isDemo) {
      const next = this.data.sessions.filter((s) => s.id !== id)
      this.setData({
        sessions: next,
        visibleSessions: this.data.sessionsExpanded ? next : next.slice(0, 3),
        otherSessionCount: next.filter((s) => !s.current).length,
      })
      wx.showToast({ title: '演示：已下线该设备', icon: 'none' })
      return
    }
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
    if (this.data.isDemo) {
      const next = this.data.sessions.filter((s) => s.current)
      this.setData({
        sessions: next,
        visibleSessions: next,
        otherSessionCount: 0,
      })
      wx.showToast({ title: '演示：已下线其他设备', icon: 'none' })
      return
    }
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

  copyQuickLoginLink() {
    const fc = this.data.friendCode
    if (!fc) {
      wx.showToast({ title: '未找到好友码信息', icon: 'none' })
      return
    }
    const url = `${DEFAULT_WEB_ORIGIN}/login?friendCode=${fc}`
    wx.setClipboardData({
      data: url,
      success: () => wx.showToast({ title: '快速登录链接已复制', icon: 'success' }),
    })
  },

  handleLogout() {
    wx.showModal({
      title: '退出登录',
      content: '退出后需重新登录以同步最新成绩，确定继续？',
      success: async (res) => {
        if (!res.confirm) return
        if (this.data.isDemo) {
          clearAuthState()
        } else {
          await logoutSession()
        }
        invalidateDataCache()
        wx.reLaunch({ url: '/pages/login/index' })
      },
    })
  },

  /* ---------- Danger Zone ---------- */
  toggleDangerZone() {
    this.setData({ dangerExpanded: !this.data.dangerExpanded })
  },

  handleDeleteAccount() {
    if (this.data.isDemo) {
      wx.showToast({ title: '演示模式不支持删除账号', icon: 'none' })
      return
    }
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
              wx.showToast({ title: '账号已删除', icon: 'success' })
              wx.reLaunch({ url: '/pages/login/index' })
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
