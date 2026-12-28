import { STORAGE_KEYS } from './config'

export type ThemePref = 'light' | 'dark' | 'auto'

export function getThemePref(): ThemePref {
  const raw = wx.getStorageSync(STORAGE_KEYS.THEME_PREF)
  if (raw === 'light' || raw === 'dark' || raw === 'auto') {
    return raw
  }
  return 'auto'
}

export function setThemePref(pref: ThemePref): void {
  wx.setStorageSync(STORAGE_KEYS.THEME_PREF, pref)
}

export function resolveThemeClass(pref?: ThemePref): string {
  const p = pref ?? getThemePref()
  if (p === 'dark') return 'theme-dark'
  if (p === 'light') return 'theme-light'
  return ''
}

export function applyNavigationBarTheme(pref?: ThemePref): void {
  const p = pref ?? getThemePref()
  if (p === 'auto') return
  const isDark = p === 'dark'
  try {
    wx.setNavigationBarColor({
      frontColor: isDark ? '#ffffff' : '#000000',
      backgroundColor: isDark ? '#1a1b1e' : '#ffffff',
      animation: { duration: 150, timingFunc: 'easeIn' },
    })
  } catch {
    // Ignore on platforms/pages that disallow dynamic navigation bar color
  }
  try {
    wx.setTabBarStyle({
      color: isDark ? '#909296' : '#868e96',
      selectedColor: isDark ? '#4dabf7' : '#228be6',
      backgroundColor: isDark ? '#1a1b1e' : '#ffffff',
      borderStyle: isDark ? 'white' : 'black',
    })
  } catch {
    // Non-tab pages ignore setTabBarStyle
  }
}
