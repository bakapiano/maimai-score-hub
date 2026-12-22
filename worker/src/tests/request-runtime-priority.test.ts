import assert from "node:assert/strict";

import {
  REQUEST_PRIORITY_BACKGROUND,
  REQUEST_PRIORITY_EMERGENCY_CLEANUP,
  REQUEST_PRIORITY_IMMEDIATE,
  REQUEST_PRIORITY_INTERACTIVE,
  REQUEST_PRIORITY_MAINTENANCE,
  REQUEST_PRIORITY_USER_SYNC,
} from "../common/maimai/infra/request-priority.ts";
import { DXNET_PRIORITY, getJobTypePriority } from "@maimai-score-hub/shared";

// Verify unified 5-level priority ladder matches @maimai-score-hub/shared.
assert.equal(REQUEST_PRIORITY_MAINTENANCE, DXNET_PRIORITY.maintenance);
assert.equal(REQUEST_PRIORITY_BACKGROUND, DXNET_PRIORITY.background);
assert.equal(REQUEST_PRIORITY_USER_SYNC, DXNET_PRIORITY.userSync);
assert.equal(REQUEST_PRIORITY_INTERACTIVE, DXNET_PRIORITY.interactive);
assert.equal(REQUEST_PRIORITY_IMMEDIATE, DXNET_PRIORITY.immediate);

assert.ok(REQUEST_PRIORITY_MAINTENANCE < REQUEST_PRIORITY_BACKGROUND);
assert.ok(REQUEST_PRIORITY_BACKGROUND < REQUEST_PRIORITY_EMERGENCY_CLEANUP);
assert.equal(REQUEST_PRIORITY_EMERGENCY_CLEANUP, REQUEST_PRIORITY_USER_SYNC);
assert.ok(REQUEST_PRIORITY_USER_SYNC < REQUEST_PRIORITY_INTERACTIVE);
assert.ok(REQUEST_PRIORITY_INTERACTIVE < REQUEST_PRIORITY_IMMEDIATE);

const friendRequestPriority = getJobTypePriority("send_friend_request");
const acceptRequestPriority = getJobTypePriority("accept_friend_request");
const updateScorePriority = getJobTypePriority("update_score");

assert.equal(friendRequestPriority, acceptRequestPriority);
assert.ok(friendRequestPriority > updateScorePriority);
assert.ok(REQUEST_PRIORITY_IMMEDIATE > friendRequestPriority);

console.log("Pinned unified 5-level maimai request priority mapping.");
