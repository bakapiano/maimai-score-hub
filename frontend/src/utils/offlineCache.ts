/**
 * Offline cache utility for storing API responses across localStorage + IndexedDB.
 *
 * - Small sync-needed keys (`profile`, `syncLatestSummary`, `offline_mode`) stay
 *   in `localStorage` so initial offline detection stays synchronous & flicker-free.
 * - Large caches (`syncLatest`, `musicList`, `musicAliases`) live in IndexedDB
 *   with seamless one-time migration from legacy `localStorage` keys (deleting
 *   the old key to free the 5 MB quota) and graceful fallback if IndexedDB is
 *   unavailable.
 */

import { idbGet, idbSet } from "./offlineIdb.ts";

const CACHE_PREFIX = "offline_cache_";

const KEYS = {
  profile: `${CACHE_PREFIX}profile`,
  syncLatest: `${CACHE_PREFIX}sync_latest`,
  syncLatestSummary: `${CACHE_PREFIX}sync_latest_summary`,
  musicList: `${CACHE_PREFIX}music_list`,
  musicAliases: `${CACHE_PREFIX}music_aliases`,
} as const;

function safeGet<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) {
      return null;
    }
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function safeSet(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (err) {
    console.warn("Failed to cache data", key, err);
  }
}

function safeRemove(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // localStorage may be unavailable in private mode.
  }
}

async function writeLargeCache(key: string, value: unknown): Promise<void> {
  const storedInIdb = await idbSet(key, value);
  if (storedInIdb) {
    // Free legacy localStorage quota once persisted in IndexedDB.
    safeRemove(key);
    return;
  }
  // Graceful degradation when IndexedDB is unavailable (e.g. restricted private mode).
  safeSet(key, value);
}

async function readLargeCache<T>(key: string): Promise<T | null> {
  const fromIdb = await idbGet<T>(key);
  if (fromIdb !== null) {
    safeRemove(key);
    return fromIdb;
  }

  // One-time seamless migration from legacy localStorage key.
  const legacy = safeGet<T>(key);
  if (legacy === null) {
    return null;
  }
  const migrated = await idbSet(key, legacy);
  if (migrated) {
    safeRemove(key);
  }
  return legacy;
}

// ── Profile cache (synchronous, small) ──

export type CachedProfile = {
  avatarUrl: string | null;
  username: string | null;
  friendCode?: string | null;
};

export function cacheProfile(profile: CachedProfile): void {
  safeSet(KEYS.profile, profile);
}

export function getCachedProfile(): CachedProfile | null {
  return safeGet<CachedProfile>(KEYS.profile);
}

// ── Sync/Latest cache (summary sync in localStorage, full payload async in IDB) ──

export type CachedSyncLatest = {
  id?: string;
  etag?: string | null;
  scores: unknown[];
  createdAt?: string;
  updatedAt?: string;
  lastMergedAt?: string;
  scoreUpdatedAt?: string;
  scoreVersion?: number;
  autoExportResult?: {
    divingFish?: { status: string; message?: string } | null;
    lxns?: { status: string; message?: string } | null;
  } | null;
};

export type CachedSyncLatestSummary = {
  id?: string;
  createdAt?: string;
  updatedAt?: string;
  lastMergedAt?: string;
  scoreUpdatedAt?: string;
  scoreVersion?: number;
  scoreCount: number;
  autoExportResult?: CachedSyncLatest["autoExportResult"];
};

export async function cacheSyncLatest(data: CachedSyncLatest): Promise<void> {
  safeSet(KEYS.syncLatestSummary, {
    id: data.id,
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
    lastMergedAt: data.lastMergedAt,
    scoreUpdatedAt: data.scoreUpdatedAt,
    scoreVersion: data.scoreVersion,
    scoreCount: Array.isArray(data.scores) ? data.scores.length : 0,
    autoExportResult: data.autoExportResult ?? null,
  } satisfies CachedSyncLatestSummary);
  await writeLargeCache(KEYS.syncLatest, data);
}

export async function getCachedSyncLatest(): Promise<CachedSyncLatest | null> {
  return readLargeCache<CachedSyncLatest>(KEYS.syncLatest);
}

export function getCachedSyncLatestSummary(): CachedSyncLatestSummary | null {
  return safeGet<CachedSyncLatestSummary>(KEYS.syncLatestSummary);
}

// ── Music list cache (async in IDB) ──

export type CachedMusicList<T = unknown> = {
  version: 1;
  cachedAt: string;
  items: T[];
};

export async function cacheMusicList<T>(items: T[]): Promise<void> {
  await writeLargeCache(KEYS.musicList, {
    version: 1,
    cachedAt: new Date().toISOString(),
    items,
  } satisfies CachedMusicList<T>);
}

export async function getCachedMusicList<T = unknown>(): Promise<T[] | null> {
  const cached = await readLargeCache<CachedMusicList<T> | T[]>(KEYS.musicList);
  if (Array.isArray(cached)) {
    return cached;
  }
  if (cached && Array.isArray(cached.items)) {
    return cached.items;
  }
  return null;
}

// ── Music aliases cache (async in IDB) ──

export type CachedMusicAliases<T = unknown> = {
  version: 1;
  cachedAt: string;
  items: T[];
};

export async function cacheMusicAliases<T>(items: T[]): Promise<void> {
  await writeLargeCache(KEYS.musicAliases, {
    version: 1,
    cachedAt: new Date().toISOString(),
    items,
  } satisfies CachedMusicAliases<T>);
}

export async function getCachedMusicAliases<T = unknown>(): Promise<T[] | null> {
  const cached = await readLargeCache<CachedMusicAliases<T> | T[]>(
    KEYS.musicAliases,
  );
  if (Array.isArray(cached)) {
    return cached;
  }
  if (cached && Array.isArray(cached.items)) {
    return cached.items;
  }
  return null;
}

// ── Offline mode flag (synchronous, small) ──

const OFFLINE_KEY = "offline_mode";

export function setOfflineMode(enabled: boolean): void {
  try {
    if (enabled) {
      localStorage.setItem(OFFLINE_KEY, "1");
    } else {
      localStorage.removeItem(OFFLINE_KEY);
    }
  } catch {
    // localStorage may be unavailable in private mode.
  }
}

export function isOfflineMode(): boolean {
  try {
    return localStorage.getItem(OFFLINE_KEY) === "1";
  } catch {
    return false;
  }
}

export function hasOfflineData(): boolean {
  return getCachedProfile() !== null || getCachedSyncLatestSummary() !== null;
}
