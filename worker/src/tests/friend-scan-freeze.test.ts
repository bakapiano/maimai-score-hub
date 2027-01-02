import assert from "node:assert/strict";
import test from "node:test";
import { CookieJar } from "tough-cookie";

import { BotManager } from "../common/bots/bot-manager.ts";
import { cleanupForBot } from "../common/bots/background-tasks/cleanup-friends.ts";
import { refreshBotFriendList } from "../common/bots/background-tasks/status-report.ts";
import { runGetFullFriendListWithFreeze } from "../worker/jobs/handlers/get-full-friend-list/stages/get_full_friend_list.ts";

const BOT = "336560109012350";

test("BotManager waitForLocalRemoveFriendDrain waits for in-flight removeFriend and resolves immediately after", async () => {
  const manager = new BotManager();
  let releaseRemove!: () => void;
  const gate = new Promise<void>((r) => {
    releaseRemove = r;
  });

  const removePromise = manager.runTrackedRemoveFriend(async () => {
    await gate;
    return "removed";
  });

  let drained = false;
  const drainPromise = manager.waitForLocalRemoveFriendDrain(2_000).then((ok) => {
    drained = ok;
    return ok;
  });

  await new Promise((r) => setTimeout(r, 40));
  assert.equal(drained, false);

  releaseRemove();
  assert.equal(await removePromise, "removed");
  assert.equal(await drainPromise, true);
  assert.equal(drained, true);
});

test("CleanupService cooperatively yields mid-loop on friend scan freeze and rolls back remaining fenced friends", async () => {
  let frozen = false;
  const removed: string[] = [];
  const reported: Array<{ fc: string; succeeded: boolean }> = [];

  const fakeBot = {
    friendCode: BOT,
    expired: false,
    client: {
      friends: {
        getSentRequests: async () => [],
        getAcceptRequests: async () => [],
        getFriendListDetailed: async () => ({
          friends: [
            { friendCode: "100000000000001", userName: "U1", isFavorite: false },
            { friendCode: "100000000000002", userName: "U2", isFavorite: false },
            { friendCode: "100000000000003", userName: "U3", isFavorite: false },
          ],
          expectedCount: 3,
          isComplete: true,
          startedAt: new Date(),
        }),
        removeFriend: async (fc: string) => {
          removed.push(fc);
          // Freeze arrives while removing the first friend!
          frozen = true;
        },
      },
    },
  };

  await cleanupForBot(fakeBot as never, {
    cachedFriendCount: 3,
    shouldYield: () => frozen,
    getActiveFriendCodes: async () => [],
    claimFriendshipEvictions: async () => [
      "100000000000001",
      "100000000000002",
      "100000000000003",
    ],
    completeFriendshipEviction: async (_bot, fc, succeeded) => {
      reported.push({ fc, succeeded });
    },
  });

  // Only the in-flight first friend was removed; the remaining 2 were rolled back.
  assert.deepEqual(removed, ["100000000000001"]);
  assert.deepEqual(reported, [
    { fc: "100000000000001", succeeded: true },
    { fc: "100000000000002", succeeded: false },
    { fc: "100000000000003", succeeded: false },
  ]);
});

test("refreshBotFriendList skips when local friend scan freeze is active", async () => {
  const manager = new BotManager();
  manager._set(BOT, new CookieJar());
  manager.beginLocalFriendScanFreeze();

  let fetchCalled = false;
  const origGetBot = manager.getBot.bind(manager);
  manager.getBot = () => {
    const bot = origGetBot();
    if (!bot) return null;
    return {
      ...bot,
      client: {
        ...bot.client,
        friends: {
          getFriendListDetailed: async () => {
            fetchCalled = true;
            return {
              friends: [],
              expectedCount: 0,
              isComplete: true,
              startedAt: new Date(),
            };
          },
        },
      } as never,
    };
  };

  await refreshBotFriendList(manager);
  assert.equal(fetchCalled, false);
  manager.endLocalFriendScanFreeze();
});

