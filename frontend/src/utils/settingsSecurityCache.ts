import type {
  AuthSessionSummary,
  PasskeySummary,
} from "@maimai-score-hub/shared";

import { decodeJwtPayload } from "./jwtPayload.ts";

const PASSKEYS_STORAGE_KEY = "msh_cache_passkeys_v1";
const SESSIONS_STORAGE_KEY = "msh_cache_sessions_v1";

export const SETTINGS_SECURITY_HOVER_TTL_MS = 30_000;
export const SETTINGS_SECURITY_IDLE_TTL_MS = 5 * 60 * 1000;

type ScopedCacheEntry<T> = {
  scope: string;
  updatedAt: number;
  items: T[];
};

const passkeysMemoryCache = new Map<string, ScopedCacheEntry<PasskeySummary>>();
const sessionsMemoryCache = new Map<
  string,
  ScopedCacheEntry<AuthSessionSummary>
>();

function hashFallbackScope(raw: string): string {
  // FNV-1a 32-bit hash so raw tokens are never stored in localStorage.
  let hash = 0x811c9dc5;
  for (let i = 0; i < raw.length; i += 1) {
    hash ^= raw.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `tok:${(hash >>> 0).toString(16)}`;
}

export function resolveAccountCacheScope(token: string): string {
  const payload = decodeJwtPayload(token);
  if (payload?.sub) {
    return `sub:${payload.sub}`;
  }
  if (payload?.friendCode) {
    return `fc:${payload.friendCode}`;
  }
  return hashFallbackScope(token);
}

function readPersistedEntry<T>(
  storageKey: string,
  expectedScope: string,
): ScopedCacheEntry<T> | null {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as Partial<ScopedCacheEntry<T>> | null;
    if (
      !parsed ||
      parsed.scope !== expectedScope ||
      typeof parsed.updatedAt !== "number" ||
      !Array.isArray(parsed.items)
    ) {
      return null;
    }
    return {
      scope: parsed.scope,
      updatedAt: parsed.updatedAt,
      items: parsed.items,
    };
  } catch {
    return null;
  }
}

function writePersistedEntry<T>(
  storageKey: string,
  entry: ScopedCacheEntry<T>,
): void {
  try {
    localStorage.setItem(storageKey, JSON.stringify(entry));
  } catch {
    // Ignore quota or private-mode errors; memory cache still works.
  }
}

function removePersistedEntry(storageKey: string): void {
  try {
    localStorage.removeItem(storageKey);
  } catch {
    // localStorage may be unavailable.
  }
}

function readScopedEntry<T>(
  memoryCache: Map<string, ScopedCacheEntry<T>>,
  storageKey: string,
  token: string,
): ScopedCacheEntry<T> | null {
  const scope = resolveAccountCacheScope(token);
  const inMemory = memoryCache.get(scope);
  if (inMemory) {
    return inMemory;
  }
  const persisted = readPersistedEntry<T>(storageKey, scope);
  if (persisted) {
    memoryCache.set(scope, persisted);
    return persisted;
  }
  return null;
}

function writeScopedEntry<T>(
  memoryCache: Map<string, ScopedCacheEntry<T>>,
  storageKey: string,
  token: string,
  items: T[],
  nowMs = Date.now(),
): void {
  const scope = resolveAccountCacheScope(token);
  const entry: ScopedCacheEntry<T> = {
    scope,
    updatedAt: nowMs,
    items,
  };
  memoryCache.set(scope, entry);
  writePersistedEntry(storageKey, entry);
}

export function readCachedPasskeys(token: string): PasskeySummary[] | null {
  return (
    readScopedEntry(passkeysMemoryCache, PASSKEYS_STORAGE_KEY, token)?.items ??
    null
  );
}

export function writeCachedPasskeys(
  token: string,
  items: PasskeySummary[],
  nowMs = Date.now(),
): void {
  writeScopedEntry(
    passkeysMemoryCache,
    PASSKEYS_STORAGE_KEY,
    token,
    items,
    nowMs,
  );
}

export function isPasskeysCacheFresh(
  token: string,
  ttlMs: number,
  nowMs = Date.now(),
): boolean {
  const entry = readScopedEntry(
    passkeysMemoryCache,
    PASSKEYS_STORAGE_KEY,
    token,
  );
  return entry !== null && nowMs - entry.updatedAt < ttlMs;
}

export function readCachedSessions(token: string): AuthSessionSummary[] | null {
  return (
    readScopedEntry(sessionsMemoryCache, SESSIONS_STORAGE_KEY, token)?.items ??
    null
  );
}

export function writeCachedSessions(
  token: string,
  items: AuthSessionSummary[],
  nowMs = Date.now(),
): void {
  writeScopedEntry(
    sessionsMemoryCache,
    SESSIONS_STORAGE_KEY,
    token,
    items,
    nowMs,
  );
}

export function isSessionsCacheFresh(
  token: string,
  ttlMs: number,
  nowMs = Date.now(),
): boolean {
  const entry = readScopedEntry(
    sessionsMemoryCache,
    SESSIONS_STORAGE_KEY,
    token,
  );
  return entry !== null && nowMs - entry.updatedAt < ttlMs;
}

export function clearSettingsSecurityCache(): void {
  passkeysMemoryCache.clear();
  sessionsMemoryCache.clear();
  removePersistedEntry(PASSKEYS_STORAGE_KEY);
  removePersistedEntry(SESSIONS_STORAGE_KEY);
}

export function __resetSettingsSecurityMemoryCacheForTests(): void {
  passkeysMemoryCache.clear();
  sessionsMemoryCache.clear();
}

export type DedupedFetchResult<T> =
  | { ok: true; status: number; items: T[] }
  | { ok: false; status: number; body: unknown };

export function createScopedDedupeLoader<T>(
  load: (token: string) => Promise<DedupedFetchResult<T>>,
  onSuccess: (token: string, items: T[]) => void,
) {
  const inFlight = new Map<string, Promise<DedupedFetchResult<T>>>();

  return function run(token: string): Promise<DedupedFetchResult<T>> {
    const scope = resolveAccountCacheScope(token);
    const existing = inFlight.get(scope);
    if (existing) {
      return existing;
    }

    const promise = load(token)
      .then((result) => {
        if (result.ok) {
          onSuccess(token, result.items);
        }
        return result;
      })
      .finally(() => {
        inFlight.delete(scope);
      });

    inFlight.set(scope, promise);
    return promise;
  };
}
