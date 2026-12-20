import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { MAIMAI_URLS } from "../common/maimai/constants.ts";
import { MaimaiFriendApi } from "../common/maimai/friend-api.ts";
import {
  CookieExpiredError,
  NonRetryableError,
} from "../common/maimai/infra/errors.ts";
import type { MaimaiHttpClient } from "../common/maimai/infra/http-client.ts";
import type { MaimaiPageRequest } from "../common/maimai/infra/request-policy.ts";
import {
  FriendVsFriendshipUnconfirmedError,
  MaimaiScoreApi,
} from "../common/maimai/score-api.ts";
import type { FriendVsSong, Job, JobPatch } from "../common/types.ts";
import type { JobExecutionContext } from "../worker/jobs/handlers/index.ts";
import { updateScore } from "../worker/jobs/handlers/update-score/stages/update_score.ts";

const here = dirname(fileURLToPath(import.meta.url));
const friendFixture = resolve(
  here,
  "fixtures/friend-search-friend-634142510810999.html",
);
const noneFixture = resolve(
  here,
  "fixtures/friend-search-none-634142510810999.html",
);

test("inspectFriendBySearchPage parses friendship and profile in one HTTP request", async () => {
  const friendHtml = await readFile(friendFixture, "utf-8");
  const noneHtml = await readFile(noneFixture, "utf-8");
  const urls: string[] = [];
  const recorded: Array<{ friendCode: string; isFriend: boolean }> = [];

  const createFriendApi = (html: string) =>
    new MaimaiFriendApi(
      {
        requestPage: async (request: MaimaiPageRequest) => {
          urls.push(request.url);
          return {
            url: request.url,
            finalUrl: request.url,
            status: 200,
            body: html,
            response: new Response(html, { status: 200 }),
          };
        },
      } as MaimaiHttpClient,
      {
        onFriendRelationChecked: (friendCode, isFriend) => {
          recorded.push({ friendCode, isFriend });
        },
      },
    );

  const friendResult = await createFriendApi(
    friendHtml,
  ).inspectFriendBySearchPage("634142510810999");
  assert.equal(friendResult.isFriend, true);
  assert.ok(friendResult.profile !== null);
  assert.ok(friendResult.profile.username);

  const noneResult = await createFriendApi(noneHtml).inspectFriendBySearchPage(
    "634142510810999",
  );
  assert.equal(noneResult.isFriend, false);
  assert.ok(noneResult.profile !== null);

  assert.deepEqual(urls, [
    MAIMAI_URLS.friendSearch("634142510810999"),
    MAIMAI_URLS.friendSearch("634142510810999"),
  ]);
  assert.deepEqual(recorded, [
    { friendCode: "634142510810999", isFriend: true },
    { friendCode: "634142510810999", isFriend: false },
  ]);
});

test("getFriendVS throws FriendVsFriendshipUnconfirmedError without genre fallback when friend_vs_block is absent", async () => {
  let requests = 0;
  const api = new MaimaiScoreApi({
    requestPage: async (request: MaimaiPageRequest) => {
      requests += 1;
      const body = "<html><body><div>No friend VS block</div></body></html>";
      request.policy?.assertBody?.(body);
      return {
        url: request.url,
        finalUrl: request.url,
        status: 200,
        body,
        response: new Response(body, { status: 200 }),
      };
    },
  } as MaimaiHttpClient);

  let caught: unknown = null;
  try {
    await api.getFriendVS("123456789012345", 2, 2);
  } catch (err) {
    caught = err;
  }

  assert.ok(caught instanceof FriendVsFriendshipUnconfirmedError);
  assert.ok(caught instanceof NonRetryableError);
  assert.equal(requests, 1);
});

test("optimistic fcfsOnly runs first diff sequentially with retry before launching remaining diffs", async () => {
  const startedDiffs: number[] = [];
  let firstDiffAttempts = 0;
  let releaseSecondDiff!: () => void;
  const secondDiffGate = new Promise<void>((resolve) => {
    releaseSecondDiff = resolve;
  });
  let inFlightAfterFirst = 0;
  let maxConcurrentAfterFirst = 0;

  const harness = createUpdateScoreHarness({
    diffsToScrape: [2, 3, 4],
    fcfsOnly: true,
    assignmentMode: "claim",
    getFriendVS: async (_friendCode, scoreType, diff) => {
      assert.equal(scoreType, 2);
      startedDiffs.push(diff);
      if (diff === 2) {
        firstDiffAttempts += 1;
        // Remaining diffs must NOT start while diff 2 is still retrying
        assert.deepEqual(
          startedDiffs.filter((d) => d !== 2),
          [],
        );
        if (firstDiffAttempts < 3) {
          throw new FriendVsFriendshipUnconfirmedError();
        }
        return [makeSong(diff)];
      }

      inFlightAfterFirst += 1;
      maxConcurrentAfterFirst = Math.max(
        maxConcurrentAfterFirst,
        inFlightAfterFirst,
      );
      if (diff === 3) {
        // Yield so diff 4 can start concurrently
        await Promise.resolve();
        releaseSecondDiff();
      } else {
        await secondDiffGate;
      }
      inFlightAfterFirst -= 1;
      return [makeSong(diff)];
    },
  });

  await updateScore(harness.ctx);

  assert.equal(firstDiffAttempts, 3);
  assert.deepEqual(harness.sleeps, [2_000, 5_000]);
  assert.equal(startedDiffs[0], 2);
  assert.equal(startedDiffs[1], 2);
  assert.equal(startedDiffs[2], 2);
  assert.deepEqual(startedDiffs.slice(3).sort((a, b) => a - b), [3, 4]);
  assert.equal(maxConcurrentAfterFirst, 2);

  const completedDiffs = harness.patches
    .map((patch) => patch.addCompletedDiff)
    .filter((diff): diff is number => diff !== undefined);
  assert.deepEqual(completedDiffs, [2, 3, 4]);
  assert.equal(harness.ctx.job.status, "completed");
});

