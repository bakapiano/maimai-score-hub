import assert from "node:assert/strict";
import test from "node:test";

import type {
  AuthSessionSummary,
  PasskeySummary,
} from "@maimai-score-hub/shared";

import {
  __resetSettingsSecurityMemoryCacheForTests,
  clearSettingsSecurityCache,
  createScopedDedupeLoader,
  isPasskeysCacheFresh,
  isSessionsCacheFresh,
  readCachedPasskeys,
  readCachedSessions,
  resolveAccountCacheScope,
  writeCachedPasskeys,
  writeCachedSessions,
} from "../src/utils/settingsSecurityCache.ts";

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(
    JSON.stringify({ alg: "HS256", typ: "JWT" }),
  ).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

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

const samplePasskey: PasskeySummary = {
  id: "pk_1",
  name: "Mac · Chrome",
  deviceType: "multiDevice",
  backedUp: true,
  createdAt: "2026-12-01T10:00:00.000Z",
  lastUsedAt: "2026-12-10T10:00:00.000Z",
};

const sampleSession: AuthSessionSummary = {
  id: "sess_1",
  deviceLabel: "Mac · Chrome",
  createdAt: "2026-12-01T10:00:00.000Z",
  lastUsedAt: "2026-12-10T10:00:00.000Z",
  expiresAt: "2027-01-01T10:00:00.000Z",
  current: true,
};

test("persists passkeys and sessions across simulated page reload and token refresh", () => {
  const store = installMemoryStorage();
  clearSettingsSecurityCache();

  const tokenV1 = makeJwt({ sub: "user-1", sid: "sid-1", exp: 1900000000 });
  const tokenV2 = makeJwt({ sub: "user-1", sid: "sid-1", exp: 1900099999 });

  assert.equal(resolveAccountCacheScope(tokenV1), "sub:user-1");
  assert.equal(
    resolveAccountCacheScope(tokenV1),
    resolveAccountCacheScope(tokenV2),
  );

  const t0 = 1_700_000_000_000;
  writeCachedPasskeys(tokenV1, [samplePasskey], t0);
  writeCachedSessions(tokenV1, [sampleSession], t0);

  // Raw JWT must never be stored in localStorage.
  for (const val of store.values()) {
    assert.equal(val.includes(tokenV1), false);
  }

  // Simulate full browser reload (memory cache wiped, localStorage preserved) + refreshed JWT.
  __resetSettingsSecurityMemoryCacheForTests();

  assert.deepEqual(readCachedPasskeys(tokenV2), [samplePasskey]);
  assert.deepEqual(readCachedSessions(tokenV2), [sampleSession]);
  assert.equal(isPasskeysCacheFresh(tokenV2, 30_000, t0 + 10_000), true);
  assert.equal(isPasskeysCacheFresh(tokenV2, 30_000, t0 + 40_000), false);
  assert.equal(isSessionsCacheFresh(tokenV2, 30_000, t0 + 10_000), true);
  assert.equal(isSessionsCacheFresh(tokenV2, 30_000, t0 + 40_000), false);
});

test("isolates cache across accounts and clears cleanly on logout", () => {
  const store = installMemoryStorage();
  clearSettingsSecurityCache();

  const userAToken = makeJwt({ sub: "user-A" });
  const userBToken = makeJwt({ sub: "user-B" });

  writeCachedPasskeys(userAToken, [samplePasskey]);
  writeCachedSessions(userAToken, [sampleSession]);

  assert.equal(readCachedPasskeys(userBToken), null);
  assert.equal(readCachedSessions(userBToken), null);

  clearSettingsSecurityCache();
  assert.equal(store.size, 0);
  assert.equal(readCachedPasskeys(userAToken), null);
  assert.equal(readCachedSessions(userAToken), null);
});

test("handles corrupted localStorage JSON gracefully", () => {
  const store = installMemoryStorage();
  clearSettingsSecurityCache();

  store.set("msh_cache_passkeys_v1", "{not-json");
  store.set("msh_cache_sessions_v1", JSON.stringify({ scope: "sub:user-1" }));

  const token = makeJwt({ sub: "user-1" });
  assert.equal(readCachedPasskeys(token), null);
  assert.equal(readCachedSessions(token), null);
});

test("deduplicates concurrent in-flight fetches for the same account across token refreshes", async () => {
  installMemoryStorage();
  clearSettingsSecurityCache();

  const tokenV1 = makeJwt({ sub: "user-dedupe", iat: 1 });
  const tokenV2 = makeJwt({ sub: "user-dedupe", iat: 2 });

  let calls = 0;
  let resolveFetch: ((items: PasskeySummary[]) => void) | null = null;
  const loader = createScopedDedupeLoader<PasskeySummary>(
    async () => {
      calls += 1;
      const items = await new Promise<PasskeySummary[]>((resolve) => {
        resolveFetch = resolve;
      });
      return { ok: true, status: 200, items };
    },
    writeCachedPasskeys,
  );

  const p1 = loader(tokenV1);
  const p2 = loader(tokenV2);
  assert.equal(calls, 1);

  resolveFetch!([samplePasskey]);
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.deepEqual(readCachedPasskeys(tokenV2), [samplePasskey]);

  // Subsequent call after completion runs a fresh fetch.
  const p3 = loader(tokenV2);
  assert.equal(calls, 2);
  resolveFetch!([]);
  const r3 = await p3;
  assert.equal(r3.ok, true);
  assert.deepEqual(readCachedPasskeys(tokenV2), []);
});
