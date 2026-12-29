import {
  loginWithMiniProgram,
  loginWithMiniProgramTicket,
  persistLastAccount,
  saveAuthTokens,
  setMpAutoLoginPaused,
} from '../../utils/api'
import { pickIcons } from '../../utils/icons'
import { consumeLaunchBoundPromptSuccess } from '../../utils/mpAuth'
import {
  getMiniProgramProvider,
  getMiniProgramProviderLabel,
  miniProgramLogin,
} from '../../utils/platform'
import { invalidateDataCache } from '../../utils/store'

Component({
  properties: {
    visible: {
      type: Boolean,
      value: false,
    },
    themeClass: {
      type: String,
      value: '',
    },
    isDark: {
      type: Boolean,
      value: false,
    },
    accountLabel: {
      type: String,
      value: '',
    },
    friendCode: {
      type: String,
      value: '',
    },
    loginTicket: {
      type: String,
      value: '',
    },
  },

  data: {
    icons: pickIcons(['brandQqCyan', 'brandWechatGreen', 'x', 'xDark']),
    mpProvider: getMiniProgramProvider(),
    mpProviderLabel: getMiniProgramProviderLabel(),
    loading: false,
  },

  methods: {
    onClose(this: WechatMiniprogram.Component.TrivialInstance) {
      if (this.data.loading) return
      this.triggerEvent('close')
    },

    onOther(this: WechatMiniprogram.Component.TrivialInstance) {
      if (this.data.loading) return
      this.triggerEvent('other')
    },

    async onConfirm(this: WechatMiniprogram.Component.TrivialInstance) {
      if (this.data.loading) return
      setMpAutoLoginPaused(false)
      this.setData({ loading: true })
      let loggedIn = false
      try {
        const provider = getMiniProgramProvider()
        let res: Awaited<ReturnType<typeof loginWithMiniProgram>>
        const ticket = String(this.properties.loginTicket || '')
        if (ticket) {
          try {
            res = await loginWithMiniProgramTicket(ticket)
          } catch (err) {
            const code = (err as { code?: string })?.code
            const statusCode = (err as { statusCode?: number })?.statusCode
            if (code === 'LOGIN_TICKET_EXPIRED' || statusCode === 400) {
              const freshCode = await miniProgramLogin()
              res = await loginWithMiniProgram(provider, freshCode)
            } else {
              throw err
            }
          }
        } else {
          const freshCode = await miniProgramLogin()
          res = await loginWithMiniProgram(provider, freshCode)
        }

        if (res.bound && res.token) {
          loggedIn = true
          saveAuthTokens(res.token, res.refreshToken)
          persistLastAccount(res.user)
          consumeLaunchBoundPromptSuccess()
          invalidateDataCache()
          try {
            const app = getApp<IAppOption>()
            if (app?.globalData) {
              app.globalData.needRefresh = true
            }
          } catch {
            // ignore
          }
          wx.showToast({ title: '登录成功', icon: 'success' })
          this.triggerEvent('success')
          return
        }

        if (!res.bound && res.bindTicket) {
          try {
            const app = getApp<IAppOption>()
            if (app?.globalData) {
              app.globalData.pendingBindTicket = res.bindTicket
            }
          } catch {
            // ignore
          }
          wx.showToast({
            title: `该${this.data.mpProviderLabel}当前未绑定主站账号`,
            icon: 'none',
          })
          this.triggerEvent('unbound', { bindTicket: res.bindTicket })
        }
      } catch (err) {
        wx.showToast({
          title: err instanceof Error ? err.message : `${this.data.mpProviderLabel}登录失败`,
          icon: 'none',
        })
        this.triggerEvent('close')
      } finally {
        if (!loggedIn) {
          this.setData({ loading: false })
        } else {
          this.setData({ loading: false })
        }
      }
    },
  },
})
