import assert from "node:assert/strict";
import test from "node:test";

import type { Job, JobPatch, UserProfile } from "../common/types.ts";
import type { JobExecutionContext } from "../worker/jobs/handlers/index.ts";
import { updateScoreJobHandler } from "../worker/jobs/handlers/update-score/index.ts";

const sampleProfile: UserProfile = {
  avatarUrl: "https://example.com/avatar.png",
  title: "Test Title",
  titleColor: "normal",
  username: "TestPlayer",
  rating: 15000,
  ratingBgUrl: null,
  courseRankUrl: null,
  classRankUrl: null,
  awakeningCount: 3,
};

test("update-score claim verifies friendship before scraping", async () => {
  const harness = createHarness({
    jobType: "update_score",
    deliveryMode: "shared",
    isFriend: false,
  });

  assert.equal(
    await updateScoreJobHandler.preflight?.(harness.ctx),
    "complete_delivery",
  );
  assert.equal(harness.friendChecks, 3);
  assert.deepEqual(harness.sleeps, [2_000, 5_000]);
  assert.equal(
    harness.patches.at(-1)?.errorCode,
    "cabinet_friendship_unconfirmed",
  );
  assert.equal(harness.ctx.job.status, "failed");
});

test("update-score claim continues once friendship is visible (legacy isFriend fallback)", async () => {
  const harness = createHarness({
    jobType: "update_score",
    deliveryMode: "shared",
    isFriend: true,
  });

  assert.equal(
    await updateScoreJobHandler.preflight?.(harness.ctx),
    "continue",
  );
  assert.equal(harness.friendChecks, 1);
  assert.deepEqual(harness.sleeps, []);
  assert.deepEqual(harness.patches, []);
});

test("pinned cabinet fallback also verifies the prepared friendship", async () => {
  const harness = createHarness({
    jobType: "update_score",
    deliveryMode: "pinned",
    assignmentMode: "pinned",
    cabinetFriendshipStatus: "ready",
    isFriend: false,
  });

  assert.equal(
    await updateScoreJobHandler.preflight?.(harness.ctx),
    "complete_delivery",
  );
  assert.equal(
    harness.patches.at(-1)?.errorCode,
    "cabinet_friendship_unconfirmed",
  );
});

test("manual claim job uses a single friendSearch for preflight + prepare", async () => {
  const harness = createHarness({
    jobType: "update_score",
    deliveryMode: "shared",
    useInspect: true,
    isFriend: true,
    inspectedProfile: sampleProfile,
  });

  assert.equal(
    await updateScoreJobHandler.preflight?.(harness.ctx),
    "continue",
  );
  await updateScoreJobHandler.prepare?.(harness.ctx);

  assert.equal(harness.friendChecks, 1);
  assert.equal(harness.profileFetches, 0);
  assert.deepEqual(harness.ctx.job.profile, sampleProfile);
  assert.equal(harness.patches.length, 1);
  assert.deepEqual(harness.patches[0]?.profile, sampleProfile);
});

test("manual claim job does not re-patch profile when already present", async () => {
  const harness = createHarness({
    jobType: "update_score",
    deliveryMode: "shared",
    useInspect: true,
    isFriend: true,
    inspectedProfile: sampleProfile,
    initialProfile: sampleProfile,
  });

  assert.equal(
    await updateScoreJobHandler.preflight?.(harness.ctx),
    "continue",
  );
  await updateScoreJobHandler.prepare?.(harness.ctx);

  assert.equal(harness.friendChecks, 1);
  assert.equal(harness.profileFetches, 0);
  assert.deepEqual(harness.patches, []);
});

test("whole-diff fcfsOnly claim job skips preflight and prepareTargetProfile", async () => {
  const harness = createHarness({
    jobType: "update_score",
    deliveryMode: "shared",
    useInspect: true,
    fcfsOnly: true,
    isFriend: false,
  });

  assert.equal(
    await updateScoreJobHandler.preflight?.(harness.ctx),
    "continue",
  );
  await updateScoreJobHandler.prepare?.(harness.ctx);

  assert.equal(harness.friendChecks, 0);
  assert.equal(harness.profileFetches, 0);
  assert.deepEqual(harness.sleeps, []);
  assert.deepEqual(harness.patches, []);
});

