import {
  cacheSyncLatest,
  getCachedSyncLatest,
  getCachedSyncLatestSummary,
} from "../utils/offlineCache";
import { runWhenIdle, scheduleIdleTask } from "../utils/idle";
import type { LatestSyncPayload, SyncPageLastSyncInfo } from "./syncPageCache";

export function normalizeLastSync(
  data: LatestSyncPayload | null | undefined,
): SyncPageLastSyncInfo | null {
  if (!data) {
    return null;
  }

  const createdAt = data.createdAt ?? data.updatedAt;
  const updatedAt = data.updatedAt ?? data.createdAt;
  if (!createdAt || !updatedAt) {
    return null;
  }

  return {
    id: data.id ?? "cached-latest-sync",
    createdAt,
    updatedAt,
    lastMergedAt: data.lastMergedAt ?? updatedAt,
    scoreUpdatedAt: data.scoreUpdatedAt ?? updatedAt,
    scoreVersion: data.scoreVersion,
    scoreCount:
      typeof data.scoreCount === "number"
        ? data.scoreCount
        : Array.isArray(data.scores)
          ? data.scores.length
          : 0,
    autoExportResult: data.autoExportResult ?? null,
  };
}

export function readCachedLastSyncSummary(): SyncPageLastSyncInfo | null {
  return normalizeLastSync(getCachedSyncLatestSummary());
}

export function readCachedLastSyncWhenIdle() {
  return runWhenIdle(() => normalizeLastSync(getCachedSyncLatest()), 300);
}

export function rememberLastSync(
  data: LatestSyncPayload | null | undefined,
): SyncPageLastSyncInfo | null {
  const normalized = normalizeLastSync(data);
  if (!normalized) {
    return null;
  }

  if (Array.isArray(data?.scores)) {
    scheduleIdleTask(
      () =>
        cacheSyncLatest({
          id: normalized.id,
          scores: data.scores ?? [],
          createdAt: normalized.createdAt,
          updatedAt: normalized.updatedAt,
          lastMergedAt: normalized.lastMergedAt,
          scoreUpdatedAt: normalized.scoreUpdatedAt,
          scoreVersion: normalized.scoreVersion,
          autoExportResult: normalized.autoExportResult,
        }),
      1000,
    );
  }
  return normalized;
}
