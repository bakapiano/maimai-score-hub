import { formatFriendRequestSentAt } from '../../utils/errorMessages'
import { ICONS } from '../../utils/icons'

const FRIEND_REQUEST_WAIT_SECONDS = 5 * 60
const VERIFY_COOLDOWN_SECONDS = 5

function getRemainingSeconds(iso: string): number {
  const sentAt = new Date(iso).getTime()
  if (!Number.isFinite(sentAt)) return 0
  return Math.max(
    0,
    Math.ceil((sentAt + FRIEND_REQUEST_WAIT_SECONDS * 1000 - Date.now()) / 1000),
  )
}

Component({
  options: {
    addGlobalClass: true,
  },
  properties: {
    mode: {
      type: String,
      value: 'bot_sends_request',
    },
    stage: {
      type: String,
      value: '',
    },
    friendRequestSentAt: {
      type: String,
      value: '',
    },
    createdAt: {
      type: String,
      value: '',
    },
    botFriendCode: {
      type: String,
      value: '',
    },
    disabled: {
      type: Boolean,
      value: false,
    },
    verifying: {
      type: Boolean,
      value: false,
    },
    showCancel: {
      type: Boolean,
      value: false,
    },
    themeClass: {
      type: String,
      value: '',
    },
  },
  data: {
    icons: { infoCircleBlue: ICONS.infoCircleBlue },
    sentAtText: '',
    createdAtText: '',
    timeLeft: 0,
    remainingPercent: 0,
    cooldownSeconds: 0,
  },
  lifetimes: {
    attached() {
      this._syncCountdown(this.data.friendRequestSentAt)
      this._syncCreatedAt(this.data.createdAt)
    },
    detached() {
      this._clearTimers()
    },
  },
  observers: {
    friendRequestSentAt(val: string) {
      this._syncCountdown(val)
    },
    createdAt(val: string) {
      this._syncCreatedAt(val)
    },
  },
  methods: {
    _clearTimers() {
      const self = this as unknown as {
        _waitTimer?: number | null
        _cooldownTimer?: number | null
      }
      if (self._waitTimer != null) {
        clearInterval(self._waitTimer)
        self._waitTimer = null
      }
      if (self._cooldownTimer != null) {
        clearTimeout(self._cooldownTimer)
        self._cooldownTimer = null
      }
    },
    _syncCreatedAt(val: string) {
      this.setData({
        createdAtText: val ? formatFriendRequestSentAt(val) : '',
      })
    },
    _syncCountdown(val: string) {
      const self = this as unknown as { _waitTimer?: number | null }
      if (self._waitTimer != null) {
        clearInterval(self._waitTimer)
        self._waitTimer = null
      }
      if (!val) {
        this.setData({ sentAtText: '', timeLeft: 0, remainingPercent: 0 })
        return
      }
      const update = () => {
        const left = getRemainingSeconds(val)
        const pct = Math.min(100, Math.max(0, (left / FRIEND_REQUEST_WAIT_SECONDS) * 100))
        this.setData({
          sentAtText: formatFriendRequestSentAt(val),
          timeLeft: left,
          remainingPercent: pct,
        })
      }
      update()
      self._waitTimer = setInterval(update, 500) as unknown as number
    },
    _startCooldown() {
      const self = this as unknown as { _cooldownTimer?: number | null }
      if (self._cooldownTimer != null) {
        clearTimeout(self._cooldownTimer)
        self._cooldownTimer = null
      }
      this.setData({ cooldownSeconds: VERIFY_COOLDOWN_SECONDS })
      const tick = () => {
        const next = Math.max(0, this.data.cooldownSeconds - 1)
        this.setData({ cooldownSeconds: next })
        if (next > 0) {
          self._cooldownTimer = setTimeout(tick, 1000) as unknown as number
        } else {
          self._cooldownTimer = null
        }
      }
      self._cooldownTimer = setTimeout(tick, 1000) as unknown as number
    },
    onTapVerify() {
      const { mode, stage, disabled, verifying, cooldownSeconds } = this.data
      if (disabled || verifying || cooldownSeconds > 0) return
      if (mode === 'user_sends_request' && stage === 'accept_request') return
      this._startCooldown()
      this.triggerEvent('verify')
    },
    onTapCopyBotCode() {
      const code = this.data.botFriendCode
      if (!code) return
      wx.setClipboardData({
        data: code,
        success: () => {
          wx.showToast({ title: '好友码已复制', icon: 'success' })
        },
        fail: () => {
          wx.showToast({ title: '请手动复制 Bot 好友码', icon: 'none' })
        },
      })
    },
    onTapCancel() {
      this.triggerEvent('cancel')
    },
  },
})
