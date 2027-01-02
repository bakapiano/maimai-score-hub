import type { BotManager, LocalUpstreamHealth, ManagedBot } from "../bot-manager.ts";
import { DxnetMaintenanceError } from "../../maimai/infra/errors.ts";

import type { FriendInfo } from "../../types.ts";
import type { PeriodicTask } from "./index.ts";
import { WORKER_DEFAULTS } from "../../config.ts";
import { postBotStatus } from "../../backend/bots.ts";
import { getDxnetWorkerRuntimeHealth } from "../../../worker/runtime/health-registry.ts";

type BotStatusFriend = Omit<FriendInfo, "isFavorite">;

interface BotStatusPayload {
  friendCode: string;
  available: boolean;
  friendCount?: number;
  friends?: BotStatusFriend[];
  friendsUpdatedAt?: string;
  workerId?: string;
  revision?: string;
  consumersReady?: string[];
  upstreamHealth?: LocalUpstreamHealth;
}

const FRIEND_LIST_RECENT_MS = Number(
  process.env.BOT_FRIEND_LIST_RECENT_MS ?? 5 * 60_000,
);
const FRIEND_LIST_CHANGE_REPORT_DEBOUNCE_MS = Number(
  process.env.BOT_FRIEND_LIST_CHANGE_REPORT_DEBOUNCE_MS ?? 1_000,
);

const lastReportedSnapshotKeys = new WeakMap<BotManager, string | null>();
const inFlightFriendListRefreshes = new WeakMap<BotManager, Promise<void>>();

export function createBotStatusReportTask(manager: BotManager): PeriodicTask {
  return {
    name: "BotStatusReport",
    intervalMs: WORKER_DEFAULTS.botStatusReportIntervalMs,
    run: () => reportBotHeartbeat(manager),
    runImmediately: true,
  };
}

export function createBotFriendListRefreshTask(
  manager: BotManager,
): PeriodicTask {
  return {
    name: "BotFriendListRefresh",
    intervalMs: WORKER_DEFAULTS.botFriendListRefreshIntervalMs,
    run: () => refreshBotFriendList(manager),
    initialDelayMs: WORKER_DEFAULTS.botFriendListRefreshInitialDelayMs,
  };
}

export function bindBotStatusChangeReportScheduler(
  manager: BotManager,
): () => void {
  let timeout: NodeJS.Timeout | null = null;
  let running = false;
  let pending = false;

  const schedule = (): void => {
    pending = true;
    if (timeout || running) return;
    timeout = setTimeout(run, FRIEND_LIST_CHANGE_REPORT_DEBOUNCE_MS);
  };

  const run = (): void => {
    timeout = null;
    if (running) return;
    running = true;
    pending = false;
    reportBotSnapshot(manager, { onlyIfSnapshotChanged: true })
      .catch((err) => {
        console.error("[BotStatusReport] Change report failed:", err);
      })
      .finally(() => {
        running = false;
        if (pending) schedule();
      });
  };

  manager.friendListSnapshots.onChanged(schedule);

  return () => {
    manager.friendListSnapshots.onChanged(null);
    if (timeout) {
      clearTimeout(timeout);
      timeout = null;
    }
  };
}

export async function reportBotHeartbeat(manager: BotManager): Promise<void> {
  const bot = manager.getBot();
  if (!bot) return;

  if (bot.expired) {
    if (
      await postStatus(
        withWorkerMetadata({ friendCode: bot.friendCode, available: false }),
      )
    ) {
      lastReportedSnapshotKeys.set(manager, null);
    }
    return;
  }

  const snapshot = getFriendListSnapshot(manager);
  const upstreamHealth = manager.getUpstreamHealth() ?? undefined;
  const observedCount = manager.friendListSnapshots.getObservedFriendCount();
  const payload = snapshot
    ? buildHeartbeatFromSnapshot(bot, snapshot, observedCount)
    : observedCount
      ? {
          friendCode: bot.friendCode,
          available: true,
          friendCount: observedCount.count,
          friendsUpdatedAt: observedCount.updatedAt.toISOString(),
        }
      : { friendCode: bot.friendCode, available: true };
  await postStatus(
    withWorkerMetadata({
      ...payload,
      ...(upstreamHealth ? { upstreamHealth } : {}),
    }),
  );
}

export async function reportBotSnapshot(
  manager: BotManager,
  options: { onlyIfSnapshotChanged?: boolean } = {},
): Promise<void> {
  const bot = manager.getBot();
  if (!bot) return;

  if (bot.expired) {
    lastReportedSnapshotKeys.set(manager, null);
    return;
  }

  const snapshot = getFriendListSnapshot(manager);
  if (!snapshot) {
    return;
  }

  await postSnapshotStatus(manager, bot, snapshot, options);
}

