import {
  bindMiniProgramIdentity,
  getAccessToken,
  isMpAutoLoginPaused,
  loginWithMiniProgram,
  persistLastAccount,
  saveAuthTokens,
} from './api'
import { getMiniProgramProvider, miniProgramLogin } from './platform'
import { invalidateDataCache } from './store'

let silentLoginPromise: Promise<boolean> | null = null

export async function trySilentMiniProgramLogin(): Promise<boolean> {
  const app = getApp<IAppOption>()
  if (getAccessToken() || isMpAutoLoginPaused() || app.globalData.mpSilentChecked) {
    return false
  }
  if (silentLoginPromise) {
    return silentLoginPromise
  }

  silentLoginPromise = (async () => {
    app.globalData.mpSilentChecked = true
    try {
      const code = await miniProgramLogin()
      const provider = getMiniProgramProvider()
      const res = await loginWithMiniProgram(provider, code)
      if (res.bound && res.token) {
        saveAuthTokens(res.token, res.refreshToken)
        persistLastAccount(res.user)
        app.globalData.pendingBindTicket = ''
        invalidateDataCache()
        return true
      }
      if (!res.bound && res.bindTicket) {
        app.globalData.pendingBindTicket = res.bindTicket
      }
      return false
    } catch {
      return false
    } finally {
      silentLoginPromise = null
    }
  })()

  return silentLoginPromise
}

export async function autoBindCurrentMiniProgramAfterLogin(): Promise<void> {
  if (!getAccessToken()) return
  const app = getApp<IAppOption>()
  const ticket = app.globalData.pendingBindTicket
  try {
    if (ticket) {
      await bindMiniProgramIdentity({ bindTicket: ticket })
      app.globalData.pendingBindTicket = ''
      return
    }
    const code = await miniProgramLogin()
    await bindMiniProgramIdentity({ provider: getMiniProgramProvider(), code })
  } catch {
    // Keep main-site login smooth even if backend migration/env is not yet enabled or 409 conflicts.
  }
}
