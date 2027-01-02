import type {
  UpstreamChannel,
  UpstreamChannelStatus,
  UpstreamCircuitState,
} from '@maimai-score-hub/shared';
import { createHash } from 'node:crypto';

export type { UpstreamChannel, UpstreamChannelStatus, UpstreamCircuitState };

export const CHINA_OFFSET_MS = 8 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

export interface WorkerClassHealthObservation {
  ok: boolean;
  circuitOpen: boolean;
  observedAt: number;
  reason?: string | null;
}

export interface UpstreamCircuitRecord {
  channel: UpstreamChannel;
  state: UpstreamCircuitState;
  openedAt: number | null;
  recoveringSince: number | null;
  lastEventAt: number;
  lastProbeSuccessAt: number | null;
  halfOpenSuccesses: number;
  consecutiveOpenCount: number;
  reason: string | null;
  failureTimestamps: number[];
  workerClasses: Record<string, WorkerClassHealthObservation>;
}

export interface UpstreamCircuitConfig {
  /** Sliding window for counting transient failures. */
  failureWindowMs: number;
  /** Number of DXNet transient failures inside window to trip OPEN. */
  dxnetFailureThreshold: number;
  /** Minimum distinct SDGB worker classes required for consensus OPEN. */
  sdgbMinConsensusClasses: number;
  /** Max age of a worker class observation before it is treated as stale. */
  workerClassFreshnessMs: number;
  /** Consecutive distinct probe successes required to exit OPEN -> HALF_OPEN -> RECOVERING. */
  requiredHalfOpenSuccesses: number;
  /** Minimum time between two probe successes so concurrent pings count as one probe tick. */
  minHalfOpenProbeGapMs: number;
  /** Total duration of RECOVERING ramp-up before promoting to CLOSED. */
  recoveryDurationMs: number;
  /** Initial phase of RECOVERING where heavy jobs stay paused (heavyScale=0, backgroundScale=0.25). */
  recoveryPhase1Ms: number;
  /** Safety TTL: if OPEN/HALF_OPEN receives no events for this long, auto-decay to RECOVERING. */
  staleOpenTtlMs: number;
  /** Enable DXNet daily expected soft maintenance window (03:58-07:02 CST). */
  dxnetSoftWindowEnabled: boolean;
  /** Start minute of day in CST (default 03:58 = 238). */
  dxnetSoftWindowStartMinuteCst: number;
  /** End minute of day in CST (default 07:02 = 422). */
  dxnetSoftWindowEndMinuteCst: number;
  /** Base probe interval when OPEN (ms). */
  baseProbeIntervalMs: number;
  /** Max probe interval cap on repeated flaps (ms). */
  maxProbeIntervalMs: number;
}

export const DEFAULT_UPSTREAM_CIRCUIT_CONFIG: UpstreamCircuitConfig = {
  failureWindowMs: 30_000,
  dxnetFailureThreshold: 5,
  sdgbMinConsensusClasses: 2,
  workerClassFreshnessMs: 90_000,
  requiredHalfOpenSuccesses: 2,
  minHalfOpenProbeGapMs: 5_000,
  recoveryDurationMs: 5 * 60_000,
  recoveryPhase1Ms: 2 * 60_000,
  staleOpenTtlMs: 5 * 60_000,
  dxnetSoftWindowEnabled: true,
  dxnetSoftWindowStartMinuteCst: 3 * 60 + 58,
  dxnetSoftWindowEndMinuteCst: 7 * 60 + 2,
  baseProbeIntervalMs: 30_000,
  maxProbeIntervalMs: 120_000,
};

export type UpstreamCircuitSignal =
  | { kind: 'maintenance'; source: string; reason?: string | null }
  | { kind: 'failure'; source: string; reason?: string | null }
  | { kind: 'probe_success'; source: string }
  | {
      kind: 'probe_failure';
      source: string;
      isMaintenance?: boolean;
      reason?: string | null;
    }
  | {
      kind: 'worker_health';
      workerClass: string;
      ok: boolean;
      circuitOpen: boolean;
      reason?: string | null;
    };

export interface UpstreamTrafficPolicy {
  channel: UpstreamChannel;
  state: UpstreamCircuitState;
  maintenance: boolean;
  softWindow: boolean;
  allowInteractive: boolean;
  allowBackgroundDispatch: boolean;
  backgroundScale: number;
  heavyScale: number;
  shouldSuppressSingleNodeRecoveryHook: boolean;
  nextProbeIntervalMs: number;
  retryAfterSec: number;
  reason: string | null;
  since: string | null;
}

