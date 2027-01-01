import assert from "node:assert/strict";
import test from "node:test";
import { CookieJar } from "tough-cookie";

import {
  cleanupForBot,
  CLEANUP_HIGH_WATERMARK_FRIENDS,
} from "../common/bots/background-tasks/cleanup-friends.ts";
import { FriendListSnapshotStore } from "../common/bots/stores/friend-list-snapshot-store.ts";
import { MaimaiClient } from "../common/maimai/client.ts";
import { MAIMAI_URLS } from "../common/maimai/constants.ts";
import {
  REQUEST_PRIORITY_BACKGROUND,
  REQUEST_PRIORITY_EMERGENCY_CLEANUP,
  REQUEST_PRIORITY_IMMEDIATE,
  REQUEST_PRIORITY_INTERACTIVE,
  REQUEST_PRIORITY_MAINTENANCE,
  REQUEST_PRIORITY_USER_SYNC,
} from "../common/maimai/infra/request-priority.ts";
import {
  RequestRuntime,
  runWithRequestContext,
} from "../common/maimai/infra/request-runtime.ts";
import { RequestThrottle } from "../common/maimai/infra/request-throttle.ts";
import type { Job, JobPatch } from "../common/types.ts";
import type { JobExecutionContext } from "../worker/jobs/handlers/index.ts";
import { updateScore } from "../worker/jobs/handlers/update-score/stages/update_score.ts";

function buildFriendVsHtml(songTitle: string, score: string): string {
  return `<!DOCTYPE html><html><body>
    <div class="friend_vs_block"></div>
    <div class="screw_block">POPS＆アニメ</div>
    <div class="music_master_score_back">
      <div class="music_lv_block">14</div>
      <div class="music_name_block">${songTitle}</div>
      <img src="https://maimai.wahlap.com/maimai-mobile/img/music_dx.png" />
      <img src="https://maimai.wahlap.com/maimai-mobile/img/music_icon_fc.png" />
      <table><tr>
        <td class="p_r master_score_label w_120 f_b">100.1000%</td>
        <td class="p_r master_score_label w_120 f_b">${score}</td>
      </tr></table>
    </div>
  </body></html>`;
}

function buildFriendListHtml(
  friends: Array<{ friendCode: string; userName: string }>,
  totalCount: number,
): string {
  const blocks = friends
    .map(
      (f) => `
    <div class="see_through_block">
      <div class="name_block">${f.userName}</div>
      <div class="rating_block">15000</div>
      <form action="/maimai-mobile/friend/favoriteOn/" method="post">
        <input type="hidden" name="idx" value="${f.friendCode}" />
      </form>
    </div>`,
    )
    .join("\n");
  return `<!DOCTYPE html><html><body>
    <span>好友数</span><br><span>${totalCount}</span>/100
    ${blocks}
  </body></html>`;
}

function buildEmptyRequestsHtml(): string {
  return "<!DOCTYPE html><html><body><div>no requests</div></body></html>";
}

function createCookieJar(): CookieJar {
  const jar = new CookieJar();
  jar.setCookieSync("_t=mock-token-123; Path=/", "https://maimai.wahlap.com");
  jar.setCookieSync("userId=bot-cookie; Path=/", "https://maimai.wahlap.com");
  return jar;
}

