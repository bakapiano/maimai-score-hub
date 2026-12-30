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
import { normalizeMaimaiImgUrl, STORAGE_KEYS } from './config'
import { EnrichedScoreItem, LatestSyncData, MusicRow, UserProfile } from './types'

export interface NavProfileSummary {
  isAuthenticated: boolean
  username: string
  avatarUrl: string
}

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

function buildNavProfileFromUser(profile: UserProfile | null | undefined): NavProfileSummary {
  const raw = profile?.profile
  const username =
    (raw?.username as string) ||
    (raw?.playerName as string) ||
    profile?.username ||
    profile?.friendCode ||
    '玩家'
  const avatarUrl = normalizeMaimaiImgUrl(raw?.avatarUrl as string | null)
  return {
    isAuthenticated: true,
    username,
    avatarUrl,
  }
}

export function extractNavProfile(snap?: AppDataSnapshot | null): NavProfileSummary {
  const activeSnap = snap !== undefined ? snap : cachedSnapshot
  if (activeSnap) {
    if (!activeSnap.isAuthenticated) {
      return { isAuthenticated: false, username: '未登录', avatarUrl: '' }
    }
    return buildNavProfileFromUser(activeSnap.profile)
  }
  if (!getAccessToken()) {
    return { isAuthenticated: false, username: '未登录', avatarUrl: '' }
  }
  try {
    const stored = wx.getStorageSync(STORAGE_KEYS.USER_PROFILE) as UserProfile | null
    if (stored && typeof stored === 'object') {
      return buildNavProfileFromUser(stored)
    }
  } catch {
    // Ignore storage read errors
  }
  return { isAuthenticated: true, username: '玩家', avatarUrl: '' }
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