export interface TransitionResult {
  record: UpstreamCircuitRecord;
  previousState: UpstreamCircuitState;
  nextState: UpstreamCircuitState;
  transitioned: boolean;
}

export function createInitialCircuitRecord(
  channel: UpstreamChannel,
  nowMs: number,
): UpstreamCircuitRecord {
  return {
    channel,
    state: 'closed',
    openedAt: null,
    recoveringSince: null,
    lastEventAt: nowMs,
    lastProbeSuccessAt: null,
    halfOpenSuccesses: 0,
    consecutiveOpenCount: 0,
    reason: null,
    failureTimestamps: [],
    workerClasses: {},
  };
}

export function getCstMinuteOfDay(nowMs: number): number {
  const cst = new Date(nowMs + CHINA_OFFSET_MS);
  return cst.getUTCHours() * 60 + cst.getUTCMinutes();
}

export function isDxnetSoftMaintenanceWindow(
  nowMs: number,
  config: UpstreamCircuitConfig = DEFAULT_UPSTREAM_CIRCUIT_CONFIG,
): boolean {
  if (!config.dxnetSoftWindowEnabled) {
    return false;
  }
  const minute = getCstMinuteOfDay(nowMs);
  const start = config.dxnetSoftWindowStartMinuteCst;
  const end = config.dxnetSoftWindowEndMinuteCst;
  if (start <= end) {
    return minute >= start && minute < end;
  }
  // Wrap-around midnight support
  return minute >= start || minute < end;
}

/**
 * Pure time-based progression without new external signals:
 * - Promotes RECOVERING -> CLOSED once `recoveryDurationMs` elapses.
 * - Safety-decays stale OPEN / HALF_OPEN -> RECOVERING if no signals arrive for `staleOpenTtlMs`
 *   so a crashed reporter can never permanently brick an upstream channel.
 */
export function advanceCircuitByTime(
  raw: UpstreamCircuitRecord | null,
  channel: UpstreamChannel,
  nowMs: number,
  config: UpstreamCircuitConfig = DEFAULT_UPSTREAM_CIRCUIT_CONFIG,
): UpstreamCircuitRecord {
  const record = raw
    ? cloneRecord(raw)
    : createInitialCircuitRecord(channel, nowMs);

  record.failureTimestamps = record.failureTimestamps.filter(
    (ts) => ts >= nowMs - config.failureWindowMs && ts <= nowMs,
  );

  for (const [cls, obs] of Object.entries(record.workerClasses)) {
    if (nowMs - obs.observedAt > config.workerClassFreshnessMs) {
      delete record.workerClasses[cls];
    }
  }

  if (
    (record.state === 'open' || record.state === 'half_open') &&
    nowMs - record.lastEventAt >= config.staleOpenTtlMs
  ) {
    record.state = 'recovering';
    record.recoveringSince = record.lastEventAt + config.staleOpenTtlMs;
    record.halfOpenSuccesses = 0;
    record.reason = record.reason ?? 'stale_open_auto_decay';
  }

  if (record.state === 'recovering') {
    const recoveringSince = record.recoveringSince ?? record.lastEventAt;
    if (nowMs - recoveringSince >= config.recoveryDurationMs) {
      record.state = 'closed';
      record.openedAt = null;
      record.recoveringSince = null;
      record.halfOpenSuccesses = 0;
      record.consecutiveOpenCount = 0;
      record.reason = null;
      record.failureTimestamps = [];
    }
  }

  return record;
}

export function applyCircuitSignal(
  raw: UpstreamCircuitRecord | null,
  channel: UpstreamChannel,
  signal: UpstreamCircuitSignal,
  nowMs: number,
  config: UpstreamCircuitConfig = DEFAULT_UPSTREAM_CIRCUIT_CONFIG,
): TransitionResult {
  const record = advanceCircuitByTime(raw, channel, nowMs, config);
  const previousState = record.state;

  switch (signal.kind) {
    case 'maintenance':
      transitionToOpen(record, nowMs, signal.reason ?? 'upstream_maintenance');
      break;
    case 'failure':
      applyFailureSignal(record, channel, signal.reason ?? null, nowMs, config);
      break;
    case 'probe_success':
      applyProbeSuccess(record, nowMs, config);
      break;
    case 'probe_failure':
      applyProbeFailureSignal(
        record,
        channel,
        Boolean(signal.isMaintenance),
        signal.reason ?? null,
        nowMs,
        config,
      );
      break;
    case 'worker_health':
      applyWorkerHealthSignal(record, signal, nowMs, config);
      break;
  }

  return {
    record,
    previousState,
    nextState: record.state,
    transitioned: previousState !== record.state,
  };
}

