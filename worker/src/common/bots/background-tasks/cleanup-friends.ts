/**
 * 清理服务
 * 负责清理不在活跃任务列表中的好友请求和好友
 */

import type { BotManager, ManagedBot } from "../bot-manager.ts";
import {
  claimFriendshipEvictions,
  completeFriendshipEviction,
  DxnetWorkerApiError,
  getActiveFriendCodes,
  getRunningQrLoginRivalNames,
  getUsersActivity,
} from "../../backend/jobs.ts";
import {
  REQUEST_PRIORITY_BACKGROUND,
  REQUEST_PRIORITY_EMERGENCY_CLEANUP,
} from "../../maimai/infra/request-priority.ts";
import { runWithRequestContext } from "../../maimai/infra/request-runtime.ts";
import { WORKER_DEFAULTS } from "../../config.ts";
import type { PeriodicTask } from "./index.ts";
import type { FriendInfo } from "../../types.ts";

/** Keep unbound (manual-friend) users for 7 days so regular users don't re-add every sync. */
export const INACTIVE_FRIEND_EVICTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Soft LRU cap for retained unbound friends (keeps QR get_full_friend_list to ~3-4 pages). */
export const FRIEND_COUNT_SOFT_LIMIT = 30;
/** Elevate cleanup above background auto-update (1) when friend count reaches this watermark. */
export const CLEANUP_HIGH_WATERMARK_FRIENDS = 50;

export function resolveCleanupScanPriority(cachedFriendCount: number): number {
  return cachedFriendCount >= CLEANUP_HIGH_WATERMARK_FRIENDS
    ? REQUEST_PRIORITY_EMERGENCY_CLEANUP
    : REQUEST_PRIORITY_BACKGROUND;
}

export function resolveCleanupRemovalPriority(friendCount: number): number {
  return friendCount >= CLEANUP_HIGH_WATERMARK_FRIENDS
    ? REQUEST_PRIORITY_EMERGENCY_CLEANUP
    : REQUEST_PRIORITY_BACKGROUND;
}

interface UserActivity {
  friendCode: string;
  lastActiveAt: string | null;
  cabinetUserId: number | null;
}

export function createCleanupFriendsTask(manager: BotManager): PeriodicTask {
  return {
    name: "CleanupService",
    intervalMs: getCleanupIntervalMs(),
    run: () => runCleanup(manager),
  };
}

export function selectInactiveFriends(params: {
  friends: Array<Pick<FriendInfo, "friendCode" | "userName">>;
  activeFriendCodes: ReadonlySet<string>;
  protectedRivalNames?: ReadonlySet<string>;
  activityData: UserActivity[];
  nowMs?: number;
}): string[] {
  const {
    friends,
    activeFriendCodes,
    protectedRivalNames = new Set<string>(),
    activityData,
    nowMs = Date.now(),
  } = params;
  const activityMap = new Map(activityData.map((u) => [u.friendCode, u]));
  const removals = new Set<string>();

  for (const friend of friends) {
    const friendCode = friend.friendCode;
    if (activeFriendCodes.has(friendCode)) continue;
    const userName = normalizeRivalName(friend.userName);
    if (userName && protectedRivalNames.has(userName)) continue;

    const activity = activityMap.get(friendCode);
    if (activity?.cabinetUserId != null) {
      removals.add(friendCode);
      continue;
    }

    const lastActive = activity?.lastActiveAt;
    if (!lastActive) {
      removals.add(friendCode);
      continue;
    }

    if (isInactive(lastActive, nowMs)) {
      removals.add(friendCode);
    }
  }

  const countAfterBaseCleanup = friends.length - removals.size;
  if (countAfterBaseCleanup > FRIEND_COUNT_SOFT_LIMIT) {
    const extraRemovalCount = countAfterBaseCleanup - FRIEND_COUNT_SOFT_LIMIT;
    const overflowRemovals = friends
      .filter(
        (friend) => {
          if (
            activeFriendCodes.has(friend.friendCode) ||
            removals.has(friend.friendCode)
          ) {
            return false;
          }
          const userName = normalizeRivalName(friend.userName);
          return !userName || !protectedRivalNames.has(userName);
        },
      )
      .map((friend) => ({
        friendCode: friend.friendCode,
        lastActiveMs: toLastActiveMs(
          activityMap.get(friend.friendCode)?.lastActiveAt,
        ),
      }))
      .filter(
        (candidate): candidate is { friendCode: string; lastActiveMs: number } =>
          candidate.lastActiveMs != null,
      )
      .sort((a, b) => a.lastActiveMs - b.lastActiveMs)
      .slice(0, extraRemovalCount);

    for (const { friendCode } of overflowRemovals) {
      removals.add(friendCode);
    }
  }

  return friends
    .map((friend) => friend.friendCode)
    .filter((friendCode) => removals.has(friendCode));
}

