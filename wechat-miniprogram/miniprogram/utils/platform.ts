/**
 * Cross-platform mini program API shims (WeChat + QQ).
 *
 * Notice: scripts/build-targets.cjs rewrites bare `wx.` and `typeof wx`
 * tokens to `qq.` / `typeof qq` when emitting `dist/qq/`.
 */

export type MiniProgramProvider = 'wechat' | 'qq'

/**
 * Replaced at build time by scripts/build-targets.cjs with 'wechat' or 'qq'.
 */
const BUILD_PROVIDER: string = '__MSH_MP_PROVIDER__'

export function getMiniProgramProvider(): MiniProgramProvider {
  return BUILD_PROVIDER === 'qq' ? 'qq' : 'wechat'
}

export function getMiniProgramProviderLabel(): string {
  return getMiniProgramProvider() === 'qq' ? 'QQ' : '微信'
}

export interface NavBarMetrics {
  statusBarHeight: number
  navBarHeight: number
  totalHeight: number
  capsuleHeight: number
  rightSafeWidth: number
}

const DEFAULT_NAV_METRICS: NavBarMetrics = {
  statusBarHeight: 44,
  navBarHeight: 44,
  totalHeight: 88,
  capsuleHeight: 32,
  rightSafeWidth: 100,
}

let cachedNavMetrics: NavBarMetrics | null = null

export function getNavBarMetrics(): NavBarMetrics {
  if (cachedNavMetrics) return cachedNavMetrics

  let statusBarHeight = DEFAULT_NAV_METRICS.statusBarHeight
  let windowWidth = 375
  const wxAny = wx as unknown as Record<string, unknown>

  try {
    if (typeof wxAny.getWindowInfo === 'function') {
      const info = (wxAny.getWindowInfo as () => { statusBarHeight?: number; windowWidth?: number })()
      if (info && typeof info.statusBarHeight === 'number' && info.statusBarHeight >= 0) {
        statusBarHeight = Math.round(info.statusBarHeight)
      }
      if (info && typeof info.windowWidth === 'number' && info.windowWidth > 0) {
        windowWidth = Math.round(info.windowWidth)
      }
    } else if (typeof wxAny.getSystemInfoSync === 'function') {
      const info = (wxAny.getSystemInfoSync as () => { statusBarHeight?: number; windowWidth?: number })()
      if (info && typeof info.statusBarHeight === 'number' && info.statusBarHeight >= 0) {
        statusBarHeight = Math.round(info.statusBarHeight)
      }
      if (info && typeof info.windowWidth === 'number' && info.windowWidth > 0) {
        windowWidth = Math.round(info.windowWidth)
      }
    }
  } catch {
    // Fallback to safe iPhone defaults
  }

  let navBarHeight = DEFAULT_NAV_METRICS.navBarHeight
  let capsuleHeight = DEFAULT_NAV_METRICS.capsuleHeight
  let rightSafeWidth = DEFAULT_NAV_METRICS.rightSafeWidth

  try {
    if (typeof wxAny.getMenuButtonBoundingClientRect === 'function') {
      const rect = (
        wxAny.getMenuButtonBoundingClientRect as () => {
          top?: number
          height?: number
          left?: number
          width?: number
        }
      )()
      if (rect && typeof rect.height === 'number' && rect.height > 0 && typeof rect.top === 'number' && rect.top > 0) {
        const gap = Math.max(4, Math.round(rect.top - statusBarHeight))
        capsuleHeight = Math.round(rect.height)
        navBarHeight = Math.max(40, capsuleHeight + gap * 2)
        if (typeof rect.left === 'number' && rect.left > 0 && windowWidth > rect.left) {
          rightSafeWidth = Math.max(96, Math.round(windowWidth - rect.left + 8))
        }
      }
    }
  } catch {
    // Fallback to safe capsule defaults
  }

  cachedNavMetrics = {
    statusBarHeight,
    navBarHeight,
    totalHeight: statusBarHeight + navBarHeight,
    capsuleHeight,
    rightSafeWidth,
  }
  return cachedNavMetrics
}

export function miniProgramLogin(timeoutMs = 10000): Promise<string> {
  return new Promise((resolve, reject) => {
    wx.login({
      timeout: timeoutMs,
      success: (res) => {
        if (res && res.code) {
          resolve(res.code)
          return
        }
        reject(new Error('未获取到登录凭证'))
      },
      fail: (err) => {
        reject(new Error(err?.errMsg || '登录凭证获取失败'))
      },
    })
  })
}

export function chooseSingleImage(
  sourceType: Array<'album' | 'camera'> = ['album', 'camera'],
): Promise<string | null> {
  return new Promise((resolve) => {
    const wxAny = wx as unknown as Record<string, unknown>
    if (typeof wxAny.chooseMedia === 'function') {
      wx.chooseMedia({
        count: 1,
        mediaType: ['image'],
        sourceType,
        success: (res) => {
          resolve(res.tempFiles && res.tempFiles[0] ? res.tempFiles[0].tempFilePath : null)
        },
        fail: () => resolve(null),
      })
      return
    }
    if (typeof wxAny.chooseImage === 'function') {
      ;(wxAny.chooseImage as (opts: {
        count: number
        sourceType: Array<'album' | 'camera'>
        success: (res: { tempFilePaths?: string[] }) => void
        fail: () => void
      }) => void)({
        count: 1,
        sourceType,
        success: (res) => {
          resolve(res.tempFilePaths && res.tempFilePaths[0] ? res.tempFilePaths[0] : null)
        },
        fail: () => resolve(null),
      })
      return
    }
    resolve(null)
  })
}