function applyFailureSignal(
  record: UpstreamCircuitRecord,
  channel: UpstreamChannel,
  reason: string | null,
  nowMs: number,
  config: UpstreamCircuitConfig,
): void {
  record.lastEventAt = nowMs;
  record.failureTimestamps.push(nowMs);
  if (record.state === 'open') {
    record.reason = reason ?? record.reason ?? 'upstream_failure';
    return;
  }
  if (record.state === 'half_open') {
    transitionToOpen(record, nowMs, reason ?? 'half_open_failure');
    return;
  }
  if (
    record.state === 'recovering' &&
    record.failureTimestamps.length >=
      Math.max(2, Math.ceil(config.dxnetFailureThreshold / 2))
  ) {
    transitionToOpen(record, nowMs, reason ?? 'recovering_failure_burst');
    return;
  }
  if (
    channel === 'dxnet' &&
    record.state === 'closed' &&
    record.failureTimestamps.length >= config.dxnetFailureThreshold
  ) {
    transitionToOpen(record, nowMs, reason ?? 'dxnet_failure_burst');
  }
}

function applyProbeFailureSignal(
  record: UpstreamCircuitRecord,
  channel: UpstreamChannel,
  isMaintenance: boolean,
  reason: string | null,
  nowMs: number,
  config: UpstreamCircuitConfig,
): void {
  if (
    isMaintenance ||
    record.state === 'half_open' ||
    record.state === 'recovering'
  ) {
    transitionToOpen(
      record,
      nowMs,
      reason ??
        (isMaintenance
          ? 'upstream_maintenance'
          : 'probe_failed_during_recovery'),
    );
    return;
  }
  if (record.state === 'open') {
    record.lastEventAt = nowMs;
    if (reason) {
      record.reason = reason;
    }
    return;
  }
  record.lastEventAt = nowMs;
  record.failureTimestamps.push(nowMs);
  if (
    channel === 'dxnet' &&
    record.failureTimestamps.length >= config.dxnetFailureThreshold
  ) {
    transitionToOpen(record, nowMs, reason ?? 'dxnet_probe_failure_burst');
  }
}

function applyWorkerHealthSignal(
  record: UpstreamCircuitRecord,
  signal: Extract<UpstreamCircuitSignal, { kind: 'worker_health' }>,
  nowMs: number,
  config: UpstreamCircuitConfig,
): void {
  record.workerClasses[signal.workerClass] = {
    ok: signal.ok,
    circuitOpen: signal.circuitOpen,
    observedAt: nowMs,
    reason: signal.reason ?? null,
  };
  const freshObservations = Object.values(record.workerClasses).filter(
    (obs) => nowMs - obs.observedAt <= config.workerClassFreshnessMs,
  );
  const anyHealthy = freshObservations.some(
    (obs) => obs.ok && !obs.circuitOpen,
  );
  const allUnhealthy =
    freshObservations.length >= config.sdgbMinConsensusClasses &&
    freshObservations.every((obs) => !obs.ok || obs.circuitOpen);

  if (allUnhealthy) {
    const reason =
      signal.reason ??
      (freshObservations.every((obs) => obs.circuitOpen)
        ? 'sdgb_all_workers_circuit_open'
        : 'sdgb_all_workers_unhealthy');
    if (record.state === 'open') {
      record.lastEventAt = nowMs;
      record.reason = reason;
    } else {
      transitionToOpen(record, nowMs, reason);
    }
    return;
  }
  if (anyHealthy) {
    if (record.state === 'open' || record.state === 'half_open') {
      applyProbeSuccess(record, nowMs, config);
    } else {
      record.lastEventAt = nowMs;
      if (record.state === 'closed') {
        record.failureTimestamps = [];
      }
    }
    return;
  }
  if (record.state === 'open') {
    record.lastEventAt = nowMs;
  }
}