test("runGetFullFriendListWithFreeze freezes, union-retries partial scrapes, preserves global snapshot, and always unfreezes", async () => {
  const manager = new BotManager();
  manager._set(BOT, new CookieJar());
  const existingSnapshot = [
    { friendCode: "111111111111111", userName: "OLD1", isFavorite: false },
    { friendCode: "222222222222222", userName: "OLD2", isFavorite: false },
    { friendCode: "333333333333333", userName: "OLD3", isFavorite: false },
    { friendCode: "444444444444444", userName: "OLD4", isFavorite: false },
    { friendCode: "555555555555555", userName: "OLD5", isFavorite: false },
  ];
  const oldTs = new Date("2027-01-02T08:46:36.000Z");
  manager.friendListSnapshots.replace(existingSnapshot, oldTs);

  const scan1Ts = new Date("2027-01-02T08:47:44.000Z");
  const scan2Ts = new Date("2027-01-02T08:47:48.000Z");
  let callNum = 0;
  let freezeAcquired = false;
  let freezeReleased = false;
  let reportSnapshotCalls = 0;
  let patchedResult: Record<string, unknown> | null = null;
  let completed = false;

  const ctx = {
    job: { id: "job-qr-1", botUserFriendCode: BOT },
    client: {
      friends: {
        getFriendListDetailed: async () => {
          callNum += 1;
          assert.equal(
            manager.isFriendScanFrozen(),
            true,
            "local freeze must be active while paginating",
          );
          if (callNum === 1) {
            return {
              friends: [
                {
                  friendCode: "111111111111111",
                  userName: "OLD1",
                  isFavorite: false,
                },
                {
                  friendCode: "999999999999999",
                  userName: "NEW_QR_USER",
                  rating: 16065,
                  awakeningCount: 235,
                  isFavorite: false,
                },
              ],
              expectedCount: 6,
              isComplete: false,
              startedAt: scan1Ts,
            };
          }
          return {
            friends: [
              {
                friendCode: "222222222222222",
                userName: "OLD2",
                isFavorite: false,
              },
            ],
            expectedCount: 6,
            isComplete: false,
            startedAt: scan2Ts,
          };
        },
      },
    },
    sleep: async () => {},
    applyPatch: async (patch: { result?: unknown }) => {
      patchedResult = (patch.result ?? null) as Record<string, unknown> | null;
      return ctx.job as never;
    },
    completeJob: async () => {
      completed = true;
    },
  };

  await runGetFullFriendListWithFreeze(ctx as never, {
    manager,
    acquireFreeze: async (_bot, holderId) => {
      assert.equal(holderId, "job:job-qr-1");
      freezeAcquired = true;
      return { acquired: true, drained: true, inFlightRemaining: 0 };
    },
    releaseFreeze: async (_bot, holderId) => {
      assert.equal(holderId, "job:job-qr-1");
      freezeReleased = true;
      return true;
    },
    reportSnapshot: async () => {
      reportSnapshotCalls += 1;
    },
  });

  assert.equal(freezeAcquired, true);
  assert.equal(freezeReleased, true);
  assert.equal(manager.isFriendScanFrozen(), false);
  assert.equal(completed, true);
  assert.equal(callNum, 2);
  // Global snapshot MUST NOT be overwritten because union (3) < expected (6)!
  assert.equal(reportSnapshotCalls, 0);
  assert.equal(manager.friendListSnapshots.getSnapshot()?.friends.length, 5);
  assert.equal(
    manager.friendListSnapshots.getSnapshot()?.updatedAt.getTime(),
    oldTs.getTime(),
  );
  // job.result.friends MUST carry the fresh union including NEW_QR_USER with scan1Ts!
  assert.ok(patchedResult);
  assert.equal(patchedResult.isComplete, false);
  assert.equal(patchedResult.friendsUpdatedAt, scan1Ts.toISOString());
  const friends = patchedResult.friends as Array<{ friendCode: string }>;
  assert.deepEqual(
    friends.map((f) => f.friendCode).sort(),
    ["111111111111111", "222222222222222", "999999999999999"],
  );
});

test("runGetFullFriendListWithFreeze always releases freeze even when scan throws", async () => {
  const manager = new BotManager();
  manager._set(BOT, new CookieJar());
  let freezeReleased = false;

  const ctx = {
    job: { id: "job-qr-fail", botUserFriendCode: BOT },
    client: {
      friends: {
        getFriendListDetailed: async () => {
          throw new Error("dxnet boom");
        },
      },
    },
    sleep: async () => {},
    applyPatch: async () => ctx.job as never,
    completeJob: async () => {},
  };

  await assert.rejects(
    () =>
      runGetFullFriendListWithFreeze(ctx as never, {
        manager,
        acquireFreeze: async () => ({
          acquired: true,
          drained: true,
          inFlightRemaining: 0,
        }),
        releaseFreeze: async () => {
          freezeReleased = true;
          return true;
        },
      }),
    /dxnet boom/,
  );

  assert.equal(freezeReleased, true);
  assert.equal(manager.isFriendScanFrozen(), false);
});
