import {
  acquireFriendScanFreeze,
  releaseFriendScanFreeze,
} from "../../../../../common/backend/jobs.ts";
import {
  reportBotSnapshot,
  toBotStatusFriend,
} from "../../../../../common/bots/background-tasks/status-report.ts";
import {
  botManager,
  type BotManager,
} from "../../../../../common/bots/bot-manager.ts";
import type { FriendInfo } from "../../../../../common/types.ts";
import type { JobExecutionContext } from "../../index.ts";

const SCAN_FREEZE_TTL_MS = 15_000;
const SCAN_FREEZE_WAIT_TIMEOUT_MS = 10_000;
const SCAN_FREEZE_DRAIN_TIMEOUT_MS = 3_000;
const PARTIAL_UNION_RETRY_DELAY_MS = 300;

export interface GetFullFriendListDeps {
  manager?: BotManager;
  acquireFreeze?: typeof acquireFriendScanFreeze;
  releaseFreeze?: typeof releaseFriendScanFreeze;
  reportSnapshot?: (manager: BotManager) => Promise<void>;
}

export async function getFullFriendList(
  ctx: JobExecutionContext,
): Promise<void> {
  await runGetFullFriendListWithFreeze(ctx);
}

export async function runGetFullFriendListWithFreeze(
  ctx: JobExecutionContext,
  deps: GetFullFriendListDeps = {},
): Promise<void> {
  const botFriendCode = ctx.job.botUserFriendCode;
  if (!botFriendCode) {
    throw new Error("get_full_friend_list requires botUserFriendCode");
  }

  const manager = deps.manager ?? botManager;
  const acquireFreeze = deps.acquireFreeze ?? acquireFriendScanFreeze;
  const releaseFreeze = deps.releaseFreeze ?? releaseFriendScanFreeze;
  const reportSnapshot = deps.reportSnapshot ?? reportBotSnapshot;
  const holderId = `job:${ctx.job.id}`;

  // Freeze local background mutations first, then freeze backend Redis & drain
  // any in-flight `addRival` / `removeFriend` calls before paginating DXNet.
  manager.beginLocalFriendScanFreeze();
  try {
    const [freezeRes, localDrained] = await Promise.all([
      acquireFreeze(botFriendCode, holderId, {
        ttlMs: SCAN_FREEZE_TTL_MS,
        waitTimeoutMs: SCAN_FREEZE_WAIT_TIMEOUT_MS,
        drainTimeoutMs: SCAN_FREEZE_DRAIN_TIMEOUT_MS,
      }),
      manager.waitForLocalRemoveFriendDrain(SCAN_FREEZE_DRAIN_TIMEOUT_MS),
    ]);
    if (!freezeRes.acquired || !freezeRes.drained || !localDrained) {
      console.warn(
        `[GetFullFriendList] Proceeding after partial freeze/drain for bot=${botFriendCode} job=${ctx.job.id} acquired=${freezeRes.acquired} backendDrained=${freezeRes.drained} inFlight=${freezeRes.inFlightRemaining} localDrained=${localDrained}`,
      );
    }

    const first = await ctx.client.friends.getFriendListDetailed();
    const mergedMap = new Map<string, FriendInfo>();
    for (const friend of first.friends) {
      mergedMap.set(friend.friendCode, friend);
    }
    const startedAt = first.startedAt;
    let expectedCount = first.expectedCount;
    let isComplete = first.isComplete;

    if (!isComplete) {
      console.warn(
        `[GetFullFriendList] First scan incomplete (count=${first.friends.length} expected=${expectedCount ?? "unknown"}); retrying once to union`,
      );
      await ctx.sleep(PARTIAL_UNION_RETRY_DELAY_MS);
      const retry = await ctx.client.friends.getFriendListDetailed();
      for (const friend of retry.friends) {
        mergedMap.set(friend.friendCode, friend);
      }
      expectedCount = retry.expectedCount ?? expectedCount;
      isComplete =
        retry.isComplete ||
        (expectedCount !== null &&
          mergedMap.size >= Math.max(1, expectedCount - 2));
    }

    const mergedFriends = [...mergedMap.values()];
    if (isComplete) {
      // Preserve PR #135: only overwrite the global snapshot when complete.
      manager.friendListSnapshots.replace(mergedFriends, startedAt);
      await reportSnapshot(manager);
    } else {
      console.warn(
        `[GetFullFriendList] Union scan still incomplete (count=${mergedFriends.length} expected=${expectedCount ?? "unknown"}); skipping global snapshot overwrite and returning union in job.result.friends`,
      );
    }

    await ctx.applyPatch({
      result: {
        friendCount: mergedFriends.length,
        friendsUpdatedAt: startedAt.toISOString(),
        isComplete,
        expectedCount,
        friends: mergedFriends.map(toBotStatusFriend),
      },
      updatedAt: new Date(),
    });
    await ctx.completeJob();
  } finally {
    await releaseFreeze(botFriendCode, holderId).catch((err) => {
      console.warn(
        `[GetFullFriendList] Failed to release scan freeze for bot=${botFriendCode} job=${ctx.job.id}:`,
        err,
      );
    });
    manager.endLocalFriendScanFreeze();
  }
}
