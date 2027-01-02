import assert from "node:assert/strict";
import test from "node:test";
import { CookieJar } from "tough-cookie";

import { BotManager } from "../common/bots/bot-manager.ts";
import { checkBotHealth } from "../common/bots/background-tasks/health-check.ts";
import {
  cleanupForBot,
  runCleanup,
} from "../common/bots/background-tasks/cleanup-friends.ts";
import { FriendListSnapshotStore } from "../common/bots/stores/friend-list-snapshot-store.ts";
import { MaimaiFriendApi } from "../common/maimai/friend-api.ts";
import { DxnetMaintenanceError } from "../common/maimai/infra/errors.ts";
import {
  assertMaimaiPageResponse,
  buildMaimaiRequestPlan,
  isDxnetMaintenanceResponse,
} from "../common/maimai/infra/request-policy.ts";
import { executeMaimaiPageRequest } from "../common/maimai/infra/request-executor.ts";

test("isDxnetMaintenanceResponse and assertMaimaiPageResponse detect HTTP 503 and maintenance HTML", async () => {
  assert.equal(isDxnetMaintenanceResponse(503, "<html></html>"), true);
  assert.equal(
    isDxnetMaintenanceResponse(200, "<div>系统正在维护中，请稍候</div>"),
    true,
  );
  assert.equal(isDxnetMaintenanceResponse(200, "<html>OK</html>"), false);

  const plan = buildMaimaiRequestPlan(
    { url: "https://maimai.wahlap.com/maimai-mobile/home/" },
    { defaultTimeoutMs: 5000, getToken: () => undefined },
  );

  await assert.rejects(
    () =>
      assertMaimaiPageResponse({
        page: {
          url: plan.url,
          finalUrl: plan.url,
          status: 503,
          body: "<!DOCTYPE html><html><body>系统正在维护中</body></html>",
          response: new Response("系统正在维护中", { status: 503 }),
        },
        request: plan,
      }),
    (err: unknown) => {
      assert.ok(err instanceof DxnetMaintenanceError);
      assert.equal(err.status, 503);
      assert.equal(err.reason, "dxnet_http_503_maintenance");
      return true;
    },
  );
});

test("executeMaimaiPageRequest performs zero retries on HTTP 503 maintenance and notifies callback", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  let maintenanceReason: string | null = null;
  let loggedErrorClass = "";

  globalThis.fetch = (async () => {
    fetchCalls++;
    return new Response("<html>系统正在维护中</html>", { status: 503 });
  }) as typeof fetch;

  try {
    await assert.rejects(
      () =>
        executeMaimaiPageRequest({
          cookieJar: new CookieJar(),
          request: {
            url: "https://maimai.wahlap.com/maimai-mobile/home/",
            policy: { retryCount: 3, timeoutMs: 5000 },
          },
          onMaintenanceDetected: (err) => {
            maintenanceReason = err.reason;
          },
        }),
      DxnetMaintenanceError,
    );
    assert.equal(fetchCalls, 1, "must NOT retry HTTP 503 maintenance");
    assert.equal(maintenanceReason, "dxnet_http_503_maintenance");
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(loggedErrorClass, "");
});

