import { STORAGE_KEYS } from './config'

export type ThemePref = 'light' | 'dark' | 'auto'

const lastNavThemeByRoute = new Map<string, boolean>()

export function getThemePref(): ThemePref {
  const raw = wx.getStorageSync(STORAGE_KEYS.THEME_PREF)
  if (raw === 'light' || raw === 'dark' || raw === 'auto') {
    return raw
  }
  return 'auto'
}

export function setThemePref(pref: ThemePref): void {
  wx.setStorageSync(STORAGE_KEYS.THEME_PREF, pref)
  lastNavThemeByRoute.clear()
}

export function resolveThemeClass(pref?: ThemePref): string {
  const p = pref ?? getThemePref()
  if (p === 'dark') return 'theme-dark'
  if (p === 'light') return 'theme-light'
  return ''
}

export function resolveIsDark(pref?: ThemePref): boolean {
  const p = pref ?? getThemePref()
  if (p === 'dark') return true
  if (p === 'light') return false
  try {
    const getBase = (wx as unknown as { getAppBaseInfo?: () => { theme?: string } }).getAppBaseInfo
    if (typeof getBase === 'function') {
      return getBase()?.theme === 'dark'
    }
    const sys = wx.getSystemInfoSync?.()
    return sys?.theme === 'dark'
  } catch {
    return false
  }
}

export function applyNavigationBarTheme(pref?: ThemePref): void {
  const p = pref ?? getThemePref()
  if (p === 'auto') return
  const isDark = p === 'dark'
  let route = '__default__'
  try {
    const pages = typeof getCurrentPages === 'function' ? getCurrentPages() : []
    const cur = pages && pages.length ? pages[pages.length - 1] : null
    if (cur?.route) route = cur.route
  } catch {
    // ignore
  }
  if (lastNavThemeByRoute.get(route) === isDark) {
    return
  }
  try {
    wx.setNavigationBarColor({
      frontColor: isDark ? '#ffffff' : '#000000',
      backgroundColor: isDark ? '#1a1b1e' : '#ffffff',
      animation: { duration: 0, timingFunc: 'linear' },
    })
    lastNavThemeByRoute.set(route, isDark)
  } catch {
    // Ignore on platforms/pages that disallow dynamic navigation bar color
  }
}

export function syncCustomTabBar(
  page: { getTabBar?: () => WechatMiniprogram.Component.TrivialInstance | undefined },
  selected: number,
  isDark: boolean,
): void {
  const tb = typeof page.getTabBar === 'function' ? page.getTabBar() : null
  if (!tb || typeof tb.setData !== 'function') return
  const patch: Record<string, unknown> = {}
  const d = (tb.data || {}) as { selected?: number; hidden?: boolean; isDark?: boolean }
  if (d.selected !== selected) patch.selected = selected
  if (d.hidden !== false) patch.hidden = false
  if (d.isDark !== isDark) patch.isDark = isDark
  if (Object.keys(patch).length > 0) {
    tb.setData(patch)
  }
}