test("whole-diff fcfsOnly pinned cabinet job also skips preflight and prepare", async () => {
  const harness = createHarness({
    jobType: "update_score",
    deliveryMode: "pinned",
    assignmentMode: "pinned",
    cabinetFriendshipStatus: "uncertain",
    useInspect: true,
    fcfsOnly: true,
    isFriend: false,
  });

  assert.equal(
    await updateScoreJobHandler.preflight?.(harness.ctx),
    "continue",
  );
  await updateScoreJobHandler.prepare?.(harness.ctx);

  assert.equal(harness.friendChecks, 0);
  assert.equal(harness.profileFetches, 0);
});

test("targeted fcfsOnly claim job keeps preflight friendship check and skips profile", async () => {
  const harness = createHarness({
    jobType: "update_score",
    deliveryMode: "shared",
    useInspect: true,
    fcfsOnly: true,
    isFriend: true,
    inspectedProfile: sampleProfile,
    scoreFetchTargets: [
      {
        musicId: "100_3",
        title: "Song",
        type: "dx",
        category: "舞萌",
        diff: 3,
        genre: 105,
        level: 19,
      },
    ],
  });

  assert.equal(
    await updateScoreJobHandler.preflight?.(harness.ctx),
    "continue",
  );
  await updateScoreJobHandler.prepare?.(harness.ctx);

  assert.equal(harness.friendChecks, 1);
  assert.equal(harness.profileFetches, 0);
  assert.deepEqual(harness.patches, []);
});

test("musicIds-scoped fcfsOnly claim job keeps preflight friendship check", async () => {
  const harness = createHarness({
    jobType: "update_score",
    deliveryMode: "shared",
    useInspect: true,
    fcfsOnly: true,
    isFriend: false,
    musicIds: ["100_3"],
  });

  assert.equal(
    await updateScoreJobHandler.preflight?.(harness.ctx),
    "complete_delivery",
  );
  assert.equal(harness.friendChecks, 3);
  assert.deepEqual(harness.sleeps, [2_000, 5_000]);
  assert.equal(
    harness.patches.at(-1)?.errorCode,
    "cabinet_friendship_unconfirmed",
  );
});

function createHarness(input: {
  jobType: "update_score";
  deliveryMode: "shared" | "pinned";
  assignmentMode?: "claim" | "pinned";
  cabinetFriendshipStatus?: Job["cabinetFriendshipStatus"];
  fcfsOnly?: boolean;
  scoreFetchTargets?: Job["scoreFetchTargets"];
  musicIds?: Job["musicIds"];
  isFriend?: boolean;
  useInspect?: boolean;
  inspectedProfile?: UserProfile | null;
  initialProfile?: UserProfile;
}) {
  const patches: JobPatch[] = [];
  const sleeps: number[] = [];
  let friendChecks = 0;
  let profileFetches = 0;
  const job = {
    id: "preflight-job",
    friendCode: "123456789012345",
    jobType: input.jobType,
    status: "processing",
    stage: input.jobType,
    fcfsOnly: input.fcfsOnly,
    scoreFetchTargets: input.scoreFetchTargets,
    musicIds: input.musicIds,
    profile: input.initialProfile,
    routing: {
      version: 2,
      deliveryEpoch: 1,
      source: "user_sync",
      lane: "user_sync",
      assignmentMode: input.assignmentMode ?? "claim",
      deliveryMode: input.deliveryMode,
    },
    cabinetFriendshipStatus: input.cabinetFriendshipStatus,
  } as Job;

  const applyPatch = async (patch: JobPatch): Promise<Job> => {
    patches.push(patch);
    Object.assign(job, patch);
    return job;
  };
  const friends: Record<string, unknown> = {
    isFriend: async () => {
      friendChecks += 1;
      return input.isFriend ?? true;
    },
  };
  if (input.useInspect) {
    friends.inspectFriendBySearchPage = async () => {
      friendChecks += 1;
      return {
        isFriend: input.isFriend ?? true,
        profile: input.inspectedProfile ?? null,
      };
    };
  }
  const ctx = {
    job,
    client: {
      friends,
      profiles: {
        getUserProfile: async () => {
          profileFetches += 1;
          return sampleProfile;
        },
      },
    },
    applyPatch,
    transitionTo: async () => job,
    delay: async () => job,
    fail: async (error: string, patch: JobPatch = {}) => {
      const next = {
        ...patch,
        status: "failed" as const,
        error,
        runAt: null,
      };
      await applyPatch(next);
      return job;
    },
    completeJob: async () => undefined,
    sleep: async (ms: number) => {
      sleeps.push(ms);
    },
  } as unknown as JobExecutionContext;

  return {
    ctx,
    patches,
    sleeps,
    get friendChecks() {
      return friendChecks;
    },
    get profileFetches() {
      return profileFetches;
    },
  };
}