export async function refreshBotFriendList(manager: BotManager): Promise<void> {
  const existing = inFlightFriendListRefreshes.get(manager);
  if (existing) {
    return existing;
  }

  const bot = manager.getBot();
  if (
    !bot ||
    bot.expired ||
    manager.isUpstreamMaintenanceActive() ||
    manager.isFriendScanFrozen()
  ) {
    return;
  }

  const snapshot = getFriendListSnapshot(manager);
  if (snapshot && isRecent(snapshot.updatedAt)) {
    return;
  }

  const refreshPromise = (async () => {
    try {
      const result = await bot.client.friends.getFriendListDetailed();
      if (!result.isComplete) {
        console.warn(
          `[BotFriendListRefresh] Skipping incomplete snapshot (parsed=${result.friends.length} expected=${result.expectedCount ?? "unknown"})`,
        );
        if (result.expectedCount !== null) {
          manager.friendListSnapshots.recordObservedFriendCount(
            result.expectedCount,
            result.startedAt,
          );
          await postStatus(
            withWorkerMetadata({
              friendCode: bot.friendCode,
              available: true,
              friendCount: result.expectedCount,
              friendsUpdatedAt: result.startedAt.toISOString(),
            }),
          );
        }
        return;
      }
      recordFriendList(manager, result.friends, result.startedAt);
      const refreshed = getFriendListSnapshot(manager) ?? {
        friends: result.friends,
        updatedAt: result.startedAt,
      };
      await postSnapshotStatus(manager, bot, refreshed, {});
    } catch (err) {
      if (err instanceof DxnetMaintenanceError) {
        console.warn(
          `[BotFriendListRefresh] Paused due to upstream maintenance (${err.reason})`,
        );
        return;
      }
      console.warn("[BotFriendListRefresh] Refresh failed:", err);
    }
  })();

  inFlightFriendListRefreshes.set(manager, refreshPromise);
  try {
    await refreshPromise;
  } finally {
    if (inFlightFriendListRefreshes.get(manager) === refreshPromise) {
      inFlightFriendListRefreshes.delete(manager);
    }
  }
}

async function postSnapshotStatus(
  manager: BotManager,
  bot: ManagedBot,
  snapshot: { friends: FriendInfo[]; updatedAt: Date },
  options: { onlyIfSnapshotChanged?: boolean },
): Promise<void> {
  const snapshotKey = getFriendCodeSetKey(snapshot.friends);
  if (
    options.onlyIfSnapshotChanged &&
    lastReportedSnapshotKeys.get(manager) === snapshotKey
  ) {
    return;
  }
  if (
    await postStatus(withWorkerMetadata(buildStatusFromSnapshot(bot, snapshot)))
  ) {
    lastReportedSnapshotKeys.set(manager, snapshotKey);
  }
}

function isRecent(updatedAt: Date): boolean {
  return Date.now() - updatedAt.getTime() <= FRIEND_LIST_RECENT_MS;
}

function recordFriendList(
  manager: BotManager,
  friends: FriendInfo[],
  updatedAt = new Date(),
): void {
  manager.friendListSnapshots.replace(friends, updatedAt);
}

function getFriendListSnapshot(
  manager: BotManager,
): { friends: FriendInfo[]; updatedAt: Date } | null {
  return manager.friendListSnapshots.getSnapshot();
}

function buildStatusFromSnapshot(
  bot: ManagedBot,
  snapshot: { friends: FriendInfo[]; updatedAt: Date },
): BotStatusPayload {
  const list = snapshot.friends;
  return {
    friendCode: bot.friendCode,
    available: true,
    friendCount: list.length,
    friendsUpdatedAt: snapshot.updatedAt.toISOString(),
    friends: list.map(toBotStatusFriend),
  };
}

function withWorkerMetadata(bot: BotStatusPayload): BotStatusPayload {
  const health = getDxnetWorkerRuntimeHealth();
  return {
    ...bot,
    workerId:
      process.env.WORKER_ID ||
      `dxnet-worker-${process.env.HOSTNAME || "unknown"}`,
    revision:
      process.env.DXNET_WORKER_REVISION || process.env.DEPLOY_REVISION || "dev",
    consumersReady: health?.consumersReady ?? [],
  };
}

function buildHeartbeatFromSnapshot(
  bot: ManagedBot,
  snapshot: { friends: FriendInfo[]; updatedAt: Date },
  observedCount?: { count: number; updatedAt: Date } | null,
): BotStatusPayload {
  const useObserved =
    observedCount &&
    observedCount.updatedAt.getTime() >= snapshot.updatedAt.getTime();
  return {
    friendCode: bot.friendCode,
    available: true,
    friendCount: useObserved ? observedCount.count : snapshot.friends.length,
    friendsUpdatedAt: (useObserved
      ? observedCount.updatedAt
      : snapshot.updatedAt
    ).toISOString(),
  };
}

export function toBotStatusFriend({
  isFavorite: _isFavorite,
  ...friend
}: FriendInfo): BotStatusFriend {
  return friend;
}

async function postStatus(bot: BotStatusPayload): Promise<boolean> {
  try {
    await postBotStatus(bot);
    return true;
  } catch (err) {
    console.error("[BotStatusReport] Report error:", err);
    return false;
  }
}

function getFriendCodeSetKey(friends: FriendInfo[]): string {
  return friends
    .map((friend) => friend.friendCode)
    .sort()
    .join("\u0001");
}