export function getTrafficPolicy(
  raw: UpstreamCircuitRecord | null,
  channel: UpstreamChannel,
  nowMs: number,
  config: UpstreamCircuitConfig = DEFAULT_UPSTREAM_CIRCUIT_CONFIG,
): UpstreamTrafficPolicy {
  const record = advanceCircuitByTime(raw, channel, nowMs, config);
  const softWindow =
    channel === 'dxnet' && isDxnetSoftMaintenanceWindow(nowMs, config);

  const isHardBlocked = record.state === 'open' || record.state === 'half_open';
  const allowInteractive = !isHardBlocked;

  let backgroundScale = 1;
  let heavyScale = 1;
  let allowBackgroundDispatch = true;

  if (isHardBlocked || softWindow) {
    allowBackgroundDispatch = false;
    backgroundScale = 0;
    heavyScale = 0;
  } else if (record.state === 'recovering') {
    const recoveringSince = record.recoveringSince ?? record.lastEventAt;
    const elapsed = Math.max(0, nowMs - recoveringSince);
    if (elapsed < config.recoveryPhase1Ms) {
      backgroundScale = 0.25;
      heavyScale = 0;
    } else {
      backgroundScale = 0.5;
      heavyScale = 0.5;
    }
  }

  const nextProbeIntervalMs = computeProbeIntervalMs(
    record,
    softWindow,
    config,
  );
  const retryAfterSec = computeRetryAfterSec(
    record,
    channel,
    nowMs,
    softWindow,
    config,
  );

  return {
    channel,
    state: record.state,
    maintenance: isHardBlocked,
    softWindow,
    allowInteractive,
    allowBackgroundDispatch,
    backgroundScale,
    heavyScale,
    shouldSuppressSingleNodeRecoveryHook: channel === 'sdgb' && isHardBlocked,
    nextProbeIntervalMs,
    retryAfterSec,
    reason: record.reason,
    since:
      record.openedAt !== null ? new Date(record.openedAt).toISOString() : null,
  };
}

export function toPublicChannelStatus(
  policy: UpstreamTrafficPolicy,
): UpstreamChannelStatus {
  return {
    channel: policy.channel,
    state: policy.state,
    maintenance: policy.maintenance,
    softWindow: policy.softWindow,
    allowInteractive: policy.allowInteractive,
    allowBackgroundDispatch: policy.allowBackgroundDispatch,
    backgroundScale: policy.backgroundScale,
    heavyScale: policy.heavyScale,
    reason: policy.reason,
    since: policy.since,
    retryAfterSec: policy.retryAfterSec,
  };
}

/**
 * Computes a jittered deferral timestamp for in-flight background jobs that hit
 * upstream maintenance, preventing thundering-herd spikes when service resumes.
 */
export function computeDeferredRunAt(
  channel: UpstreamChannel,
  nowMs: number,
  jitterSeed: string,
  config: UpstreamCircuitConfig = DEFAULT_UPSTREAM_CIRCUIT_CONFIG,
): Date {
  if (channel === 'dxnet' && isDxnetSoftMaintenanceWindow(nowMs, config)) {
    const windowEndMs = nextCstMinuteTimestamp(
      nowMs,
      config.dxnetSoftWindowEndMinuteCst,
    );
    const jitterMs = deterministicJitterMs(
      `${channel}:${jitterSeed}:${Math.floor(windowEndMs / 60_000)}`,
      15 * 60_000,
    );
    return new Date(windowEndMs + jitterMs);
  }
  const baseDelayMs = 10 * 60_000;
  const jitterMs = deterministicJitterMs(
    `${channel}:${jitterSeed}:${Math.floor(nowMs / 60_000)}`,
    10 * 60_000,
  );
  return new Date(nowMs + baseDelayMs + jitterMs);
}

export function scaleLimit(limit: number, scale: number): number {
  if (limit <= 0 || scale <= 0) {
    return 0;
  }
  if (scale >= 1) {
    return limit;
  }
  return Math.max(1, Math.ceil(limit * scale));
}

function transitionToOpen(
  record: UpstreamCircuitRecord,
  nowMs: number,
  reason: string,
): void {
  const wasOpen = record.state === 'open';
  record.state = 'open';
  if (!wasOpen) {
    record.openedAt = record.openedAt ?? nowMs;
    record.consecutiveOpenCount = Math.min(record.consecutiveOpenCount + 1, 10);
  }
  record.recoveringSince = null;
  record.halfOpenSuccesses = 0;
  record.lastEventAt = nowMs;
  record.reason = reason;
  record.failureTimestamps = [];
}

