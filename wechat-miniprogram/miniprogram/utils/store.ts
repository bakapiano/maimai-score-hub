import {
  fetchLatestSync,
  fetchMusicAliasesMap,
  fetchMusicCatalogMap,
  fetchMyProfile,
  getAccessToken,
} from './api'
import {
  buildB50Summary,
  B50Summary,
  enrichScores,
} from './b50'
import { STORAGE_KEYS } from './config'
import { EnrichedScoreItem, LatestSyncData, MusicRow, UserProfile } from './types'

export interface AppDataSnapshot {
  revision: number
  isAuthenticated: boolean
  profile: UserProfile | null
  sync: LatestSyncData | null
  musicMap: Record<string, MusicRow>
  aliasMap: Record<string, string[]>
  enrichedScores: EnrichedScoreItem[]
  b50: B50Summary
}

let cachedSnapshot: AppDataSnapshot | null = null
let snapshotRevision = 0

export function getSnapshotRevision(): number {
  return snapshotRevision
}

export function invalidateDataCache(): void {
  cachedSnapshot = null
  snapshotRevision += 1
}

export function getCachedSnapshot(): AppDataSnapshot | null {
  return cachedSnapshot
}

export async function loadAppData(force = false): Promise<AppDataSnapshot> {
  if (!force && cachedSnapshot) {
    return cachedSnapshot
  }

  const token = getAccessToken()
  if (!token) {
    const [musicMap, aliasMap] = await Promise.all([
      fetchMusicCatalogMap(false).catch(() => ({} as Record<string, MusicRow>)),
      fetchMusicAliasesMap().catch(() => ({} as Record<string, string[]>)),
    ])
    snapshotRevision += 1
    cachedSnapshot = {
      revision: snapshotRevision,
      isAuthenticated: false,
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
  snapshotRevision += 1
  cachedSnapshot = {
    revision: snapshotRevision,
    isAuthenticated: !!profile || !!sync,
    profile,
    sync,
    musicMap,
    aliasMap,
    enrichedScores,
    b50: buildB50Summary(enrichedScores),
  }
  return cachedSnapshot
}
