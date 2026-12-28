/**
 * Cross-platform mini program API shims (WeChat + QQ).
 *
 * Notice: scripts/build-targets.cjs rewrites bare `wx.` and `typeof wx`
 * tokens to `qq.` / `typeof qq` when emitting `dist/qq/`.
 */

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
