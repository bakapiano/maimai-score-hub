import { logoutSession } from '../../utils/api'
import { pickIcons } from '../../utils/icons'
import { markLoggedOutSession } from '../../utils/mpAuth'
import { getNavBarMetrics } from '../../utils/platform'
import { invalidateDataCache } from '../../utils/store'

const initialMetrics = getNavBarMetrics()

Component({
  properties: {
    mode: {
      type: String,
      value: 'profile', // 'profile' | 'brand'
    },
    isAuthenticated: {
      type: Boolean,
      value: false,
    },
    avatarUrl: {
      type: String,
      value: '',
      observer(next: string, prev: string) {
        if (!next) {
          if (this.data.avatarLoaded) {
            this.setData({ avatarLoaded: false })
          }
          return
        }
        if (next !== prev && this.data.avatarLoaded) {
          this.setData({ avatarLoaded: false })
        }
      },
    },
    username: {
      type: String,
      value: '',
    },
    title: {
      type: String,
      value: 'maimai score hub',
    },
    showBack: {
      type: Boolean,
      value: false,
    },
    isDark: {
      type: Boolean,
      value: false,
    },
  },

  data: {
    statusBarHeight: initialMetrics.statusBarHeight,
    navBarHeight: initialMetrics.navBarHeight,
    totalHeight: initialMetrics.totalHeight,
    rightSafeWidth: initialMetrics.rightSafeWidth,
    menuTop: initialMetrics.totalHeight + 6,
    avatarLoaded: false,
    menuOpen: false,
    icons: pickIcons([
      'settings',
      'settingsDark',
      'logoutRed',
      'chevronLeft',
      'chevronRight',
    ]),
  },

  lifetimes: {
    attached() {
      const m = getNavBarMetrics()
      if (
        m.statusBarHeight !== this.data.statusBarHeight ||
        m.navBarHeight !== this.data.navBarHeight ||
        m.rightSafeWidth !== this.data.rightSafeWidth
      ) {
        this.setData({
          statusBarHeight: m.statusBarHeight,
          navBarHeight: m.navBarHeight,
          totalHeight: m.totalHeight,
          rightSafeWidth: m.rightSafeWidth,
          menuTop: m.totalHeight + 6,
        })
      }
    },
  },

  pageLifetimes: {
    hide() {
      if (this.data.menuOpen) {
        this.setData({ menuOpen: false })
      }
    },
  },

  methods: {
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

    onTapProfileTrigger() {
      if (!this.properties.isAuthenticated) {
        wx.navigateTo({ url: '/pages/login/index' })
        return
      }
      this.setData({ menuOpen: !this.data.menuOpen })
    },

    closeMenu() {
      if (this.data.menuOpen) {
        this.setData({ menuOpen: false })
      }
    },

    onTapSettings() {
      this.setData({ menuOpen: false })
      wx.switchTab({ url: '/pages/settings/index' })
    },

    onTapLogout() {
      this.setData({ menuOpen: false })
      wx.showModal({
        title: '退出登录',
        content: '退出后需重新登录以同步最新成绩，确定继续？',
        success: async (res) => {
          if (!res.confirm) return
          markLoggedOutSession()
          await logoutSession()
          invalidateDataCache()
          const app = getApp<IAppOption>()
          if (app && app.globalData) {
            app.globalData.needRefresh = true
          }
          wx.reLaunch({ url: '/pages/sync/index' })
        },
      })
    },

    onTapBack() {
      wx.navigateBack({
        delta: 1,
        fail: () => {
          wx.switchTab({ url: '/pages/sync/index' })
        },
      })
    },

    noop() {
      // Prevent touch-through on backdrop
    },
  },
})
