export const DEFAULT_API_BASE_URL = 'https://api.maiscorehub.bakapiano.com/api/v1'
export const DEFAULT_CDN_BASE_URL = 'https://cdn.maiscorehub.bakapiano.com'
export const DEFAULT_WEB_ORIGIN = 'https://maiscorehub.bakapiano.com'

export const STORAGE_KEYS = {
  ACCESS_TOKEN: 'msh_access_token',
  REFRESH_TOKEN: 'msh_refresh_token',
  USER_PROFILE: 'msh_user_profile',
  LATEST_SYNC: 'msh_latest_sync',
  MUSIC_CATALOG: 'msh_music_catalog_v3',
  MUSIC_CATALOG_AT: 'msh_music_catalog_at_v3',
  MUSIC_ALIASES: 'msh_music_aliases_v1',
  API_BASE_URL: 'msh_api_base_url',
  LAST_FRIEND_CODE: 'msh_last_friend_code',
  LAST_USERNAME: 'msh_last_username',
  THEME_PREF: 'msh_theme_pref',
  HISTORY_SETTINGS: 'msh_history_settings_v1',
  VERSION_FILTER: 'msh_version_filter_v1',
  MP_AUTO_LOGIN_PAUSED: 'msh_mp_auto_login_paused',
} as const

export function getApiBaseUrl(): string {
  const custom = wx.getStorageSync(STORAGE_KEYS.API_BASE_URL)
  if (typeof custom === 'string' && custom.trim().startsWith('http')) {
    return custom.trim().replace(/\/+$/, '')
  }
  return DEFAULT_API_BASE_URL
}

export function setApiBaseUrl(url: string): void {
  const normalized = url.trim().replace(/\/+$/, '')
  if (!normalized || normalized === DEFAULT_API_BASE_URL) {
    wx.removeStorageSync(STORAGE_KEYS.API_BASE_URL)
    return
  }
  wx.setStorageSync(STORAGE_KEYS.API_BASE_URL, normalized)
}

export function getCoverUrl(musicId: string | number): string {
  return `${DEFAULT_CDN_BASE_URL}/api/v1/catalog/covers/${encodeURIComponent(
    String(musicId),
  )}?size=thumb&format=png`
}

const MAIMAI_IMG_PREFIX = 'https://maimai.wahlap.com/maimai-mobile/img/'

export function normalizeMaimaiImgUrl(url?: string | null): string {
  if (!url) return ''
  if (url.startsWith(MAIMAI_IMG_PREFIX)) {
    return `${DEFAULT_CDN_BASE_URL}${url.replace(MAIMAI_IMG_PREFIX, '/maimai-mobile/img/')}`
  }
  if (url.startsWith('/maimai-mobile/img/')) {
    return `${DEFAULT_CDN_BASE_URL}${url}`
  }
  return url
}
