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