function normalizeRivalName(name: string | null | undefined): string | null {
  const normalized = name?.trim();
  return normalized ? normalized : null;
}

function isInactive(lastActive: string, nowMs: number): boolean {
  const lastActiveMs = toLastActiveMs(lastActive);
  return (
    lastActiveMs != null &&
    nowMs - lastActiveMs > INACTIVE_FRIEND_EVICTION_MS
  );
}

function toLastActiveMs(lastActive: string | null | undefined): number | null {
  if (!lastActive) return null;
  const ms = new Date(lastActive).getTime();
  return Number.isFinite(ms) ? ms : null;
}

let cleanupRunning = false;

/**
 * 运行一次清理任务。调度周期由 worker 入口统一管理。
 */
export async function runCleanup(manager: BotManager): Promise<void> {
  if (cleanupRunning) {
    console.log("[CleanupService] Cleanup already in progress, skipping");
    return;
  }

  const bot = manager.getBot();
  if (!bot || bot.expired) {
    return;
  }

  cleanupRunning = true;
  console.log("[CleanupService] Starting cleanup...");

  try {
    const cachedFriendCount =
      manager.friendListSnapshots.getSnapshot()?.friends.length ?? 0;
    await cleanupForBot(bot, { cachedFriendCount });
    console.log("[CleanupService] Cleanup completed");
  } catch (err) {
    console.error("[CleanupService] Cleanup failed:", err);
  } finally {
    cleanupRunning = false;
  }
}

export interface CleanupForBotOptions {
  cachedFriendCount?: number;
  getActiveFriendCodes?: (botFriendCode: string) => Promise<string[]>;
  getRunningQrLoginRivalNames?: () => Promise<string[]>;
  getUsersActivity?: (friendCodes: string[]) => Promise<UserActivity[]>;
  claimFriendshipEvictions?: (
    botFriendCode: string,
    observedFriends: Array<{ friendCode: string; userName?: string | null }>,
    softLimit?: number,
  ) => Promise<string[]>;
  completeFriendshipEviction?: (
    botFriendCode: string,
    friendCode: string,
    succeeded: boolean,
  ) => Promise<void>;
  nowMs?: number;
}

/**
 * 为单个 bot 执行清理
 */