test("BotHealthCheck enters maintenance pause on 503, pauses CleanupService, and triggers recovery cleanup on 200", async () => {
  const manager = new BotManager();
  manager._set("336560109012350", new CookieJar());

  let mode: "maint" | "ok" = "maint";
  let retryCountSeen: number | undefined;
  const heartbeats: Array<string | null> = [];
  let recoveryCleanupCalls = 0;
  let recoveryRefreshCalls = 0;

  const origGetBot = manager.getBot.bind(manager);
  manager.getBot = () => {
    const bot = origGetBot();
    if (!bot) return null;
    return {
      ...bot,
      client: {
        ...bot.client,
        sessions: {
          verifySession: async (opts?: { retryCount?: number }) => {
            retryCountSeen = opts?.retryCount;
            if (mode === "maint") {
              throw new DxnetMaintenanceError();
            }
          },
        },
        friends: {
          getSentRequests: async () => {
            throw new Error("should not run cleanup during maintenance");
          },
          getAcceptRequests: async () => [],
          getFriendListDetailed: async () => ({
            friends: [],
            expectedCount: 0,
            isComplete: true,
            startedAt: new Date(),
          }),
          getFriendList: async () => [],
        },
      } as never,
    };
  };

  // 1. Maintenance detected
  await checkBotHealth(manager, {
    reportHeartbeat: async (m) => {
      heartbeats.push(m.getUpstreamHealth()?.state ?? null);
    },
    triggerRecoveryCleanup: async () => {
      recoveryCleanupCalls++;
    },
    triggerRecoveryRefresh: async () => {
      recoveryRefreshCalls++;
    },
  });
  assert.equal(retryCountSeen, 1);
  assert.equal(manager.isUpstreamMaintenanceActive(), true);
  assert.deepEqual(heartbeats, ["maintenance"]);

  // 2. CleanupService is cleanly paused while in maintenance (does not call DXNet)
  await runCleanup(manager);

  // 3. Health check returns 200 -> exits maintenance, reports ok, kicks off recovery cleanup + refresh
  mode = "ok";
  await checkBotHealth(manager, {
    reportHeartbeat: async (m) => {
      heartbeats.push(m.getUpstreamHealth()?.state ?? null);
    },
    triggerRecoveryCleanup: async () => {
      recoveryCleanupCalls++;
    },
    triggerRecoveryRefresh: async () => {
      recoveryRefreshCalls++;
    },
  });
  assert.equal(manager.isUpstreamMaintenanceActive(), false);
  assert.deepEqual(heartbeats, ["maintenance", "ok"]);
  assert.equal(recoveryCleanupCalls, 1);
  assert.equal(recoveryRefreshCalls, 1);
});

test("MaimaiFriendApi reports observedFriendCount even on partial scrape without overwriting snapshot", async () => {
  const store = new FriendListSnapshotStore();
  const initialFriends = Array.from({ length: 32 }, (_, i) => ({
    friendCode: String(100000000000000 + i),
    userName: `User${i}`,
    isFavorite: false,
  }));
  const t0 = new Date("2027-01-01T19:00:00.000Z");
  store.replace(initialFriends, t0);
  assert.equal(store.getEffectiveFriendCount(), 32);

  // Simulate Wahlap returning header Friend count = 81, but duplicate pagination yielding only 10 unique friends
  const makeFriendBlock = (fc: string) =>
    `<div class="see_through_block"><div class="name_block">${fc}</div><input type="hidden" name="idx" value="${fc}" /></div>`;
  const firstPageHtml = `
    <div>好友数 81 / 100</div>
    ${Array.from({ length: 10 }, (_, i) => makeFriendBlock(String(200000000000000 + i))).join("")}
  `;

  const friendApi = new MaimaiFriendApi(
    {
      requestPage: async () => ({
        url: "",
        finalUrl: "",
        status: 200,
        body: firstPageHtml,
        response: new Response(firstPageHtml, { status: 200 }),
      }),
    } as never,
    {
      onFriendListFetched: (friends, updatedAt) =>
        store.replace(friends, updatedAt),
      onFriendCountObserved: (count, observedAt) =>
        store.recordObservedFriendCount(count, observedAt),
    },
  );

  const result = await friendApi.getFriendListDetailed();
  assert.equal(result.isComplete, false);
  assert.equal(result.expectedCount, 81);
  // Existing 32-friend snapshot MUST remain intact
  assert.equal(store.getSnapshot()?.friends.length, 32);
  // Effective friend count MUST reflect the real observed 81!
  assert.equal(store.getEffectiveFriendCount(), 81);
});

test("cleanupForBot uses expectedCount for emergency removal priority on partial scrapes", async () => {
  const removed: string[] = [];
  const fakeBot = {
    friendCode: "336560109012350",
    expired: false,
    client: {
      friends: {
        getSentRequests: async () => [],
        getAcceptRequests: async () => [],
        getFriendListDetailed: async () => ({
          friends: Array.from({ length: 20 }, (_, i) => ({
            friendCode: String(300000000000000 + i),
            userName: `U${i}`,
            isFavorite: false,
          })),
          expectedCount: 82,
          isComplete: false,
          startedAt: new Date(),
        }),
        removeFriend: async (fc: string) => {
          removed.push(fc);
        },
      },
    },
  };

  await cleanupForBot(fakeBot as never, {
    cachedFriendCount: 82,
    getActiveFriendCodes: async () => [],
    claimFriendshipEvictions: async () => ["300000000000001"],
    completeFriendshipEviction: async () => {},
  });

  assert.deepEqual(removed, ["300000000000001"]);
});
