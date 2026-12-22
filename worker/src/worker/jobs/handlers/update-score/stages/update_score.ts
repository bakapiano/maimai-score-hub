import { DXNET_DEFAULT_DIFFICULTIES } from "@maimai-score-hub/shared";
import type { Job, UpdateScoreResult } from "../../../../../common/types.ts";
import { FriendVsFriendshipUnconfirmedError } from "../../../../../common/maimai/score-api.ts";
import { requiredFriendCode } from "../../common.ts";
import type { JobExecutionContext } from "../../index.ts";
import { ScoreAggregator } from "./score-aggregator.ts";

export const CABINET_FRIENDSHIP_RETRY_DELAYS_MS = [0, 2_000, 5_000] as const;
export const CABINET_FRIENDSHIP_UNCONFIRMED_MESSAGE =
  "Cabinet friendship could not be confirmed on DXNet";

export function hasPreparedCabinetFriendship(
  job: Pick<Job, "routing" | "cabinetFriendshipStatus">,
): boolean {
  return (
    job.routing?.assignmentMode === "claim" ||
    ["ready", "uncertain"].includes(job.cabinetFriendshipStatus ?? "")
  );
}

/**
 * Bound QR users' temporary cabinet friendships (added via SDGB addRival)
 * are removed immediately after score scraping completes so the bot friend
 * list never accumulates toward DXNet's 100-friend cap. Unbound manual-friend
 * users (pinned + cabinetFriendshipStatus='not_required') are kept for LRU reuse.
 */
export function shouldRemoveTemporaryCabinetFriend(
  job: Pick<Job, "routing" | "cabinetFriendshipStatus">,
): boolean {
  return hasPreparedCabinetFriendship(job);
}

export function usesOptimisticFcfsFriendshipCheck(
  job: Pick<
    Job,
    | "fcfsOnly"
    | "routing"
    | "cabinetFriendshipStatus"
    | "scoreFetchTargets"
    | "musicIds"
  >,
): boolean {
  return (
    job.fcfsOnly === true &&
    hasPreparedCabinetFriendship(job) &&
    !(job.scoreFetchTargets?.length || job.musicIds?.length)
  );
}

export function resolveUpdateDifficulties(
  diffs: number[] | null | undefined,
): readonly number[] {
  if (!Array.isArray(diffs) || diffs.length === 0) {
    return DXNET_DEFAULT_DIFFICULTIES;
  }
  return [...new Set(diffs.filter((d) => Number.isInteger(d)))].sort(
    (a, b) => a - b,
  );
}

export async function updateScore(ctx: JobExecutionContext): Promise<void> {
  console.log(`[JobHandler] Job ${ctx.job.id}: Updating scores...`);
  const updateScoreStartTime = Date.now();

  const friendCode = requiredFriendCode(ctx);
  const targets = ctx.job.scoreFetchTargets ?? [];
  const difficulties = targets.length
    ? [...new Set(targets.map((target) => target.diff))].sort((a, b) => a - b)
    : resolveUpdateDifficulties(ctx.job.diffsToScrape);
  const totalDiffs = difficulties.length;
  let completedCount = 0;

  await ctx.applyPatch({
    scoreProgress: { completedDiffs: [], totalDiffs },
    updatedAt: new Date(),
  });

  console.log(
    `[JobHandler] Job ${ctx.job.id}: Fetching scores for diffs [${difficulties.join(",")}] targets=${targets.length} fcfsOnly=${ctx.job.fcfsOnly === true}...`,
  );
  const optimisticFcfs =
    !targets.length && usesOptimisticFcfsFriendshipCheck(ctx.job);
  let firstDiffConfirmed = false;
  const scoreAggregator = new ScoreAggregator(ctx.client);
  let aggregated: UpdateScoreResult;
  try {
    aggregated = await scoreAggregator.fetchAndAggregate(friendCode, {
      jobId: ctx.job.id,
      difficulties,
      targets,
      fcfsOnly: ctx.job.fcfsOnly === true,
      ...(optimisticFcfs
        ? {
            firstDiffUnconfirmedRetryDelaysMs:
              CABINET_FRIENDSHIP_RETRY_DELAYS_MS,
            sleep: (ms) => ctx.sleep(ms),
          }
        : {}),
      ...(targets.length
        ? {}
        : {
            onDiffCompleted: async (diff: number) => {
              firstDiffConfirmed = true;
              completedCount++;
              console.log(
                `[JobHandler] Job ${ctx.job.id}: Diff ${diff} completed (${completedCount}/${totalDiffs})`,
              );
              await ctx.applyPatch({
                addCompletedDiff: diff,
                updatedAt: new Date(),
              });
            },
          }),
    });
  } catch (error) {
    if (
      optimisticFcfs &&
      !firstDiffConfirmed &&
      error instanceof FriendVsFriendshipUnconfirmedError
    ) {
      await ctx.fail(CABINET_FRIENDSHIP_UNCONFIRMED_MESSAGE, {
        errorCode: "cabinet_friendship_unconfirmed",
        updatedAt: new Date(),
      });
      return;
    }
    throw error;
  }

  if (targets.length) {
    for (const diff of difficulties) {
      await ctx.applyPatch({ addCompletedDiff: diff, updatedAt: new Date() });
    }
  }

  const updateScoreDuration = Date.now() - updateScoreStartTime;
  await ctx.applyPatch({
    result: aggregated,
    status: "completed",
    error: null,
    updateScoreDuration,
    updatedAt: new Date(),
  });

  const cost = ctx.job.updatedAt.getTime() - ctx.job.createdAt.getTime();
  console.log(`[JobHandler] Job ${ctx.job.id}: Completed! Cost: ${cost}ms`);

  if (
    shouldRemoveTemporaryCabinetFriend(ctx.job) &&
    !ctx.shouldKeepTemporaryFriend?.(friendCode) &&
    typeof ctx.client.friends?.removeFriend === "function"
  ) {
    try {
      await ctx.client.friends.removeFriend(friendCode);
    } catch (err) {
      console.warn(
        `[JobHandler] Job ${ctx.job.id}: Best-effort temporary friend removal failed for ${friendCode}:`,
        err,
      );
    }
  }
}
