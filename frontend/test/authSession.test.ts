import assert from "node:assert/strict";
import test from "node:test";

import {
  coordinateSessionRefresh,
  type RefreshCoordinatorDeps,
} from "../src/utils/authRefreshCoordinator.ts";

function makeMemoryDeps() {
  let accessToken: string | null = null;
  let refreshToken: string | null = null;
  const notified: Array<string | null> = [];

  const deps: RefreshCoordinatorDeps = {
    readAccessToken: () => accessToken,
    readRefreshToken: () => refreshToken,
    persistSessionTokens: (token, nextRefresh) => {
      accessToken = token;
      if (nextRefresh !== undefined) {
        refreshToken = nextRefresh;
      }
    },
    clearStoredSessionTokens: () => {
      accessToken = null;
      refreshToken = null;
    },
    notifyListeners: (token) => {
      notified.push(token);
    },
    isLegacyAccessToken: () => false,
    refreshUrl: "https://api.example.invalid/api/v1/auth/refresh",
    upgradeUrl: "https://api.example.invalid/api/v1/auth/upgrade",
  };

  return {
    deps,
    notified,
    getAccess: () => accessToken,
    getRefresh: () => refreshToken,
  };
}

test("coordinateSessionRefresh reuses newer token rotated by another tab while awaiting Web Lock", async () => {
  const mem = makeMemoryDeps();
  mem.deps.persistSessionTokens("old-access", "old-refresh");

  let fetchCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error("should not call fetch when another tab already rotated");
  }) as typeof fetch;

  const origNavigator = Object.getOwnPropertyDescriptor(
    globalThis,
    "navigator",
  );
  Object.defineProperty(globalThis, "navigator", {
    value: {
      locks: {
        request: async (_name: string, cb: () => Promise<unknown>) => {
          mem.deps.persistSessionTokens("tab1-access", "tab1-refresh");
          return cb();
        },
      },
    },
    configurable: true,
  });

  try {
    const token = await coordinateSessionRefresh(mem.deps);
    assert.equal(token, "tab1-access");
    assert.equal(fetchCalls, 0);
    assert.equal(mem.getAccess(), "tab1-access");
    assert.equal(mem.getRefresh(), "tab1-refresh");
    assert.deepEqual(mem.notified, ["tab1-access"]);
  } finally {
    globalThis.fetch = origFetch;
    if (origNavigator) {
      Object.defineProperty(globalThis, "navigator", origNavigator);
    } else {
      delete (globalThis as { navigator?: unknown }).navigator;
    }
  }
});

test("coordinateSessionRefresh does not wipe storage on 401 if another tab already saved a newer token", async () => {
  const mem = makeMemoryDeps();
  mem.deps.persistSessionTokens("stale-access", "stale-refresh");

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    mem.deps.persistSessionTokens("fresh-access", "fresh-refresh");
    return new Response(JSON.stringify({ message: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  const origNavigator = Object.getOwnPropertyDescriptor(
    globalThis,
    "navigator",
  );
  Object.defineProperty(globalThis, "navigator", {
    value: {},
    configurable: true,
  });

  try {
    const token = await coordinateSessionRefresh(mem.deps);
    assert.equal(token, "fresh-access");
    assert.equal(mem.getAccess(), "fresh-access");
    assert.equal(mem.getRefresh(), "fresh-refresh");
    assert.deepEqual(mem.notified, ["fresh-access"]);
  } finally {
    globalThis.fetch = origFetch;
    if (origNavigator) {
      Object.defineProperty(globalThis, "navigator", origNavigator);
    } else {
      delete (globalThis as { navigator?: unknown }).navigator;
    }
  }
});

test("coordinateSessionRefresh still clears storage on 401 when refreshToken has not changed", async () => {
  const mem = makeMemoryDeps();
  mem.deps.persistSessionTokens("expired-access", "expired-refresh");

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ message: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch;

  const origNavigator = Object.getOwnPropertyDescriptor(
    globalThis,
    "navigator",
  );
  Object.defineProperty(globalThis, "navigator", {
    value: {},
    configurable: true,
  });

  try {
    const token = await coordinateSessionRefresh(mem.deps);
    assert.equal(token, null);
    assert.equal(mem.getAccess(), null);
    assert.equal(mem.getRefresh(), null);
    assert.deepEqual(mem.notified, [null]);
  } finally {
    globalThis.fetch = origFetch;
    if (origNavigator) {
      Object.defineProperty(globalThis, "navigator", origNavigator);
    } else {
      delete (globalThis as { navigator?: unknown }).navigator;
    }
  }
});