function applyProbeSuccess(
  record: UpstreamCircuitRecord,
  nowMs: number,
  config: UpstreamCircuitConfig,
): void {
  record.lastEventAt = nowMs;
  if (record.state === 'closed') {
    record.failureTimestamps = [];
    return;
  }
  if (record.state === 'recovering') {
    const recoveringSince = record.recoveringSince ?? nowMs;
    if (nowMs - recoveringSince >= config.recoveryDurationMs) {
      record.state = 'closed';
      record.openedAt = null;
      record.recoveringSince = null;
      record.halfOpenSuccesses = 0;
      record.consecutiveOpenCount = 0;
      record.reason = null;
      record.failureTimestamps = [];
    }
    return;
  }

  // Deduplicate concurrent probes firing within the same poll tick (e.g. SDGB
  // stable + recoverable pinged in parallel at the same millisecond).
  if (
    record.lastProbeSuccessAt !== null &&
    nowMs - record.lastProbeSuccessAt < config.minHalfOpenProbeGapMs
  ) {
    return;
  }
  record.lastProbeSuccessAt = nowMs;

  if (record.state === 'open') {
    record.halfOpenSuccesses = 1;
    if (record.halfOpenSuccesses >= config.requiredHalfOpenSuccesses) {
      promoteToRecovering(record, nowMs);
    } else {
      record.state = 'half_open';
    }
    return;
  }

  // state === 'half_open'
  record.halfOpenSuccesses += 1;
  if (record.halfOpenSuccesses >= config.requiredHalfOpenSuccesses) {
    promoteToRecovering(record, nowMs);
  }
}

function promoteToRecovering(
  record: UpstreamCircuitRecord,
  nowMs: number,
): void {
  record.state = 'recovering';
  record.recoveringSince = nowMs;
  record.openedAt = null;
  record.halfOpenSuccesses = 0;
  record.consecutiveOpenCount = 0;
  record.failureTimestamps = [];
}

function computeProbeIntervalMs(
  record: UpstreamCircuitRecord,
  softWindow: boolean,
  config: UpstreamCircuitConfig,
): number {
  if (record.state === 'half_open') {
    return Math.min(15_000, config.baseProbeIntervalMs);
  }
  if (record.state === 'open') {
    if (softWindow) {
      return 60_000;
    }
    const factor = Math.pow(2, Math.max(0, record.consecutiveOpenCount - 1));
    return Math.min(
      config.maxProbeIntervalMs,
      config.baseProbeIntervalMs * factor,
    );
  }
  return config.baseProbeIntervalMs;
}

function computeRetryAfterSec(
  record: UpstreamCircuitRecord,
  channel: UpstreamChannel,
  nowMs: number,
  softWindow: boolean,
  config: UpstreamCircuitConfig,
): number {
  if (record.state === 'closed' || record.state === 'recovering') {
    return 0;
  }
  if (channel === 'dxnet' && softWindow) {
    const endMs = nextCstMinuteTimestamp(
      nowMs,
      config.dxnetSoftWindowEndMinuteCst,
    );
    return Math.max(30, Math.ceil((endMs - nowMs) / 1000));
  }
  return Math.max(
    30,
    Math.ceil(computeProbeIntervalMs(record, false, config) / 1000),
  );
}

function nextCstMinuteTimestamp(
  nowMs: number,
  targetMinuteOfDay: number,
): number {
  const cst = new Date(nowMs + CHINA_OFFSET_MS);
  const cstDayStartUtc =
    Date.UTC(cst.getUTCFullYear(), cst.getUTCMonth(), cst.getUTCDate()) -
    CHINA_OFFSET_MS;
  const candidate = cstDayStartUtc + targetMinuteOfDay * 60_000;
  return candidate > nowMs ? candidate : candidate + DAY_MS;
}

function deterministicJitterMs(seed: string, maxExclusiveMs: number): number {
  if (maxExclusiveMs <= 1) {
    return 0;
  }
  const digest = createHash('sha256').update(seed).digest();
  return digest.readUInt32BE(0) % maxExclusiveMs;
}

function cloneRecord(raw: UpstreamCircuitRecord): UpstreamCircuitRecord {
  const workerClasses: Record<string, WorkerClassHealthObservation> = {};
  for (const [k, v] of Object.entries(raw.workerClasses ?? {})) {
    workerClasses[k] = { ...v };
  }
  return {
    ...raw,
    failureTimestamps: [...(raw.failureTimestamps ?? [])],
    workerClasses,
  };
}