function createJobContext(input: {
  job: Job;
  client: MaimaiClient;
  ensureCabinetFriendship?: (options?: {
    force?: boolean;
  }) => Promise<Job["cabinetFriendshipStatus"]>;
}): { ctx: JobExecutionContext; patches: JobPatch[] } {
  const patches: JobPatch[] = [];
  const ctx: JobExecutionContext = {
    job: input.job,
    client: input.client,
    applyPatch: async (patch) => {
      patches.push(patch);
      ctx.job = {
        ...ctx.job,
        ...(patch.status ? { status: patch.status } : {}),
        ...(patch.result !== undefined
          ? { result: patch.result as Job["result"] }
          : {}),
        ...(patch.error !== undefined ? { error: patch.error } : {}),
        ...(patch.updatedAt
          ? {
              updatedAt:
                patch.updatedAt instanceof Date
                  ? patch.updatedAt
                  : new Date(patch.updatedAt),
            }
          : {}),
      };
      return ctx.job;
    },
    transitionTo: async (stage) => {
      ctx.job = { ...ctx.job, stage };
      return ctx.job;
    },
    delay: async () => ctx.job,
    fail: async (error, patch) => {
      patches.push({ ...patch, status: "failed", error });
      ctx.job = { ...ctx.job, status: "failed", error };
      return ctx.job;
    },
    completeJob: async () => undefined,
    sleep: async () => undefined,
    ensureCabinetFriendship: input.ensureCabinetFriendship,
  };
  return { ctx, patches };
}

