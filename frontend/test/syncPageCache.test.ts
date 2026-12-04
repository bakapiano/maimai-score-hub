import assert from "node:assert/strict";
import test from "node:test";

import {
  ACTIVE_JOBS_CACHE_TTL_MS,
  DXNET_STATS_CACHE_TTL_MS,
  clearSyncPageCache,
  getCachedActiveJobs,
  getCachedDxnetStats,
  getCachedLastSyncMemory,
  invalidateCachedActiveJobs,
  setCachedActiveJobs,
  setCachedDxnetStats,
  setCachedLastSyncMemory,
} from "../src/pages/syncPageCache.ts";

test("lastSync memory cache isolates entries by token", () => {
  clearSyncPageCache();
  const sample = {
    id: "sync-1",
    createdAt: "2026-12-04T10:00:00.000Z",
    updatedAt: "2026-12-04T10:00:00.000Z",
    scoreCount: 50,
  };

  setCachedLastSyncMemory("token-a", sample);
  assert.deepEqual(getCachedLastSyncMemory("token-a"), sample);
  assert.equal(getCachedLastSyncMemory("token-b"), null);

  clearSyncPageCache("token-a");
  assert.equal(getCachedLastSyncMemory("token-a"), null);
});

test("active jobs cache stays fresh within TTL when idle and forces refresh when a job is running", () => {
  clearSyncPageCache();
  const t0 = 1_000_000;

  setCachedActiveJobs("token-a", { dxnetJob: null, cabinetJob: null }, t0);
  assert.equal(getCachedActiveJobs("token-a", t0 + 1_000)?.fresh, true);
  assert.equal(
    getCachedActiveJobs("token-a", t0 + ACTIVE_JOBS_CACHE_TTL_MS + 1)?.fresh,
    false,
  );

  setCachedActiveJobs(
    "token-a",
    {
      dxnetJob: { id: "job-1", status: "processing" } as never,
      cabinetJob: null,
    },
    t0,
  );
  assert.equal(getCachedActiveJobs("token-a", t0 + 1_000)?.fresh, false);

  invalidateCachedActiveJobs("token-a");
  assert.equal(getCachedActiveJobs("token-a", t0 + 1_000), null);
});

test("dxnet stats cache respects TTL", () => {
  clearSyncPageCache();
  const t0 = 2_000_000;
  const stats = {
    completedCount: 10,
    failedCount: 1,
    successRate: 90.9,
  } as never;

  setCachedDxnetStats(stats, t0);
  assert.equal(getCachedDxnetStats(t0 + 1_000)?.fresh, true);
  assert.equal(
    getCachedDxnetStats(t0 + DXNET_STATS_CACHE_TTL_MS + 1)?.fresh,
    false,
  );
});
