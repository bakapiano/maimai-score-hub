import assert from "node:assert/strict";

import {
  CLEANUP_HIGH_WATERMARK_FRIENDS,
  FRIEND_COUNT_SOFT_LIMIT,
  INACTIVE_FRIEND_EVICTION_MS,
  resolveCleanupRemovalPriority,
  resolveCleanupScanPriority,
  selectInactiveFriends,
} from "../common/bots/background-tasks/cleanup-friends.ts";
import {
  REQUEST_PRIORITY_BACKGROUND,
  REQUEST_PRIORITY_EMERGENCY_CLEANUP,
  REQUEST_PRIORITY_INTERACTIVE,
} from "../common/maimai/infra/request-priority.ts";

const nowMs = new Date("2026-06-27T00:00:00.000Z").getTime();
const hoursAgo = (hours: number) =>
  new Date(nowMs - hours * 60 * 60_000).toISOString();

assert.equal(INACTIVE_FRIEND_EVICTION_MS, 7 * 24 * 60 * 60_000);
assert.equal(FRIEND_COUNT_SOFT_LIMIT, 30);
assert.equal(CLEANUP_HIGH_WATERMARK_FRIENDS, 50);

// 1. Unbound users inactive for 3 days (72h < 7d) MUST be kept; >7d evicted;
//    orphaned cabinet-bound users evicted if not active.
assert.deepEqual(
  selectInactiveFriends({
    friends: [
      { friendCode: "active", userName: "active-user" },
      { friendCode: "cabinet-bound", userName: "cabinet-user" },
      { friendCode: "unbound-3d", userName: "unbound-3d-user" },
      { friendCode: "unbound-8d", userName: "unbound-8d-user" },
      { friendCode: "registered-null", userName: "registered-null-user" },
      { friendCode: "unknown", userName: "unknown-user" },
      { friendCode: "qr-login", userName: "Protected QR Name" },
    ],
    activeFriendCodes: new Set(["active"]),
    protectedRivalNames: new Set(["Protected QR Name"]),
    activityData: [
      {
        friendCode: "active",
        lastActiveAt: hoursAgo(240),
        cabinetUserId: 1001,
      },
      {
        friendCode: "cabinet-bound",
        lastActiveAt: hoursAgo(1),
        cabinetUserId: 1002,
      },
      {
        friendCode: "unbound-3d",
        lastActiveAt: hoursAgo(72),
        cabinetUserId: null,
      },
      {
        friendCode: "unbound-8d",
        lastActiveAt: hoursAgo(8 * 24),
        cabinetUserId: null,
      },
      {
        friendCode: "registered-null",
        lastActiveAt: null,
        cabinetUserId: null,
      },
    ],
    nowMs,
  }),
  ["cabinet-bound", "unbound-8d", "registered-null", "unknown"],
);

// 2. Soft LRU cap of 30 retained unbound friends: 35 recent unbound users -> oldest 5 evicted.
{
  const friends = Array.from({ length: 35 }, (_, index) => ({
    friendCode: `user-${index}`,
    userName: `User ${index}`,
  }));
  const activityData = friends.map((friend, index) => ({
    friendCode: friend.friendCode,
    lastActiveAt: new Date(
      nowMs - (3 * 24 * 60 * 60_000 - index * 60_000),
    ).toISOString(),
    cabinetUserId: null,
  }));

  assert.deepEqual(
    selectInactiveFriends({
      friends,
      activeFriendCodes: new Set(),
      activityData,
      nowMs,
    }),
    ["user-0", "user-1", "user-2", "user-3", "user-4"],
  );
}

// 3. Cleanup priority anti-starvation escalation at high watermark (>=50 friends).
assert.equal(resolveCleanupScanPriority(10), REQUEST_PRIORITY_BACKGROUND);
assert.equal(
  resolveCleanupScanPriority(CLEANUP_HIGH_WATERMARK_FRIENDS),
  REQUEST_PRIORITY_EMERGENCY_CLEANUP,
);
assert.equal(resolveCleanupRemovalPriority(49), REQUEST_PRIORITY_BACKGROUND);
assert.equal(
  resolveCleanupRemovalPriority(CLEANUP_HIGH_WATERMARK_FRIENDS),
  REQUEST_PRIORITY_EMERGENCY_CLEANUP,
);
assert.ok(REQUEST_PRIORITY_EMERGENCY_CLEANUP > REQUEST_PRIORITY_BACKGROUND);
assert.ok(REQUEST_PRIORITY_INTERACTIVE > REQUEST_PRIORITY_EMERGENCY_CLEANUP);

console.log("Cleanup friend selection & priority escalation rules passed.");
