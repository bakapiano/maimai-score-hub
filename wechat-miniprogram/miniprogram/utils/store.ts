import {
  fetchLatestSync,
  fetchMusicAliasesMap,
  fetchMusicCatalogMap,
  fetchMyProfile,
  getAccessToken,
  isDemoMode,
} from './api'
import {
  buildB50Summary,
  buildDemoSyncFromCatalog,
  B50Summary,
  createDemoBundle,
  enrichScores,
} from './b50'
import { STORAGE_KEYS } from './config'
import { EnrichedScoreItem, LatestSyncData, MusicRow, UserProfile } from './types'

export interface AppDataSnapshot {
  isAuthenticated: boolean
  isDemo: boolean
  profile: UserProfile | null
  sync: LatestSyncData | null
  musicMap: Record<string, MusicRow>
  aliasMap: Record<string, string[]>
  enrichedScores: EnrichedScoreItem[]
  b50: B50Summary
}

let cachedSnapshot: AppDataSnapshot | null = null

export function invalidateDataCache(): void {
  cachedSnapshot = null
}

export function getCachedSnapshot(): AppDataSnapshot | null {
  return cachedSnapshot
}

export async function loadAppData(force = false): Promise<AppDataSnapshot> {
  if (!force && cachedSnapshot) {
    return cachedSnapshot
  }

  if (isDemoMode()) {
    const demo = createDemoBundle()
    const [realCatalog, realAliases] = await Promise.all([
      fetchMusicCatalogMap(false).catch(() => ({} as Record<string, MusicRow>)),
      fetchMusicAliasesMap().catch(() => ({} as Record<string, string[]>)),
    ])
    const musicMap = Object.keys(realCatalog).length > 50 ? realCatalog : demo.musicMap
    const sync =
      Object.keys(realCatalog).length > 50
        ? buildDemoSyncFromCatalog(realCatalog)
        : demo.sync
    const enrichedScores = enrichScores(sync.scores || [], musicMap)
    const b50 = buildB50Summary(enrichedScores)
    const profile: UserProfile = {
      ...demo.profile,
      profile: {
        ...demo.profile.profile,
        rating: b50.totalSum > 0 ? b50.totalSum : demo.profile.profile?.rating ?? 15642,
      },
    }
    cachedSnapshot = {
      isAuthenticated: true,
      isDemo: true,
      profile,
      sync,
      musicMap,
      aliasMap: realAliases,
      enrichedScores,
      b50,
    }
    return cachedSnapshot
  }

  const token = getAccessToken()
  if (!token) {
    const [musicMap, aliasMap] = await Promise.all([
      fetchMusicCatalogMap(false).catch(() => ({} as Record<string, MusicRow>)),
      fetchMusicAliasesMap().catch(() => ({} as Record<string, string[]>)),
    ])
    cachedSnapshot = {
      isAuthenticated: false,
      isDemo: false,
      profile: null,
      sync: null,
      musicMap,
      aliasMap,
      enrichedScores: [],
      b50: {
        newTop: [],
        oldTop: [],
        newSum: 0,
        oldSum: 0,
        totalSum: 0,
        newMax: null,
        newMin: null,
        oldMax: null,
        oldMin: null,
      },
    }
    return cachedSnapshot
  }

  const [profile, sync, musicMap, aliasMap] = await Promise.all([
    fetchMyProfile().catch(() => {
      const fallback = wx.getStorageSync(STORAGE_KEYS.USER_PROFILE)
      return (fallback && typeof fallback === 'object' ? fallback : null) as UserProfile | null
    }),
    fetchLatestSync().catch(() => {
      const fallback = wx.getStorageSync(STORAGE_KEYS.LATEST_SYNC)
      return (fallback && typeof fallback === 'object' ? fallback : null) as LatestSyncData | null
    }),
    fetchMusicCatalogMap(false).catch(() => ({} as Record<string, MusicRow>)),
    fetchMusicAliasesMap().catch(() => ({} as Record<string, string[]>)),
  ])

  const enrichedScores = enrichScores(sync?.scores || [], musicMap)
  cachedSnapshot = {
    isAuthenticated: !!profile || !!sync,
    isDemo: false,
    profile,
    sync,
    musicMap,
    aliasMap,
    enrichedScores,
    b50: buildB50Summary(enrichedScores),
  }
  return cachedSnapshot
}
