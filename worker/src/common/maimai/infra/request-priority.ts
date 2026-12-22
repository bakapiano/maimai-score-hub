import { DXNET_PRIORITY } from "@maimai-score-hub/shared";

/** Unified 5-level DXNet throttle priorities aligned with @maimai-score-hub/shared DXNET_PRIORITY. */
export const REQUEST_PRIORITY_MAINTENANCE = DXNET_PRIORITY.maintenance;
export const REQUEST_PRIORITY_BACKGROUND = DXNET_PRIORITY.background;
export const REQUEST_PRIORITY_USER_SYNC = DXNET_PRIORITY.userSync;
export const REQUEST_PRIORITY_INTERACTIVE = DXNET_PRIORITY.interactive;
export const REQUEST_PRIORITY_IMMEDIATE = DXNET_PRIORITY.immediate;

/** High-watermark cleanup preempts background auto-update (1) while yielding to interactive logins (3/4). */
export const REQUEST_PRIORITY_EMERGENCY_CLEANUP = DXNET_PRIORITY.userSync;

/** Backwards-compatible aliases. */
export const REQUEST_PRIORITY_UPDATE_SCORE = REQUEST_PRIORITY_USER_SYNC;
export const REQUEST_PRIORITY_USER_AUTH_REQUEST = REQUEST_PRIORITY_INTERACTIVE;
