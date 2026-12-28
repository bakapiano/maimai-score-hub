function setCurrentTabBarHidden(hidden: boolean): void {
  try {
    const pages = typeof getCurrentPages === 'function' ? getCurrentPages() : []
    const cur = pages && pages.length ? pages[pages.length - 1] : null
    const tb = cur && typeof cur.getTabBar === 'function' ? cur.getTabBar() : null
    if (tb && typeof tb.setData === 'function') {
      tb.setData({ hidden })
    }
  } catch {
    // Non-tab pages or runtimes without getTabBar safely ignore
  }
}

Component({
  properties: {
    visible: {
      type: Boolean,
      value: false,
    },
    placement: {
      type: String,
      value: 'bottom',
    },
    zIndex: {
      type: Number,
      value: 1100,
    },
  },

  observers: {
    visible(val: boolean) {
      setCurrentTabBarHidden(Boolean(val))
    },
  },

  lifetimes: {
    detached() {
      setCurrentTabBarHidden(false)
    },
  },

  methods: {
    onMaskTap(this: WechatMiniprogram.Component.TrivialInstance) {
      this.triggerEvent('visible-change', { visible: false })
    },
    noop() {
      // Absorb inner taps & backdrop touchmove so underlying scroll stays locked
    },
  },
})
