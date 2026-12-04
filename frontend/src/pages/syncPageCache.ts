import type {
  CabinetScoreJob,
  JobRecentStats,
  JobResponse as JobStatus,
} from "@maimai-score-hub/shared";

export type SyncPageLastSyncInfo = {
  id: string;
  createdAt: string;
  updatedAt: string;
  lastMergedAt?: string;
  scoreUpdatedAt?: string;
  scoreVersion?: number;
  scoreCount: number;
  autoExportResult?: {
    divingFish?: { status: string; message?: string } | null;
    lxns?: { status: string; message?: string } | null;
  } | null;
};

export type LatestSyncPayload = Partial<
  Omit<SyncPageLastSyncInfo, "scoreCount">
> & {
  scores?: unknown[];
  scoreCount?: number;
};

export type CachedActiveJobs = {
  dxnetJob: JobStatus | null;
  cabinetJob: CabinetScoreJob | null;
};

export const ACTIVE_JOBS_CACHE_TTL_MS = 15_000;
export const DXNET_STATS_CACHE_TTL_MS = 60_000;

const lastSyncMemoryCache = new Map<string, SyncPageLastSyncInfo>();
const activeJobsMemoryCache = new Map<
  string,
  { value: CachedActiveJobs; expiresAt: number }
>();
let dxnetStatsMemoryCache: {
  value: JobRecentStats;
  expiresAt: number;
} | null = null;

export function isRunningDxnetJob(job: JobStatus | null | undefined): boolean {
  return job?.status === "queued" || job?.status === "processing";
}

export function getCachedLastSyncMemory(
  token: string | null,
): SyncPageLastSyncInfo | null {
  if (!token) {
    return null;
  }
  return lastSyncMemoryCache.get(token) ?? null;
}

export function setCachedLastSyncMemory(
  token: string | null,
  info: SyncPageLastSyncInfo | null,
): void {
  if (!token) {
    return;
  }
  if (info) {
    lastSyncMemoryCache.set(token, info);
  } else {
    lastSyncMemoryCache.delete(token);
  }
}

export function getCachedActiveJobs(
  token: string | null,
  now = Date.now(),
): { value: CachedActiveJobs; fresh: boolean } | null {
  if (!token) {
    return null;
  }
  const entry = activeJobsMemoryCache.get(token);
  if (!entry) {
    return null;
  }
  const hasRunningJob =
    Boolean(entry.value.cabinetJob) || isRunningDxnetJob(entry.value.dxnetJob);
  return {
    value: entry.value,
    fresh: !hasRunningJob && entry.expiresAt > now,
  };
}

export function setCachedActiveJobs(
  token: string | null,
  value: CachedActiveJobs,
  now = Date.now(),
): void {
  if (!token) {
    return;
  }
  activeJobsMemoryCache.set(token, {
    value,
    expiresAt: now + ACTIVE_JOBS_CACHE_TTL_MS,
  });
}

export function invalidateCachedActiveJobs(token: string | null): void {
  if (!token) {
    return;
  }
  activeJobsMemoryCache.delete(token);
}

export function getCachedDxnetStats(
  now = Date.now(),
): { value: JobRecentStats; fresh: boolean } | null {
  if (!dxnetStatsMemoryCache) {
    return null;
  }
  return {
    value: dxnetStatsMemoryCache.value,
    fresh: dxnetStatsMemoryCache.expiresAt > now,
  };
}

export function setCachedDxnetStats(
  value: JobRecentStats,
  now = Date.now(),
): void {
  dxnetStatsMemoryCache = {
    value,
    expiresAt: now + DXNET_STATS_CACHE_TTL_MS,
  };
}

export function clearSyncPageCache(token?: string | null): void {
  if (token) {
    lastSyncMemoryCache.delete(token);
    activeJobsMemoryCache.delete(token);
    return;
  }
  lastSyncMemoryCache.clear();
  activeJobsMemoryCache.clear();
  dxnetStatsMemoryCache = null;
}
