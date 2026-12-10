import assert from "node:assert/strict";
import test from "node:test";

import {
  ChunkLoadError,
  PRELOAD_RELOAD_COOLDOWN_MS,
  PRELOAD_RELOAD_KEY,
  ensureDefaultExport,
  ensureNamedExport,
  handleVitePreloadError,
} from "../src/utils/prefetchChunks.ts";

function createMemoryStorage(initial?: Record<string, string>) {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    getItem: (key: string) => (map.has(key) ? map.get(key)! : null),
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
  };
}

test("ensureDefaultExport rejects with ChunkLoadError when module or default is undefined", async () => {
  const loadUndefined = ensureDefaultExport(
    async () => undefined as unknown as { default: unknown },
    "LoginPage",
  );
  await assert.rejects(
    () => loadUndefined(),
    (err: unknown) =>
      err instanceof ChunkLoadError &&
      err.name === "ChunkLoadError" &&
      err.message.includes("LoginPage"),
  );

  const loadValid = ensureDefaultExport(
    async () => ({ default: "LoginPageComponent" }),
    "LoginPage",
  );
  assert.deepEqual(await loadValid(), { default: "LoginPageComponent" });
});

test("ensureNamedExport rejects with ChunkLoadError when module or named export is missing", async () => {
  const loadUndefined = ensureNamedExport(
    async () => undefined as unknown as { AllScoresTab: string },
    "AllScoresTab",
    "AllScoresTab",
  );
  await assert.rejects(
    () => loadUndefined(),
    (err: unknown) =>
      err instanceof ChunkLoadError &&
      err.name === "ChunkLoadError" &&
      err.message.includes("AllScoresTab"),
  );

  const loadValid = ensureNamedExport(
    async () => ({ AllScoresTab: "AllScoresTabComponent" }),
    "AllScoresTab",
    "AllScoresTab",
  );
  assert.deepEqual(await loadValid(), { default: "AllScoresTabComponent" });
});

test("handleVitePreloadError skips reload when offline or background prewarming", () => {
  let reloads = 0;
  const storage = createMemoryStorage();

  assert.equal(
    handleVitePreloadError({
      isOnline: false,
      isPrewarming: false,
      storage,
      reload: () => {
        reloads += 1;
      },
    }),
    false,
  );
  assert.equal(
    handleVitePreloadError({
      isOnline: true,
      isPrewarming: true,
      storage,
      reload: () => {
        reloads += 1;
      },
    }),
    false,
  );
  assert.equal(reloads, 0);
  assert.equal(storage.getItem(PRELOAD_RELOAD_KEY), null);
});

test("handleVitePreloadError reloads once per cooldown window when online", () => {
  let reloads = 0;
  const storage = createMemoryStorage();
  const baseNow = 1_700_000_000_000;

  assert.equal(
    handleVitePreloadError({
      now: baseNow,
      isOnline: true,
      isPrewarming: false,
      storage,
      reload: () => {
        reloads += 1;
      },
    }),
    true,
  );
  assert.equal(reloads, 1);

  // Within cooldown window -> no second reload
  assert.equal(
    handleVitePreloadError({
      now: baseNow + PRELOAD_RELOAD_COOLDOWN_MS - 1,
      isOnline: true,
      isPrewarming: false,
      storage,
      reload: () => {
        reloads += 1;
      },
    }),
    false,
  );
  assert.equal(reloads, 1);

  // After cooldown -> reloads again
  assert.equal(
    handleVitePreloadError({
      now: baseNow + PRELOAD_RELOAD_COOLDOWN_MS + 1,
      isOnline: true,
      isPrewarming: false,
      storage,
      reload: () => {
        reloads += 1;
      },
    }),
    true,
  );
  assert.equal(reloads, 2);
});
