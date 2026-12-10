import {
  cacheSyncLatest,
  getCachedSyncLatest,
  getCachedSyncLatestSummary,
} from "../utils/offlineCache";
import { runWhenIdle, scheduleIdleTask } from "../utils/idle";
import type { LatestSyncPayload, SyncPageLastSyncInfo } from "./syncPageCache";

export function formatSyncDate(dateString: string) {
  const date = new Date(dateString);
  return date.toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatSyncRelativeDate(dateString: string) {
  const date = new Date(dateString);
  const now = new Date();
  const startOfDate = new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
  );
  const startOfToday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  );
  const daysAgo = Math.round(
    (startOfToday.getTime() - startOfDate.getTime()) / (24 * 60 * 60 * 1000),
  );
  const time = date.toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
  });

  if (daysAgo === 0) {
    return `今天 ${time}`;
  }
  if (daysAgo === 1) {
    return `昨天 ${time}`;
  }
  return formatSyncDate(dateString);
}

export function formatSyncElapsedTime(dateString: string) {
  const elapsedMs = Math.max(0, Date.now() - new Date(dateString).getTime());
  const elapsedMinutes = Math.floor(elapsedMs / (60 * 1000));
  if (elapsedMinutes < 1) {
    return "刚刚";
  }
  if (elapsedMinutes < 60) {
    return `${elapsedMinutes} 分钟前`;
  }

  const elapsedHours = Math.floor(elapsedMinutes / 60);
  if (elapsedHours < 24) {
    return `${elapsedHours} 小时前`;
  }

  const elapsedDays = Math.floor(elapsedHours / 24);
  if (elapsedDays < 30) {
    return `${elapsedDays} 天前`;
  }

  const elapsedMonths = Math.floor(elapsedDays / 30);
  if (elapsedMonths < 12) {
    return `${elapsedMonths} 个月前`;
  }

  return `${Math.floor(elapsedMonths / 12)} 年前`;
}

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

export async function readCachedLastSyncWhenIdle(): Promise<SyncPageLastSyncInfo | null> {
  await runWhenIdle(() => undefined, 300);
  return normalizeLastSync(await getCachedSyncLatest());
}

export function rememberLastSync(
  data: LatestSyncPayload | null | undefined,
): SyncPageLastSyncInfo | null {
  const normalized = normalizeLastSync(data);
  if (!normalized) {
    return null;
  }

  if (Array.isArray(data?.scores)) {
    scheduleIdleTask(() => {
      void cacheSyncLatest({
        id: normalized.id,
        scores: data.scores ?? [],
        createdAt: normalized.createdAt,
        updatedAt: normalized.updatedAt,
        lastMergedAt: normalized.lastMergedAt,
        scoreUpdatedAt: normalized.scoreUpdatedAt,
        scoreVersion: normalized.scoreVersion,
        autoExportResult: normalized.autoExportResult,
      });
    }, 1000);
  }
  return normalized;
}
