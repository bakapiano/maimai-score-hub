import { ICONS } from '../../utils/icons'
import { applyNavigationBarTheme, resolveThemeClass } from '../../utils/theme'

Page({
  data: {
    themeClass: '',
    isDark: false,
    icons: ICONS,
    userGroupQr: 'https://cdn.maiscorehub.bakapiano.com/community/user-group-qr.jpg',
    devGroupQr: 'https://cdn.maiscorehub.bakapiano.com/community/developer-group-qr.jpg',
  },

  onShow() {
    const tc = resolveThemeClass()
    this.setData({ themeClass: tc, isDark: tc === 'theme-dark' })
    applyNavigationBarTheme()
  },

  onCopy(e: WechatMiniprogram.BaseEvent) {
    const label = e.currentTarget.dataset.label as string
    const value = e.currentTarget.dataset.value as string
    wx.setClipboardData({
      data: value,
      success: () => wx.showToast({ title: `${label}已复制`, icon: 'success' }),
    })
  },

  onPreviewQr(e: WechatMiniprogram.BaseEvent) {
    const url = e.currentTarget.dataset.url as string
    if (!url) return
    wx.previewImage({ urls: [url], current: url })
  },
})