test("mocked DXNet: bound QR user update_score releases lease without inline removeFriend (single-writer pool evictor)", async () => {
  const recordedRequests: Array<{ url: string; method: string; body: string }> =
    [];
  const snapshotStore = new FriendListSnapshotStore();
  snapshotStore.replace([
    { friendCode: "634142510810999", isFavorite: false, userName: "BoundUser" },
    { friendCode: "111111111111111", isFavorite: false, userName: "KeepMe" },
  ]);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? init.body : "";
    recordedRequests.push({ url, method, body });

    if (!url.startsWith("https://maimai.wahlap.com/")) {
      return new Response(null, { status: method === "GET" ? 404 : 200 });
    }
    if (url.includes("/friend/friendGenreVs/") || url.includes("/friend/friendLevelVs/")) {
      return new Response(buildFriendVsHtml("METATRON", "100.8039%"), {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    throw new Error(`Unexpected mocked DXNet request: ${method} ${url}`);
  }) as typeof fetch;

  try {
    const client = new MaimaiClient(createCookieJar(), {
      onFriendRelationChecked: (fc, isFriend) =>
        snapshotStore.recordFriendRelation(fc, isFriend),
    });
    const boundJob: Job = {
      id: "job-bound-1",
      friendCode: "634142510810999",
      jobType: "update_score",
      status: "processing",
      stage: "update_score",
      fcfsOnly: true,
      diffsToScrape: [3],
      routing: {
        version: 2,
        deliveryEpoch: 1,
        source: "auto_update",
        lane: "background",
        assignmentMode: "claim",
        deliveryMode: "shared",
      },
      cabinetFriendshipStatus: "ready",
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const { ctx, patches } = createJobContext({ job: boundJob, client });
    await runWithRequestContext(
      { requestPriority: REQUEST_PRIORITY_BACKGROUND },
      () => updateScore(ctx),
    );

    assert.equal(ctx.job.status, "completed");
    assert.ok(patches.some((p) => p.status === "completed"));
    // Verify update_score NEVER deletes friends inline; pool evictor owns removal.
    const removeReq = recordedRequests.find(
      (r) => r.url === MAIMAI_URLS.friendDetail && r.method === "POST",
    );
    assert.equal(removeReq, undefined, "update_score must not call removeFriend inline");

    const remaining = snapshotStore
      .getSnapshot()!
      .friends.map((f) => f.friendCode);
    assert.deepEqual(remaining, ["634142510810999", "111111111111111"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("mocked DXNet: pooled update_score self-heals bad connection via forced addRival and succeeds", async () => {
  let friendVsAttempts = 0;
  let healCalls = 0;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = (init?.method ?? "GET").toUpperCase();
    if (!url.startsWith("https://maimai.wahlap.com/")) {
      return new Response(null, { status: method === "GET" ? 404 : 200 });
    }
    if (url.includes("/friend/friendGenreVs/") || url.includes("/friend/friendLevelVs/")) {
      friendVsAttempts += 1;
      if (friendVsAttempts === 1) {
        return new Response("<html><body><div>not friends</div></body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      return new Response(buildFriendVsHtml("METATRON", "100.8039%"), {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    if (url.includes("/friend/search/searchUser/")) {
      return new Response(
        `<html><body><div class="name_block">HealedUser</div><div class="rating_block">15000</div><div class="t_r m_t_5 gray f_13">好友<img src="https://maimai.wahlap.com/maimai-mobile/img/icon_each.png" /></div></body></html>`,
        { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
      );
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  }) as typeof fetch;

  try {
    const client = new MaimaiClient(createCookieJar());
    const pooledJob: Job = {
      id: "job-pooled-heal",
      friendCode: "634142510810999",
      jobType: "update_score",
      status: "processing",
      stage: "update_score",
      fcfsOnly: true,
      diffsToScrape: [3],
      routing: {
        version: 2,
        deliveryEpoch: 1,
        source: "user_sync",
        lane: "user_sync",
        assignmentMode: "pinned",
        deliveryMode: "pinned",
      },
      cabinetFriendshipStatus: "not_required",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const { ctx } = createJobContext({
      job: pooledJob,
      client,
      ensureCabinetFriendship: async (options) => {
        assert.equal(options?.force, true);
        healCalls += 1;
        pooledJob.cabinetFriendshipStatus = "ready";
        return "ready";
      },
    });
    await runWithRequestContext(
      { requestPriority: REQUEST_PRIORITY_USER_SYNC },
      () => updateScore(ctx),
    );
    assert.equal(ctx.job.status, "completed");
    assert.equal(healCalls, 1);
    assert.equal(friendVsAttempts, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("mocked DXNet: unbound manual user update_score preserves friendship (does NOT call removeFriend)", async () => {
  const recordedRequests: Array<{ url: string; method: string }> = [];
  const snapshotStore = new FriendListSnapshotStore();
  snapshotStore.replace([
    { friendCode: "634142510810999", isFavorite: false, userName: "ManualUser" },
  ]);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = (init?.method ?? "GET").toUpperCase();
    recordedRequests.push({ url, method });

    if (!url.startsWith("https://maimai.wahlap.com/")) {
      return new Response(null, { status: method === "GET" ? 404 : 200 });
    }
    if (url.includes("/friend/friendGenreVs/") || url.includes("/friend/friendLevelVs/")) {
      return new Response(buildFriendVsHtml("METATRON", "100.8039%"), {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    throw new Error(`Unexpected mocked DXNet request: ${method} ${url}`);
  }) as typeof fetch;

  try {
    const client = new MaimaiClient(createCookieJar(), {
      onFriendRelationChecked: (fc, isFriend) =>
        snapshotStore.recordFriendRelation(fc, isFriend),
    });
    const unboundJob: Job = {
      id: "job-unbound-1",
      friendCode: "634142510810999",
      jobType: "update_score",
      status: "processing",
      stage: "update_score",
      fcfsOnly: false,
      diffsToScrape: [3],
      routing: {
        version: 2,
        deliveryEpoch: 1,
        source: "user_sync",
        lane: "user_sync",
        assignmentMode: "pinned",
        deliveryMode: "pinned",
      },
      cabinetFriendshipStatus: "not_required",
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const { ctx } = createJobContext({ job: unboundJob, client });
    await runWithRequestContext(
      { requestPriority: REQUEST_PRIORITY_USER_SYNC },
      () => updateScore(ctx),
    );

    assert.equal(ctx.job.status, "completed");
    assert.equal(
      recordedRequests.some((r) => r.url === MAIMAI_URLS.friendDetail),
      false,
      "unbound manual user must NOT have removeFriend called",
    );
    assert.deepEqual(
      snapshotStore.getSnapshot()!.friends.map((f) => f.friendCode),
      ["634142510810999"],
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("RequestThrottle 5-level priority: interactive > emergency cleanup > background > maintenance (no GC starvation)", async () => {
  let now = 10_000;
  const throttle = new RequestThrottle(
    {
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    },
    834,
  );
  const runtime = new RequestRuntime(throttle);

  const order: string[] = [];
  // Occupy first slot so subsequent waiters queue up simultaneously
  await runtime.waitForSlot(REQUEST_PRIORITY_IMMEDIATE);

  const pMaintenance = runtime
    .waitForSlot(REQUEST_PRIORITY_MAINTENANCE)
    .then(() => order.push("maintenance-0"));
  const pBg1 = runtime
    .waitForSlot(REQUEST_PRIORITY_BACKGROUND)
    .then(() => order.push("daily-bg-1"));
  const pBg2 = runtime
    .waitForSlot(REQUEST_PRIORITY_BACKGROUND)
    .then(() => order.push("daily-bg-2"));
  const pEmergencyCleanup = runtime
    .waitForSlot(REQUEST_PRIORITY_EMERGENCY_CLEANUP)
    .then(() => order.push("emergency-cleanup-2"));
  const pInteractive = runtime
    .waitForSlot(REQUEST_PRIORITY_INTERACTIVE)
    .then(() => order.push("interactive-login-3"));

  await Promise.all([
    pMaintenance,
    pBg1,
    pBg2,
    pEmergencyCleanup,
    pInteractive,
  ]);

  assert.deepEqual(order, [
    "interactive-login-3",
    "emergency-cleanup-2",
    "daily-bg-1",
    "daily-bg-2",
    "maintenance-0",
  ]);
});

test("mocked DXNet: cleanupForBot scans paginated friend list and forwards all observed friends to pool evictor", async () => {
  const allFriends = Array.from({ length: 52 }, (_, i) => ({
    friendCode: `7000000000000${String(i).padStart(2, "0")}`,
    userName: `Friend${i}`,
  }));
  assert.ok(allFriends.length >= CLEANUP_HIGH_WATERMARK_FRIENDS);

  let observedCount = 0;
  const removedFriendCodes: string[] = [];
  const completed: Array<{ friendCode: string; succeeded: boolean }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? init.body : "";

    if (url === MAIMAI_URLS.friendInvite || url === MAIMAI_URLS.friendAccept) {
      return new Response(buildEmptyRequestsHtml(), { status: 200 });
    }
    if (url === MAIMAI_URLS.friendList) {
      return new Response(
        buildFriendListHtml(allFriends.slice(0, 10), allFriends.length),
        { status: 200 },
      );
    }
    if (url.includes("/friend/pages/?idx=")) {
      const page = Number(new URL(url).searchParams.get("idx"));
      const start = (page - 1) * 10;
      return new Response(
        buildFriendListHtml(allFriends.slice(start, start + 10), allFriends.length),
        { status: 200 },
      );
    }
    if (url === MAIMAI_URLS.friendDetail && method === "POST") {
      const m = body.match(/idx=([^&]+)/);
      if (m) removedFriendCodes.push(decodeURIComponent(m[1]));
      return new Response("<html><body>removed</body></html>", { status: 200 });
    }
    throw new Error(`Unexpected mocked DXNet request: ${method} ${url}`);
  }) as typeof fetch;

  try {
    const client = new MaimaiClient(createCookieJar());
    await cleanupForBot(
      { friendCode: "336560109012350", expired: false, client },
      {
        cachedFriendCount: allFriends.length,
        getActiveFriendCodes: async () => [],
        claimFriendshipEvictions: async (_bot, observed) => {
          observedCount = observed.length;
          return observed.slice(0, 17).map((f) => f.friendCode);
        },
        completeFriendshipEviction: async (_bot, friendCode, succeeded) => {
          completed.push({ friendCode, succeeded });
        },
      },
    );

    assert.equal(observedCount, allFriends.length);
    assert.equal(removedFriendCodes.length, 17);
    assert.equal(completed.length, 17);
    assert.ok(completed.every((c) => c.succeeded));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("mocked DXNet: cleanupForBot executes two-phase pool eviction and reports succeeded/failed completions", async () => {
  const claimedCalls: Array<{
    botFriendCode: string;
    observedCount: number;
  }> = [];
  const completedCalls: Array<{
    botFriendCode: string;
    friendCode: string;
    succeeded: boolean;
  }> = [];

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? init.body : "";
    if (url.includes("/friend/invite/") || url.includes("/friend/accept/")) {
      return new Response(buildEmptyRequestsHtml(), { status: 200 });
    }
    if (url.endsWith("/friend/") || url.includes("/friend/pages/")) {
      return new Response(
        buildFriendListHtml(
          [
            { friendCode: "100000000000001", userName: "EvictOk" },
            { friendCode: "100000000000002", userName: "EvictFail" },
            { friendCode: "100000000000003", userName: "KeepWarm" },
          ],
          3,
        ),
        { status: 200 },
      );
    }
    if (url === MAIMAI_URLS.friendDetail && method === "POST") {
      if (body.includes("idx=100000000000002")) {
        return new Response("server error", { status: 500 });
      }
      return new Response("<html><body>removed</body></html>", { status: 200 });
    }
    throw new Error(`Unexpected mocked request: ${method} ${url}`);
  }) as typeof fetch;

  try {
    const client = new MaimaiClient(createCookieJar());
    await cleanupForBot(
      { friendCode: "336560109012350", expired: false, client },
      {
        cachedFriendCount: 3,
        getActiveFriendCodes: async () => [],
        claimFriendshipEvictions: async (botFriendCode, observedFriends) => {
          claimedCalls.push({
            botFriendCode,
            observedCount: observedFriends.length,
          });
          return ["100000000000001", "100000000000002"];
        },
        completeFriendshipEviction: async (
          botFriendCode,
          friendCode,
          succeeded,
        ) => {
          completedCalls.push({ botFriendCode, friendCode, succeeded });
        },
      },
    );

    assert.deepEqual(claimedCalls, [
      { botFriendCode: "336560109012350", observedCount: 3 },
    ]);
    assert.deepEqual(completedCalls, [
      {
        botFriendCode: "336560109012350",
        friendCode: "100000000000001",
        succeeded: true,
      },
      {
        botFriendCode: "336560109012350",
        friendCode: "100000000000002",
        succeeded: false,
      },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("mocked DXNet: getFriendListDetailed skips snapshot overwrite on truncated partial pagination", async () => {
  const allFriends = Array.from({ length: 35 }, (_, i) => ({
    friendCode: `7100000000000${String(i).padStart(2, "0")}`,
    userName: `ManualUser${i}`,
  }));
  const snapshotStore = new FriendListSnapshotStore();
  snapshotStore.replace(
    allFriends.map((f) => ({ ...f, isFavorite: false })),
    new Date("2027-01-01T14:00:00.000Z"),
  );

  let page2Hits = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url === MAIMAI_URLS.friendList) {
      return new Response(
        buildFriendListHtml(allFriends.slice(0, 10), allFriends.length),
        { status: 200 },
      );
    }
    if (url.includes("/friend/pages/?idx=2")) {
      page2Hits += 1;
      return new Response("<html><body>empty page</body></html>", {
        status: 200,
      });
    }
    if (url.includes("/friend/pages/?idx=3")) {
      return new Response("<html><body>empty page</body></html>", {
        status: 200,
      });
    }
    if (url.includes("/friend/pages/?idx=4")) {
      return new Response(
        buildFriendListHtml(allFriends.slice(30, 35), allFriends.length),
        { status: 200 },
      );
    }
    return new Response("<html><body>end</body></html>", { status: 200 });
  }) as typeof fetch;

  try {
    const client = new MaimaiClient(createCookieJar(), {
      onFriendListFetched: (friends, updatedAt) =>
        snapshotStore.replace(friends, updatedAt),
    });
    const res = await client.friends.getFriendListDetailed();
    assert.equal(res.expectedCount, 35);
    assert.equal(res.friends.length, 15);
    assert.equal(res.isComplete, false);
    assert.equal(page2Hits, 2, "empty non-tail page should be retried once");
    assert.equal(
      snapshotStore.getSnapshot()?.friends.length,
      35,
      "truncated partial scrape must NEVER overwrite existing full snapshot",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
