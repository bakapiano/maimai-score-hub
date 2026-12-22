import assert from "node:assert/strict";
import test, { after } from "node:test";
import { CookieJar } from "tough-cookie";

import {
  BotManager,
  stopBotManagerBackgroundTasks,
} from "../common/bots/bot-manager.ts";
import { createHealthCheckTask } from "../common/bots/background-tasks/health-check.ts";
import {
  createBotFriendListRefreshTask,
  createBotStatusReportTask,
  refreshBotFriendList,
} from "../common/bots/background-tasks/status-report.ts";
import { MAIMAI_URLS } from "../common/maimai/constants.ts";
import {
  REQUEST_PRIORITY_INTERACTIVE,
  REQUEST_PRIORITY_MAINTENANCE,
} from "../common/maimai/infra/request-priority.ts";
import {
  RequestRuntime,
  runWithRequestContext,
  type RequestLogEntry,
} from "../common/maimai/infra/request-runtime.ts";
import { RequestThrottle } from "../common/maimai/infra/request-throttle.ts";

after(() => {
  stopBotManagerBackgroundTasks();
});

function createFakeClock(startMs = 0) {
  let now = startMs;
  const sleeps: number[] = [];
  return {
    get nowMs() {
      return now;
    },
    sleeps,
    clock: {
      now: () => now,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        now += ms;
      },
    },
  };
}

function createCookieJar(): CookieJar {
  const jar = new CookieJar();
  jar.setCookieSync("_t=mock-token-cold-start; Path=/", "https://maimai.wahlap.com");
  jar.setCookieSync("userId=bot-cookie; Path=/", "https://maimai.wahlap.com");
  return jar;
}

function buildFriendListHtml(friendCode: string, userName: string): string {
  return `<!DOCTYPE html><html><body>
    <span>好友数</span><br><span>1</span>/100
    <div class="see_through_block">
      <div class="name_block">${userName}</div>
      <div class="rating_block">15000</div>
      <form action="/maimai-mobile/friend/favoriteOn/" method="post">
        <input type="hidden" name="idx" value="${friendCode}" />
      </form>
    </div>
  </body></html>`;
}

test("RequestThrottle enforces cold-start delay and warmup pacing before steady-state 834ms", async () => {
  const fake = createFakeClock(10_000);
  const throttle = new RequestThrottle(fake.clock, 834, 30_000, 300_000, {
    delayMs: 3_000,
    warmupRequests: 3,
    warmupIntervalMs: 2_000,
  });

  const dispatchTimes: number[] = [];
  for (let i = 0; i < 5; i++) {
    await throttle.waitForSlot(REQUEST_PRIORITY_MAINTENANCE);
    dispatchTimes.push(fake.nowMs);
  }

  assert.deepEqual(dispatchTimes, [
    13_000, // 3s cold-start silence before 1st request
    15_000, // 2s warmup interval (warmup #2)
    17_000, // 2s warmup interval (warmup #3)
    17_834, // steady-state 834ms
    18_668, // steady-state 834ms
  ]);
});

test("RequestThrottle prevents runInBatch from bypassing cold-start gate or warmup pacing", async () => {
  const fake = createFakeClock(0);
  const throttle = new RequestThrottle(fake.clock, 834, 30_000, 300_000, {
    delayMs: 3_000,
    warmupRequests: 2,
    warmupIntervalMs: 2_000,
  });

  const dispatchTimes: number[] = [];
  await throttle.runInBatch(async () => {
    for (let i = 0; i < 4; i++) {
      await throttle.waitForSlot(REQUEST_PRIORITY_INTERACTIVE);
      dispatchTimes.push(fake.nowMs);
    }
  }, "cold-start-batch");

  assert.deepEqual(dispatchTimes, [
    3_000, // blocked by cold-start delay even inside runInBatch
    5_000, // paced by warmup #2 even inside runInBatch
    5_000, // warmup complete -> batch bursting allowed
    5_000,
  ]);
});

