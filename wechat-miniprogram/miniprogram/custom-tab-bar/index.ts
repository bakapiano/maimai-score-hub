import { ICONS } from '../utils/icons'
import { resolveThemeClass } from '../utils/theme'

const TAB_PATHS = [
  '/pages/sync/index',
  '/pages/scores/index',
  '/pages/settings/index',
]

Component({
  data: {
    selected: 0,
    hidden: false,
    isDark: false,
    icons: ICONS,
  },

  lifetimes: {
    attached(this: WechatMiniprogram.Component.TrivialInstance) {
      const tc = resolveThemeClass()
      this.setData({ isDark: tc === 'theme-dark' })
    },
  },

  methods: {
    onSwitchTab(e: WechatMiniprogram.BaseEvent) {
      const idx = Number(e.currentTarget.dataset.index)
      const url = TAB_PATHS[idx]
      if (!url) return
      wx.switchTab({ url })
    },
  },
})
