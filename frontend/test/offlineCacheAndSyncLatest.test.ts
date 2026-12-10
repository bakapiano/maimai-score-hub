import assert from "node:assert/strict";
import test from "node:test";

import {
  cacheMusicAliases,
  cacheMusicList,
  cacheProfile,
  cacheSyncLatest,
  getCachedMusicAliases,
  getCachedMusicList,
  getCachedProfile,
  getCachedSyncLatest,
  getCachedSyncLatestSummary,
  hasOfflineData,
  isOfflineMode,
  setOfflineMode,
} from "../src/utils/offlineCache.ts";
import { __resetOfflineIdbForTests } from "../src/utils/offlineIdb.ts";

function installMemoryStorage() {
  const store = new Map<string, string>();
  const mockStorage = {
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
    removeItem(key: string) {
      store.delete(key);
    },
    clear() {
      store.clear();
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    get length() {
      return store.size;
    },
  };
  Object.defineProperty(globalThis, "localStorage", {
    value: mockStorage,
    configurable: true,
    writable: true,
  });
  return store;
}

type MockRequest = {
  result: unknown;
  onsuccess: (() => void) | null;
  onerror: (() => void) | null;
  onupgradeneeded?: (() => void) | null;
  onblocked?: (() => void) | null;
};

function installMockIndexedDb(options?: { failOpen?: boolean }) {
  __resetOfflineIdbForTests();
  const stores = new Map<string, Map<string, unknown>>();
  const mockIdb = {
    open() {
      if (options?.failOpen) {
        throw new Error("SecurityError: IndexedDB disabled in private mode");
      }
      const req: MockRequest = {
        result: null,
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
        onblocked: null,
      };
      const db = {
        objectStoreNames: {
          contains: (name: string) => stores.has(name),
        },
        createObjectStore: (name: string) => {
          if (!stores.has(name)) {
            stores.set(name, new Map());
          }
          return {};
        },
        transaction: (name: string) => {
          const kv = stores.get(name) ?? new Map<string, unknown>();
          stores.set(name, kv);
          const tx = {
            oncomplete: null as (() => void) | null,
            onerror: null as (() => void) | null,
            onabort: null as (() => void) | null,
            objectStore: () => ({
              get: (key: string) => {
                const getReq: MockRequest = {
                  result: kv.has(key) ? kv.get(key) : undefined,
                  onsuccess: null,
                  onerror: null,
                };
                queueMicrotask(() => getReq.onsuccess?.());
                return getReq;
              },
              put: (value: unknown, key: string) => {
                kv.set(key, value);
                queueMicrotask(() => tx.oncomplete?.());
                return {};
              },
              delete: (key: string) => {
                kv.delete(key);
                queueMicrotask(() => tx.oncomplete?.());
                return {};
              },
            }),
          };
          return tx;
        },
        close: () => {},
        onversionchange: null,
      };
      req.result = db;
      queueMicrotask(() => {
        req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };
  Object.defineProperty(globalThis, "indexedDB", {
    value: mockIdb,
    configurable: true,
    writable: true,
  });
  return stores;
}

function uninstallIndexedDb() {
  __resetOfflineIdbForTests();
  Object.defineProperty(globalThis, "indexedDB", {
    value: undefined,
    configurable: true,
    writable: true,
  });
}

test("offlineCache stores small keys in localStorage and large caches in IndexedDB", async () => {
  const ls = installMemoryStorage();
  const idbStores = installMockIndexedDb();

  assert.equal(hasOfflineData(), false);
  assert.equal(isOfflineMode(), false);

  setOfflineMode(true);
  assert.equal(isOfflineMode(), true);

  cacheProfile({
    avatarUrl: "https://example.test/a.png",
    username: "bakapiano",
    friendCode: "123456789012345",
  });
  assert.equal(getCachedProfile()?.friendCode, "123456789012345");
  assert.equal(hasOfflineData(), true);

  await cacheSyncLatest({
    id: "sync-1",
    etag: 'W/"sync-1-v7-abcdef123456"',
    scoreVersion: 7,
    scores: [{ musicId: "100", score: 100.5 }],
    lastMergedAt: "2026-12-02T10:00:00.000Z",
  });
  const cachedSync = await getCachedSyncLatest();
  assert.equal(cachedSync?.etag, 'W/"sync-1-v7-abcdef123456"');
  assert.equal(cachedSync?.scoreVersion, 7);
  assert.equal(cachedSync?.scores.length, 1);
  assert.equal(getCachedSyncLatestSummary()?.scoreCount, 1);
  assert.equal(ls.has("offline_cache_sync_latest"), false);
  assert.equal(ls.has("offline_cache_sync_latest_summary"), true);
  assert.equal(idbStores.get("kv")?.has("offline_cache_sync_latest"), true);

  await cacheMusicList([{ id: "100", title: "Test Song" }]);
  assert.deepEqual(await getCachedMusicList(), [{ id: "100", title: "Test Song" }]);
  assert.equal(ls.has("offline_cache_music_list"), false);

  await cacheMusicAliases([{ musicId: "100", aliases: ["测试曲", "test"] }]);
  assert.deepEqual(await getCachedMusicAliases(), [
    { musicId: "100", aliases: ["测试曲", "test"] },
  ]);
  assert.equal(ls.has("offline_cache_music_aliases"), false);

  setOfflineMode(false);
  assert.equal(isOfflineMode(), false);
  uninstallIndexedDb();
});

test("offlineCache migrates legacy localStorage keys into IndexedDB and deletes old keys", async () => {
  const ls = installMemoryStorage();
  const idbStores = installMockIndexedDb();

  ls.set(
    "offline_cache_sync_latest",
    JSON.stringify({
      id: "legacy-sync",
      scoreVersion: 3,
      scores: [{ musicId: "42", score: 100.9 }],
    }),
  );
  ls.set(
    "offline_cache_music_list",
    JSON.stringify({
      version: 1,
      cachedAt: "2026-12-01T00:00:00.000Z",
      items: [{ id: "42", title: "Legacy Song" }],
    }),
  );
  ls.set(
    "offline_cache_music_aliases",
    JSON.stringify([{ musicId: "42", aliases: ["老曲"] }]),
  );

  const sync = await getCachedSyncLatest();
  assert.equal(sync?.id, "legacy-sync");
  assert.equal(ls.has("offline_cache_sync_latest"), false);
  assert.equal(idbStores.get("kv")?.has("offline_cache_sync_latest"), true);

  const musics = await getCachedMusicList<{ id: string; title: string }>();
  assert.deepEqual(musics, [{ id: "42", title: "Legacy Song" }]);
  assert.equal(ls.has("offline_cache_music_list"), false);
  assert.equal(idbStores.get("kv")?.has("offline_cache_music_list"), true);

  const aliases = await getCachedMusicAliases<{ musicId: string; aliases: string[] }>();
  assert.deepEqual(aliases, [{ musicId: "42", aliases: ["老曲"] }]);
  assert.equal(ls.has("offline_cache_music_aliases"), false);
  assert.equal(idbStores.get("kv")?.has("offline_cache_music_aliases"), true);

  // Subsequent reads come cleanly from IndexedDB
  assert.equal((await getCachedSyncLatest())?.id, "legacy-sync");
  uninstallIndexedDb();
});

test("offlineCache degrades gracefully to localStorage when IndexedDB is unavailable", async () => {
  const ls = installMemoryStorage();
  installMockIndexedDb({ failOpen: true });

  await cacheSyncLatest({
    id: "fallback-sync",
    scores: [{ musicId: "7", score: 99.5 }],
  });
  assert.equal(ls.has("offline_cache_sync_latest"), true);
  assert.equal((await getCachedSyncLatest())?.id, "fallback-sync");

  await cacheMusicList([{ id: "7", title: "Fallback Song" }]);
  assert.equal(ls.has("offline_cache_music_list"), true);
  assert.deepEqual(await getCachedMusicList(), [{ id: "7", title: "Fallback Song" }]);

  uninstallIndexedDb();
  await cacheMusicAliases([{ musicId: "7", aliases: ["回退"] }]);
  assert.equal(ls.has("offline_cache_music_aliases"), true);
  assert.deepEqual(await getCachedMusicAliases(), [{ musicId: "7", aliases: ["回退"] }]);
});
