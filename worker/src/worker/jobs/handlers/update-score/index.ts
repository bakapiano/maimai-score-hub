import type {
  JobExecutionContext,
  JobPreflightResult,
  JobTypeHandler,
} from "../index.ts";

import { prepareTargetProfile, requiredFriendCode } from "../common.ts";
import {
  CABINET_FRIENDSHIP_RETRY_DELAYS_MS,
  CABINET_FRIENDSHIP_UNCONFIRMED_MESSAGE,
  hasPreparedCabinetFriendship,
  updateScore,
  usesOptimisticFcfsFriendshipCheck,
} from "./stages/update_score.ts";

export const updateScoreJobHandler: JobTypeHandler = {
  preflight: preflightClaimFriendship,
  prepare: prepareTargetProfile,
  execute: handleUpdateScoreJob,
};

async function preflightClaimFriendship(
  ctx: JobExecutionContext,
): Promise<JobPreflightResult> {
  if (!hasPreparedCabinetFriendship(ctx.job)) {
    return "continue";
  }

  if (usesOptimisticFcfsFriendshipCheck(ctx.job)) {
    return "continue";
  }

  const friendCode = requiredFriendCode(ctx);
  for (const delayMs of CABINET_FRIENDSHIP_RETRY_DELAYS_MS) {
    if (delayMs > 0) await ctx.sleep(delayMs);
    const inspection =
      typeof ctx.client.friends.inspectFriendBySearchPage === "function"
        ? await ctx.client.friends.inspectFriendBySearchPage(friendCode)
        : {
            isFriend: await ctx.client.friends.isFriend(friendCode),
            profile: null,
          };
    if (inspection.isFriend) {
      if (
        ctx.job.fcfsOnly !== true &&
        inspection.profile &&
        !ctx.job.profile
      ) {
        await ctx.applyPatch({
          profile: inspection.profile,
          updatedAt: new Date(),
        });
      }
      return "continue";
    }
  }

  await ctx.fail(CABINET_FRIENDSHIP_UNCONFIRMED_MESSAGE, {
    errorCode: "cabinet_friendship_unconfirmed",
    updatedAt: new Date(),
  });
  return "complete_delivery";
}

export async function handleUpdateScoreJob(
  ctx: JobExecutionContext,
): Promise<void> {
  switch (ctx.job.stage) {
    case "update_score":
      await updateScore(ctx);
      return;
    default:
      throw new Error(`update_score does not support stage ${ctx.job.stage}`);
  }
}
