import assert from "node:assert/strict";

import {
  CLEANUP_HIGH_WATERMARK_FRIENDS,
  resolveCleanupRemovalPriority,
  resolveCleanupScanPriority,
} from "../common/bots/background-tasks/cleanup-friends.ts";
import {
  REQUEST_PRIORITY_BACKGROUND,
  REQUEST_PRIORITY_EMERGENCY_CLEANUP,
  REQUEST_PRIORITY_INTERACTIVE,
} from "../common/maimai/infra/request-priority.ts";

assert.equal(CLEANUP_HIGH_WATERMARK_FRIENDS, 50);

// Cleanup priority anti-starvation escalation at high watermark (>=50 friends).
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

console.log("Cleanup priority escalation rules passed.");
