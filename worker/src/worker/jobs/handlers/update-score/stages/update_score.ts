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
 * Friendship eviction is now owned exclusively by the backend-fenced
 * Friendship Lease Pool Evictor (`CleanupService`). `update_score` releases
 * its lease on completion and never deletes friends inline.
 */
export function shouldRemoveTemporaryCabinetFriend(): boolean {
  return false;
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
  const runFetch = () =>
    scoreAggregator.fetchAndAggregate(friendCode, {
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

  let aggregated: UpdateScoreResult;
  try {
    aggregated = await runFetch();
  } catch (error) {
    if (
      !firstDiffConfirmed &&
      error instanceof FriendVsFriendshipUnconfirmedError
    ) {
      const healed = await trySelfHealCabinetFriendship(ctx, friendCode);
      if (healed === "failed") {
        return;
      }
      if (healed === "healed") {
        try {
          aggregated = await runFetch();
        } catch (retryError) {
          if (retryError instanceof FriendVsFriendshipUnconfirmedError) {
            await ctx.fail(CABINET_FRIENDSHIP_UNCONFIRMED_MESSAGE, {
              errorCode: "cabinet_friendship_unconfirmed",
              updatedAt: new Date(),
            });
            return;
          }
          throw retryError;
        }
      } else if (optimisticFcfs) {
        await ctx.fail(CABINET_FRIENDSHIP_UNCONFIRMED_MESSAGE, {
          errorCode: "cabinet_friendship_unconfirmed",
          updatedAt: new Date(),
        });
        return;
      } else {
        throw error;
      }
    } else {
      throw error;
    }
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
}

/**
 * Bad-connection self-heal for pooled friendships: when DXNet reports
 * `friend_vs_block` missing on the first diff (e.g. the user manually unfriended
 * the bot while the pooled connection was still `active`), ask backend to force
 * a one-shot `addRival` reconnect if the user has a bound `cabinetUserId`.
 */
async function trySelfHealCabinetFriendship(
  ctx: JobExecutionContext,
  friendCode: string,
): Promise<"healed" | "failed" | "skipped"> {
  if (
    !ctx.ensureCabinetFriendship ||
    hasPreparedCabinetFriendship(ctx.job)
  ) {
    return "skipped";
  }
  let status: Job["cabinetFriendshipStatus"];
  try {
    status = await ctx.ensureCabinetFriendship({ force: true });
  } catch (err) {
    console.warn(
      `[JobHandler] Job ${ctx.job.id}: Self-heal prepareCabinetFriendship skipped/failed for ${friendCode}:`,
      err,
    );
    return "skipped";
  }
  if (status === "failed") {
    return "failed";
  }
  if (status !== "ready" && status !== "uncertain") {
    return "skipped";
  }
  console.log(
    `[JobHandler] Job ${ctx.job.id}: Self-healed pooled friendship for ${friendCode} (status=${status}); confirming on DXNet`,
  );
  for (const delayMs of CABINET_FRIENDSHIP_RETRY_DELAYS_MS) {
    if (delayMs > 0) await ctx.sleep(delayMs);
    const isFriend =
      typeof ctx.client.friends?.inspectFriendBySearchPage === "function"
        ? (await ctx.client.friends.inspectFriendBySearchPage(friendCode))
            .isFriend
        : typeof ctx.client.friends?.isFriend === "function"
          ? await ctx.client.friends.isFriend(friendCode)
          : true;
    if (isFriend) {
      return "healed";
    }
  }
  await ctx.fail(CABINET_FRIENDSHIP_UNCONFIRMED_MESSAGE, {
    errorCode: "cabinet_friendship_unconfirmed",
    updatedAt: new Date(),
  });
  return "failed";
}