export async function cleanupForBot(
  bot: ManagedBot,
  options: CleanupForBotOptions = {},
): Promise<void> {
  const botFriendCode = bot.friendCode;
  console.log(`[CleanupService] Cleaning up for bot ${botFriendCode}`);

  const client = bot.client;
  const fetchActiveFriendCodes =
    options.getActiveFriendCodes ?? getActiveFriendCodes;
  const fetchRunningQrNames =
    options.getRunningQrLoginRivalNames ?? getRunningQrLoginRivalNames;
  const fetchUsersActivity = options.getUsersActivity ?? getUsersActivity;
  const useLegacyLocalSelection =
    options.getUsersActivity !== undefined &&
    options.claimFriendshipEvictions === undefined;
  const claimPoolEvictions =
    options.claimFriendshipEvictions ?? claimFriendshipEvictions;
  const reportPoolEviction =
    options.completeFriendshipEviction ?? completeFriendshipEviction;

  try {
    const scanPriority = resolveCleanupScanPriority(
      options.cachedFriendCount ?? 0,
    );
    const [sentRequests, acceptRequests, friendInfos] =
      await runWithRequestContext({ requestPriority: scanPriority }, () =>
        Promise.all([
          client.friends.getSentRequests(),
          client.friends.getAcceptRequests(),
          client.friends.getFriendList(),
        ]),
      );
    const friends = friendInfos.map((f) => f.friendCode);

    console.log(
      `[CleanupService] Bot ${botFriendCode} has ${sentRequests.length} sent requests, ${acceptRequests.length} accept requests and ${friends.length} friends (scanPriority=${scanPriority})`,
    );

    const [activeFriendCodes, runningRivalNames] = await Promise.all([
      fetchActiveFriendCodes(botFriendCode),
      fetchRunningQrNames(),
    ]);
    const activeSet = new Set(activeFriendCodes);
    const protectedRivalNameSet = new Set(
      runningRivalNames
        .map((name) => normalizeRivalName(name))
        .filter((name): name is string => Boolean(name)),
    );

    console.log(
      `[CleanupService] Bot ${botFriendCode} has ${activeFriendCodes.length} active jobs and ${protectedRivalNameSet.size} running QR-login names`,
    );

    const removalPriority = resolveCleanupRemovalPriority(friends.length);
    await runWithRequestContext({ requestPriority: removalPriority }, async () => {
      // 3. 取消不在活跃列表中的好友请求（好友请求仍然定期清理）
      const requestsToCancel = sentRequests.filter(
        (req) => !activeSet.has(req.friendCode),
      );
      for (const req of requestsToCancel) {
        try {
          console.log(
            `[CleanupService] Canceling friend request to ${req.friendCode}`,
          );
          await client.friends.cancelFriendRequest(req.friendCode);
        } catch (err) {
          console.error(
            `[CleanupService] Failed to cancel friend request to ${req.friendCode}:`,
            err,
          );
        }
      }

      // 4. 拒绝不在活跃列表中的待接受好友请求
      const requestsToBlock = acceptRequests.filter(
        (req) => !activeSet.has(req.friendCode),
      );
      for (const req of requestsToBlock) {
        try {
          console.log(
            `[CleanupService] Blocking friend request from ${req.friendCode}`,
          );
          await client.friends.blockFriendRequest(req.friendCode);
        } catch (err) {
          console.error(
            `[CleanupService] Failed to block friend request from ${req.friendCode}:`,
            err,
          );
        }
      }

      // 5. Single-writer two-phase eviction via backend Friendship Lease Pool
      //    (fences candidates as `evicting` before DXNet removeFriend, then
      //    commits `absent` or rolls back to `active`).
      let friendsToRemove: string[] = [];
      let usingPoolEvictor = false;
      if (!useLegacyLocalSelection && friends.length > 0) {
        try {
          friendsToRemove = await claimPoolEvictions(
            botFriendCode,
            friendInfos.map((friend) => ({
              friendCode: friend.friendCode,
              userName: friend.userName ?? null,
            })),
          );
          usingPoolEvictor = true;
        } catch (err) {
          if (err instanceof DxnetWorkerApiError && err.status === 404) {
            console.warn(
              `[CleanupService] Pool eviction endpoint unavailable (404), falling back to legacy selection`,
            );
          } else {
            throw err;
          }
        }
      }
      if (!usingPoolEvictor) {
        const activityData = await fetchUsersActivity(friends);
        friendsToRemove = selectInactiveFriends({
          friends: friendInfos,
          activeFriendCodes: activeSet,
          protectedRivalNames: protectedRivalNameSet,
          activityData,
          nowMs: options.nowMs,
        });
      }

      if (friendsToRemove.length > 0) {
        console.log(
          `[CleanupService] Bot ${botFriendCode} evicting ${friendsToRemove.length} friendships (pool=${usingPoolEvictor}, priority=${removalPriority})`,
        );
      }

      for (const friendCode of friendsToRemove) {
        let removed = false;
        try {
          console.log(`[CleanupService] Removing friend ${friendCode}`);
          await client.friends.removeFriend(friendCode);
          removed = true;
        } catch (err) {
          console.error(
            `[CleanupService] Failed to remove friend ${friendCode}:`,
            err,
          );
        }
        if (usingPoolEvictor) {
          try {
            await reportPoolEviction(botFriendCode, friendCode, removed);
          } catch (err) {
            console.warn(
              `[CleanupService] Failed to report eviction outcome for ${friendCode} (removed=${removed}):`,
              err,
            );
          }
        }
      }

      console.log(
        `[CleanupService] Bot ${botFriendCode} cleanup done: canceled ${requestsToCancel.length} sent requests, blocked ${requestsToBlock.length} accept requests, removed ${friendsToRemove.length} friends`,
      );
    });
  } catch (err) {
    console.error(
      `[CleanupService] Failed to cleanup for bot ${botFriendCode}:`,
      err,
    );
  }
}

function getCleanupIntervalMs(): number {
  const intervalMs = Number(
    process.env.CLEANUP_INTERVAL_MS ?? WORKER_DEFAULTS.cleanupIntervalMs,
  );

  return Number.isFinite(intervalMs) && intervalMs > 0
    ? intervalMs
    : WORKER_DEFAULTS.cleanupIntervalMs;
}