test("RequestThrottle prioritizes interactive requests over startup maintenance across cold-start gate", async () => {
  const fake = createFakeClock(1_000);
  const throttle = new RequestThrottle(fake.clock, 834, 30_000, 300_000, {
    delayMs: 3_000,
    warmupRequests: 2,
    warmupIntervalMs: 2_000,
  });
  const runtime = new RequestRuntime(throttle);

  const order: string[] = [];
  const pMaintenance = runtime
    .waitForSlot(REQUEST_PRIORITY_MAINTENANCE)
    .then(() => order.push("startup-friend-refresh"));
  const pInteractive = runtime
    .waitForSlot(REQUEST_PRIORITY_INTERACTIVE)
    .then(() => order.push("interactive-login"));

  await Promise.all([pMaintenance, pInteractive]);

  assert.deepEqual(order, ["interactive-login", "startup-friend-refresh"]);
  assert.deepEqual(fake.sleeps, [3_000, 2_000]);
  assert.equal(fake.nowMs, 6_000);
});

test("RequestThrottle freeze uses 30s initial backoff, deduplicates active freeze window, and resets on success", async () => {
  const fake = createFakeClock(100_000);
  const throttle = new RequestThrottle(fake.clock, 834, 30_000, 300_000, {
    delayMs: 0,
    warmupRequests: 0,
  });

  // Trigger freeze #1 -> 30s
  throttle.freeze();
  // Calling freeze() again while already frozen must NOT double-escalate the same window
  throttle.freeze();

  await throttle.waitForSlot(REQUEST_PRIORITY_INTERACTIVE);
  assert.equal(fake.nowMs, 130_000);

  // Trigger freeze #2 after previous window expired -> 60s
  throttle.freeze();
  await throttle.waitForSlot(REQUEST_PRIORITY_INTERACTIVE);
  assert.equal(fake.nowMs, 190_000);

  // Reset backoff on a successful response -> next freeze returns to 30s
  throttle.resetFreezeBackoff();
  throttle.freeze();
  await throttle.waitForSlot(REQUEST_PRIORITY_INTERACTIVE);
  assert.equal(fake.nowMs, 220_000);
});

test("startup background tasks stagger DXNet requests while keeping status heartbeat immediate", () => {
  const manager = new BotManager();
  const statusTask = createBotStatusReportTask(manager);
  const healthTask = createHealthCheckTask(manager);
  const friendListTask = createBotFriendListRefreshTask(manager);

  assert.equal(statusTask.runImmediately, true);
  assert.equal(healthTask.runImmediately, undefined);
  assert.ok(
    (healthTask.initialDelayMs ?? 0) > 0,
    "BotHealthCheck should have a positive cold-start initialDelayMs",
  );
  assert.equal(friendListTask.runImmediately, undefined);
  assert.ok(
    (friendListTask.initialDelayMs ?? 0) > (healthTask.initialDelayMs ?? 0),
    "BotFriendListRefresh should start after BotHealthCheck to avoid startup burst",
  );
});

test("mocked DXNet: concurrent refreshBotFriendList calls deduplicate into a single throttled /friend/ request", async () => {
  const manager = new BotManager();
  manager._set("336560109012350", createCookieJar());

  let friendRequests = 0;
  const requestLogs: RequestLogEntry[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url === MAIMAI_URLS.friendList) {
      friendRequests++;
      // Hold response briefly so concurrent callers definitely overlap in-flight
      await new Promise((resolve) => setTimeout(resolve, 40));
      return new Response(buildFriendListHtml("634142510810999", "TestUser"), {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    return new Response(null, { status: 200 });
  }) as typeof fetch;

  try {
    // Simulate BotFriendListRefresh + SharedEligibility.ensureEligible calling simultaneously on startup
    await runWithRequestContext(
      {
        onRequestLog: (entry) => requestLogs.push(entry),
      },
      () =>
        Promise.all([
          refreshBotFriendList(manager),
          refreshBotFriendList(manager),
          refreshBotFriendList(manager),
        ]),
    );

    assert.equal(
      friendRequests,
      1,
      "concurrent refreshBotFriendList calls must share a single DXNet /friend/ request",
    );
    assert.equal(requestLogs.length, 1);
    assert.equal(requestLogs[0].url, MAIMAI_URLS.friendList);
    assert.equal(requestLogs[0].requestPriority, REQUEST_PRIORITY_MAINTENANCE);
    assert.ok(
      requestLogs[0].throttleWaitMs >= 0,
      "startup /friend/ request must pass through RequestThrottle",
    );
    const snapshot = manager.friendListSnapshots.getSnapshot();
    assert.ok(snapshot, "friend list snapshot should be populated");
    assert.deepEqual(
      snapshot.friends.map((f) => f.friendCode),
      ["634142510810999"],
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
