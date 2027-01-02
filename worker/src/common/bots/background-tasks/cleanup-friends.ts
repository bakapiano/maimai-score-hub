/**
 * 清理服务
 * 负责清理不在活跃任务列表中的好友请求，并作为单写者执行后端 Friendship Lease Pool
 * 的两阶段 CAS 好友驱逐（claim-evictions -> removeFriend -> complete-eviction）。
 */

import type { BotManager, ManagedBot } from "../bot-manager.ts";
import {
  claimFriendshipEvictions,
  completeFriendshipEviction,
  getActiveFriendCodes,
} from "../../backend/jobs.ts";
import { DxnetMaintenanceError } from "../../maimai/infra/errors.ts";
import {
  REQUEST_PRIORITY_BACKGROUND,
  REQUEST_PRIORITY_EMERGENCY_CLEANUP,
} from "../../maimai/infra/request-priority.ts";
import { runWithRequestContext } from "../../maimai/infra/request-runtime.ts";
import { WORKER_DEFAULTS } from "../../config.ts";
import type { PeriodicTask } from "./index.ts";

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

export function createCleanupFriendsTask(manager: BotManager): PeriodicTask {
  return {
    name: "CleanupService",
    intervalMs: getCleanupIntervalMs(),
    run: () => runCleanup(manager),
  };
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
  if (manager.isUpstreamMaintenanceActive()) {
    return;
  }
  if (manager.isFriendScanFrozen()) {
    console.log(
      "[CleanupService] Friend scan freeze active; yielding cleanup cycle",
    );
    return;
  }

  cleanupRunning = true;
  console.log("[CleanupService] Starting cleanup...");

  try {
    const cachedFriendCount =
      manager.friendListSnapshots.getEffectiveFriendCount();
    await cleanupForBot(bot, {
      cachedFriendCount,
      shouldYield: () => manager.isFriendScanFrozen(),
      trackRemoveFriend: (fn) => manager.runTrackedRemoveFriend(fn),
    });
    console.log("[CleanupService] Cleanup completed");
  } catch (err) {
    if (err instanceof DxnetMaintenanceError) {
      console.warn(
        `[CleanupService] Paused due to upstream maintenance (${err.reason})`,
      );
      return;
    }
    console.error("[CleanupService] Cleanup failed:", err);
  } finally {
    cleanupRunning = false;
  }
}

export interface CleanupForBotOptions {
  cachedFriendCount?: number;
  shouldYield?: () => boolean;
  trackRemoveFriend?: <T>(fn: () => Promise<T>) => Promise<T>;
  getActiveFriendCodes?: (botFriendCode: string) => Promise<string[]>;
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
  const claimPoolEvictions =
    options.claimFriendshipEvictions ?? claimFriendshipEvictions;
  const reportPoolEviction =
    options.completeFriendshipEviction ?? completeFriendshipEviction;

  try {
    const scanPriority = resolveCleanupScanPriority(
      options.cachedFriendCount ?? 0,
    );
    const { sentRequests, acceptRequests, friendInfos, expectedCount } =
      await runWithRequestContext({ requestPriority: scanPriority }, async () => {
        const [sent, accept] = await Promise.all([
          client.friends.getSentRequests(),
          client.friends.getAcceptRequests(),
        ]);
        // Fetch paginated friend list sequentially after request pages so
        // /friend/invite/ and /friend/accept/ do not interleave with /friend/pages/.
        const detailed =
          typeof client.friends.getFriendListDetailed === "function"
            ? await client.friends.getFriendListDetailed()
            : {
                friends: await client.friends.getFriendList(),
                expectedCount: null,
              };
        return {
          sentRequests: sent,
          acceptRequests: accept,
          friendInfos: detailed.friends,
          expectedCount: detailed.expectedCount,
        };
      });
    const friends = friendInfos.map((f) => f.friendCode);
    const effectiveFriendCount = Math.max(friends.length, expectedCount ?? 0);

    console.log(
      `[CleanupService] Bot ${botFriendCode} has ${sentRequests.length} sent requests, ${acceptRequests.length} accept requests and ${friends.length} friends (expected=${expectedCount ?? friends.length}, scanPriority=${scanPriority})`,
    );

    const activeFriendCodes = await fetchActiveFriendCodes(botFriendCode);
    const activeSet = new Set(activeFriendCodes);

    console.log(
      `[CleanupService] Bot ${botFriendCode} has ${activeFriendCodes.length} active jobs`,
    );

    const removalPriority = resolveCleanupRemovalPriority(effectiveFriendCount);
    await runWithRequestContext(
      { requestPriority: removalPriority },
      async () => {
        // 1. 取消不在活跃列表中的已发送好友请求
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

        // 2. 拒绝不在活跃列表中的待接受好友请求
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

        // 3. Single-writer two-phase eviction via backend Friendship Lease Pool
        //    (fences candidates as `evicting` before DXNet removeFriend, then
        //    commits `absent` or rolls back to `active`).
        const friendsToRemove =
          friends.length > 0
            ? await claimPoolEvictions(
                botFriendCode,
                friendInfos.map((friend) => ({
                  friendCode: friend.friendCode,
                  userName: friend.userName ?? null,
                })),
              )
            : [];

        if (friendsToRemove.length > 0) {
          console.log(
            `[CleanupService] Bot ${botFriendCode} evicting ${friendsToRemove.length} friendships (priority=${removalPriority})`,
          );
        }

        let removedCount = 0;
        const shouldYield = options.shouldYield;
        const trackRemoveFriend =
          options.trackRemoveFriend ?? (<T>(fn: () => Promise<T>) => fn());
        for (let idx = 0; idx < friendsToRemove.length; idx++) {
          if (shouldYield?.()) {
            const remaining = friendsToRemove.slice(idx);
            console.log(
              `[CleanupService] Bot ${botFriendCode} yielding eviction loop for friend scan freeze; rolling back ${remaining.length} remaining friendships`,
            );
            for (const remainingCode of remaining) {
              try {
                await reportPoolEviction(botFriendCode, remainingCode, false);
              } catch (err) {
                console.warn(
                  `[CleanupService] Failed to roll back yielded eviction for ${remainingCode}:`,
                  err,
                );
              }
            }
            break;
          }
          const friendCode = friendsToRemove[idx];
          let removed = false;
          try {
            console.log(`[CleanupService] Removing friend ${friendCode}`);
            await trackRemoveFriend(() =>
              client.friends.removeFriend(friendCode),
            );
            removed = true;
            removedCount += 1;
          } catch (err) {
            console.error(
              `[CleanupService] Failed to remove friend ${friendCode}:`,
              err,
            );
          }
          try {
            await reportPoolEviction(botFriendCode, friendCode, removed);
          } catch (err) {
            console.warn(
              `[CleanupService] Failed to report eviction outcome for ${friendCode} (removed=${removed}):`,
              err,
            );
          }
        }

        console.log(
          `[CleanupService] Bot ${botFriendCode} cleanup done: canceled ${requestsToCancel.length} sent requests, blocked ${requestsToBlock.length} accept requests, removed ${removedCount} friends`,
        );
      },
    );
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
