import {
  bindMiniProgramIdentity,
  checkMiniProgramLogin,
  getAccessToken,
  isMpAutoLoginPaused,
  loginWithMiniProgram,
  persistLastAccount,
  saveAuthTokens,
} from './api'
import { getMiniProgramProvider, miniProgramLogin } from './platform'
import { invalidateDataCache } from './store'

export interface MiniProgramBoundPrompt {
  label: string
  friendCode: string
  loginTicket: string
}

let launchChecked = false
let launchPromptDismissed = false
let cachedBoundPrompt: MiniProgramBoundPrompt | null = null
let pendingBindTicket = ''
let probePromise: Promise<MiniProgramBoundPrompt | null> | null = null
let silentLoginPromise: Promise<boolean> | null = null

export function getCachedBoundPrompt(): MiniProgramBoundPrompt | null {
  return cachedBoundPrompt
}

export function getPendingBindTicket(): string {
  return pendingBindTicket
}

export function dismissLaunchBoundPrompt(): void {
  launchPromptDismissed = true
}

export function consumeLaunchBoundPromptSuccess(): void {
  cachedBoundPrompt = null
  pendingBindTicket = ''
  launchPromptDismissed = true
  launchChecked = true
  try {
    const app = typeof getApp === 'function' ? getApp<IAppOption>() : null
    if (app?.globalData) {
      app.globalData.pendingBindTicket = ''
      app.globalData.mpSilentChecked = true
    }
  } catch {
    // Safe to ignore during early bootstrap
  }
}

export function markLoggedOutSession(): void {
  cachedBoundPrompt = null
  pendingBindTicket = ''
  launchPromptDismissed = true
  launchChecked = true
  try {
    const app = typeof getApp === 'function' ? getApp<IAppOption>() : null
    if (app?.globalData) {
      app.globalData.mpSilentChecked = true
    }
  } catch {
    // Safe to ignore during early bootstrap
  }
}

export async function probeMiniProgramBoundOnLaunch(
  force = false,
): Promise<MiniProgramBoundPrompt | null> {
  if (getAccessToken()) {
    cachedBoundPrompt = null
    return null
  }
  if (!force && launchChecked && !probePromise) {
    return cachedBoundPrompt
  }
  if (probePromise) {
    return probePromise
  }

  probePromise = (async () => {
    try {
      const code = await miniProgramLogin()
      const provider = getMiniProgramProvider()
      const res = await checkMiniProgramLogin(provider, code)
      launchChecked = true

      if (getAccessToken()) {
        cachedBoundPrompt = null
        return null
      }

      if (!res.bound) {
        cachedBoundPrompt = null
        pendingBindTicket = res.bindTicket || ''
        try {
          const app = typeof getApp === 'function' ? getApp<IAppOption>() : null
          if (app?.globalData) {
            app.globalData.pendingBindTicket = pendingBindTicket
          }
        } catch {
          // Safe during onLaunch
        }
        return null
      }

      if (!res.loginTicket) {
        cachedBoundPrompt = null
        return null
      }

      pendingBindTicket = ''
      cachedBoundPrompt = {
        label: res.user.displayName || res.user.username || res.user.friendCode || '已绑定账号',
        friendCode: res.user.friendCode || '',
        loginTicket: res.loginTicket,
      }
      return cachedBoundPrompt
    } catch {
      launchChecked = true
      return cachedBoundPrompt
    } finally {
      probePromise = null
    }
  })()

  return probePromise
}

export async function getPendingLaunchBoundPrompt(): Promise<MiniProgramBoundPrompt | null> {
  if (getAccessToken() || launchPromptDismissed) {
    return null
  }
  const prompt = await probeMiniProgramBoundOnLaunch(false)
  if (getAccessToken() || launchPromptDismissed) {
    return null
  }
  return prompt
}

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
        consumeLaunchBoundPromptSuccess()
        invalidateDataCache()
        return true
      }
      if (!res.bound && res.bindTicket) {
        pendingBindTicket = res.bindTicket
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
  const app = typeof getApp === 'function' ? getApp<IAppOption>() : null
  const ticket = pendingBindTicket || app?.globalData?.pendingBindTicket || ''
  try {
    if (ticket) {
      await bindMiniProgramIdentity({ bindTicket: ticket })
      pendingBindTicket = ''
      if (app?.globalData) app.globalData.pendingBindTicket = ''
      return
    }
    const code = await miniProgramLogin()
    await bindMiniProgramIdentity({ provider: getMiniProgramProvider(), code })
  } catch {
    // Keep main-site login smooth even if backend migration/env is not yet enabled or 409 conflicts.
  }
}