test("optimistic fcfsOnly fails cleanly with cabinet_friendship_unconfirmed after 3 unconfirmed attempts", async () => {
  const calledDiffs: number[] = [];
  const harness = createUpdateScoreHarness({
    diffsToScrape: [2, 3, 4, 10],
    fcfsOnly: true,
    assignmentMode: "pinned",
    cabinetFriendshipStatus: "ready",
    getFriendVS: async (_friendCode, _scoreType, diff) => {
      calledDiffs.push(diff);
      throw new FriendVsFriendshipUnconfirmedError();
    },
  });

  await updateScore(harness.ctx);

  assert.deepEqual(calledDiffs, [2, 2, 2]);
  assert.deepEqual(harness.sleeps, [2_000, 5_000]);
  assert.equal(harness.ctx.job.status, "failed");
  assert.equal(
    harness.ctx.job.error,
    "Cabinet friendship could not be confirmed on DXNet",
  );
  assert.equal(
    harness.patches.at(-1)?.errorCode,
    "cabinet_friendship_unconfirmed",
  );
  assert.equal(
    harness.patches.some((patch) => patch.status === "completed"),
    false,
  );
});

test("optimistic fcfsOnly does not retry non-friendship errors on the first diff", async () => {
  let calls = 0;
  const harness = createUpdateScoreHarness({
    diffsToScrape: [2, 3],
    fcfsOnly: true,
    assignmentMode: "claim",
    getFriendVS: async () => {
      calls += 1;
      throw new CookieExpiredError();
    },
  });

  await assert.rejects(() => updateScore(harness.ctx), CookieExpiredError);
  assert.equal(calls, 1);
  assert.deepEqual(harness.sleeps, []);
});

test("optimistic fcfsOnly does not convert later-diff unconfirmed errors into preflight failure", async () => {
  const harness = createUpdateScoreHarness({
    diffsToScrape: [2, 3],
    fcfsOnly: true,
    assignmentMode: "claim",
    getFriendVS: async (_friendCode, _scoreType, diff) => {
      if (diff === 2) return [makeSong(2)];
      throw new FriendVsFriendshipUnconfirmedError();
    },
  });

  await assert.rejects(
    () => updateScore(harness.ctx),
    FriendVsFriendshipUnconfirmedError,
  );
  assert.deepEqual(harness.sleeps, []);
  assert.equal(
    harness.patches.some(
      (patch) => patch.errorCode === "cabinet_friendship_unconfirmed",
    ),
    false,
  );
});

function makeSong(diff: number): FriendVsSong {
  return {
    level: "13",
    name: `Song-${diff}`,
    score: "100.0000%",
    category: "舞萌",
    type: "dx",
    fc: "fc",
    fs: "fs",
    diff,
  };
}

function createUpdateScoreHarness(input: {
  diffsToScrape: number[];
  fcfsOnly: boolean;
  assignmentMode: "claim" | "pinned";
  cabinetFriendshipStatus?: Job["cabinetFriendshipStatus"];
  getFriendVS: (
    friendCode: string,
    scoreType: 1 | 2,
    diff: number,
  ) => Promise<FriendVsSong[]>;
}) {
  const patches: JobPatch[] = [];
  const sleeps: number[] = [];
  const now = new Date();
  const job = {
    id: "opt-fcfs-job",
    friendCode: "123456789012345",
    jobType: "update_score",
    status: "processing",
    stage: "update_score",
    diffsToScrape: input.diffsToScrape,
    fcfsOnly: input.fcfsOnly,
    routing: {
      version: 2,
      deliveryEpoch: 1,
      source: "auto_update",
      lane: "background",
      assignmentMode: input.assignmentMode,
      deliveryMode: input.assignmentMode === "claim" ? "shared" : "pinned",
    },
    cabinetFriendshipStatus: input.cabinetFriendshipStatus,
    createdAt: now,
    updatedAt: now,
  } as Job;

  const applyPatch = async (patch: JobPatch): Promise<Job> => {
    patches.push(patch);
    Object.assign(job, patch, {
      updatedAt:
        patch.updatedAt instanceof Date ? patch.updatedAt : new Date(),
    });
    return job;
  };

  const ctx = {
    job,
    client: {
      scores: {
        getFriendVS: input.getFriendVS,
      },
    },
    applyPatch,
    transitionTo: async () => job,
    delay: async () => job,
    fail: async (error: string, patch: JobPatch = {}) => {
      await applyPatch({
        ...patch,
        status: "failed",
        error,
        runAt: null,
      });
      return job;
    },
    completeJob: async () => undefined,
    sleep: async (ms: number) => {
      sleeps.push(ms);
    },
  } as unknown as JobExecutionContext;

  return { ctx, patches, sleeps };
}
