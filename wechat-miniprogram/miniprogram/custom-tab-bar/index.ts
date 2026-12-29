import { resolveIsDark } from '../utils/theme'

const TAB_PATHS = [
  '/pages/sync/index',
  '/pages/scores/index',
  '/pages/settings/index',
]

Component({
  data: {
    selected: 0,
    hidden: false,
    isDark: resolveIsDark(),
  },

  lifetimes: {
    attached(this: WechatMiniprogram.Component.TrivialInstance) {
      const nextDark = resolveIsDark()
      if (this.data.isDark !== nextDark) {
        this.setData({ isDark: nextDark })
      }
    },
  },

  methods: {
    onSwitchTab(this: WechatMiniprogram.Component.TrivialInstance, e: WechatMiniprogram.BaseEvent) {
      const idx = Number(e.currentTarget.dataset.index)
      if (idx === this.data.selected) return
      const url = TAB_PATHS[idx]
      if (!url) return
      wx.switchTab({ url })
    },
  },
})
