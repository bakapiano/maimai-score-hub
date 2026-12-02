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

test("offlineCache round-trips profile, syncLatest with etag, musicList, and musicAliases", () => {
  installMemoryStorage();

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

  cacheSyncLatest({
    id: "sync-1",
    etag: 'W/"sync-1-v7-abcdef123456"',
    scoreVersion: 7,
    scores: [{ musicId: "100", score: 100.5 }],
    lastMergedAt: "2026-12-02T10:00:00.000Z",
  });
  const cachedSync = getCachedSyncLatest();
  assert.equal(cachedSync?.etag, 'W/"sync-1-v7-abcdef123456"');
  assert.equal(cachedSync?.scoreVersion, 7);
  assert.equal(cachedSync?.scores.length, 1);
  assert.equal(getCachedSyncLatestSummary()?.scoreCount, 1);

  cacheMusicList([{ id: "100", title: "Test Song" }]);
  assert.deepEqual(getCachedMusicList(), [{ id: "100", title: "Test Song" }]);

  cacheMusicAliases([{ musicId: "100", aliases: ["测试曲", "test"] }]);
  assert.deepEqual(getCachedMusicAliases(), [
    { musicId: "100", aliases: ["测试曲", "test"] },
  ]);

  setOfflineMode(false);
  assert.equal(isOfflineMode(), false);
});
