import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type {
  UpstreamChannel,
  UpstreamStatusResponse,
} from '@maimai-score-hub/shared';

import { RedisService } from '../redis/redis.service';
import { MetricsService } from '../../modules/observability/services/metrics.service';
import { UpstreamMaintenanceException } from './upstream-circuit.exception';
import {
  DEFAULT_UPSTREAM_CIRCUIT_CONFIG,
  advanceCircuitByTime,
  applyCircuitSignal,
  computeDeferredRunAt,
  getTrafficPolicy,
  scaleLimit,
  toPublicChannelStatus,
  type UpstreamCircuitConfig,
  type UpstreamCircuitRecord,
  type UpstreamCircuitSignal,
  type UpstreamTrafficPolicy,
} from './upstream-circuit.state-machine';

const REDIS_RECORD_TTL_SECONDS = 24 * 60 * 60;
const LOCAL_CACHE_TTL_MS = 2_000;
const CAS_MAX_ATTEMPTS = 5;

function parsePositiveInt(
  raw: string | number | undefined,
  fallback: number,
): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function parseBoolean(
  raw: string | boolean | undefined,
  fallback: boolean,
): boolean {
  if (raw === undefined || raw === null || raw === '') {
    return fallback;
  }
  return raw === true || raw === 'true';
}

@Injectable()
export class UpstreamCircuitService {
  private readonly logger = new Logger(UpstreamCircuitService.name);
  readonly config: UpstreamCircuitConfig;
  private readonly cache = new Map<
    UpstreamChannel,
    { record: UpstreamCircuitRecord | null; fetchedAt: number }
  >();

  constructor(
    private readonly redis: RedisService,
    @Optional() configService?: ConfigService,
    @Optional() private readonly metrics?: MetricsService,
  ) {
    const get = <T>(key: string): T | undefined => configService?.get<T>(key);
    this.config = {
      ...DEFAULT_UPSTREAM_CIRCUIT_CONFIG,
      failureWindowMs: parsePositiveInt(
        get<string | number>('UPSTREAM_CIRCUIT_FAILURE_WINDOW_MS'),
        DEFAULT_UPSTREAM_CIRCUIT_CONFIG.failureWindowMs,
      ),
      dxnetFailureThreshold: parsePositiveInt(
        get<string | number>('UPSTREAM_CIRCUIT_DXNET_FAILURE_THRESHOLD'),
        DEFAULT_UPSTREAM_CIRCUIT_CONFIG.dxnetFailureThreshold,
      ),
      sdgbMinConsensusClasses: parsePositiveInt(
        get<string | number>('UPSTREAM_CIRCUIT_SDGB_MIN_CONSENSUS_CLASSES'),
        DEFAULT_UPSTREAM_CIRCUIT_CONFIG.sdgbMinConsensusClasses,
      ),
      workerClassFreshnessMs: parsePositiveInt(
        get<string | number>('UPSTREAM_CIRCUIT_WORKER_CLASS_FRESHNESS_MS'),
        DEFAULT_UPSTREAM_CIRCUIT_CONFIG.workerClassFreshnessMs,
      ),
      requiredHalfOpenSuccesses: parsePositiveInt(
        get<string | number>('UPSTREAM_CIRCUIT_HALF_OPEN_SUCCESSES'),
        DEFAULT_UPSTREAM_CIRCUIT_CONFIG.requiredHalfOpenSuccesses,
      ),
      minHalfOpenProbeGapMs: parsePositiveInt(
        get<string | number>('UPSTREAM_CIRCUIT_HALF_OPEN_PROBE_GAP_MS'),
        DEFAULT_UPSTREAM_CIRCUIT_CONFIG.minHalfOpenProbeGapMs,
      ),
      recoveryDurationMs: parsePositiveInt(
        get<string | number>('UPSTREAM_CIRCUIT_RECOVERY_DURATION_MS'),
        DEFAULT_UPSTREAM_CIRCUIT_CONFIG.recoveryDurationMs,
      ),
      recoveryPhase1Ms: parsePositiveInt(
        get<string | number>('UPSTREAM_CIRCUIT_RECOVERY_PHASE1_MS'),
        DEFAULT_UPSTREAM_CIRCUIT_CONFIG.recoveryPhase1Ms,
      ),
      staleOpenTtlMs: parsePositiveInt(
        get<string | number>('UPSTREAM_CIRCUIT_STALE_OPEN_TTL_MS'),
        DEFAULT_UPSTREAM_CIRCUIT_CONFIG.staleOpenTtlMs,
      ),
      dxnetSoftWindowEnabled: parseBoolean(
        get<string | boolean>('UPSTREAM_CIRCUIT_DXNET_SOFT_WINDOW_ENABLED'),
        DEFAULT_UPSTREAM_CIRCUIT_CONFIG.dxnetSoftWindowEnabled,
      ),
    };
  }

  private redisKey(channel: UpstreamChannel): string {
    return this.redis.key(`upstream:circuit:${channel}`);
  }

  async getTrafficPolicy(
    channel: UpstreamChannel,
    now = new Date(),
  ): Promise<UpstreamTrafficPolicy> {
    const nowMs = now.getTime();
    const record = await this.loadRecord(channel, nowMs);
    const policy = getTrafficPolicy(record, channel, nowMs, this.config);
    this.metrics?.setUpstreamCircuitState(channel, policy.state);
    return policy;
  }

  async getPublicStatus(now = new Date()): Promise<UpstreamStatusResponse> {
    const [dxnet, sdgb] = await Promise.all([
      this.getTrafficPolicy('dxnet', now),
      this.getTrafficPolicy('sdgb', now),
    ]);
    return {
      dxnet: toPublicChannelStatus(dxnet),
      sdgb: toPublicChannelStatus(sdgb),
      evaluatedAt: now.toISOString(),
    };
  }

  async assertInteractiveAllowed(
    channel: UpstreamChannel,
    now = new Date(),
  ): Promise<UpstreamTrafficPolicy> {
    const policy = await this.getTrafficPolicy(channel, now);
    if (!policy.allowInteractive) {
      throw new UpstreamMaintenanceException({
        channel,
        state: policy.state,
        retryAfterSec: policy.retryAfterSec,
        reason: policy.reason,
      });
    }
    return policy;
  }

  computeDeferredRunAt(
    channel: UpstreamChannel,
    now: Date,
    jitterSeed: string,
  ): Date {
    return computeDeferredRunAt(
      channel,
      now.getTime(),
      jitterSeed,
      this.config,
    );
  }

  scaleLimit(limit: number, scale: number): number {
    return scaleLimit(limit, scale);
  }

  async recordDxnetHealth(input: {
    state: 'ok' | 'maintenance' | 'error';
    source: string;
    reason?: string | null;
    now?: Date;
  }): Promise<UpstreamTrafficPolicy> {
    const signal: UpstreamCircuitSignal =
      input.state === 'maintenance'
        ? {
            kind: 'maintenance',
            source: input.source,
            reason: input.reason ?? 'dxnet_http_503_maintenance',
          }
        : input.state === 'ok'
          ? { kind: 'probe_success', source: input.source }
          : {
              kind: 'probe_failure',
              source: input.source,
              isMaintenance: false,
              reason: input.reason ?? 'dxnet_health_error',
            };
    return this.recordSignal('dxnet', signal, input.now);
  }

  async recordDxnetMaintenance(
    source: string,
    reason = 'dxnet_http_503_maintenance',
    now = new Date(),
  ): Promise<UpstreamTrafficPolicy> {
    return this.recordSignal(
      'dxnet',
      { kind: 'maintenance', source, reason },
      now,
    );
  }

  async recordDxnetFailure(
    source: string,
    reason = 'dxnet_upstream_error',
    now = new Date(),
  ): Promise<UpstreamTrafficPolicy> {
    return this.recordSignal('dxnet', { kind: 'failure', source, reason }, now);
  }

  async recordSdgbWorkerHealth(input: {
    workerClass: string;
    ok: boolean;
    circuitOpen: boolean;
    reason?: string | null;
    now?: Date;
  }): Promise<UpstreamTrafficPolicy> {
    return this.recordSignal(
      'sdgb',
      {
        kind: 'worker_health',
        workerClass: input.workerClass,
        ok: input.ok,
        circuitOpen: input.circuitOpen,
        reason: input.reason ?? null,
      },
      input.now,
    );
  }

  async recordSdgbMaintenance(
    source: string,
    reason = 'sdgb_upstream_maintenance',
    now = new Date(),
  ): Promise<UpstreamTrafficPolicy> {
    return this.recordSignal(
      'sdgb',
      { kind: 'maintenance', source, reason },
      now,
    );
  }

  async recordSignal(
    channel: UpstreamChannel,
    signal: UpstreamCircuitSignal,
    now = new Date(),
  ): Promise<UpstreamTrafficPolicy> {
    const nowMs = now.getTime();
    const key = this.redisKey(channel);

    let finalRecord: UpstreamCircuitRecord | null = null;
    let transitionInfo: {
      from: string;
      to: string;
      reason: string;
    } | null = null;

    try {
      for (let attempt = 0; attempt < CAS_MAX_ATTEMPTS; attempt++) {
        const existing = await this.redis.getJson<UpstreamCircuitRecord>(key);
        const applied = applyCircuitSignal(
          existing,
          channel,
          signal,
          nowMs,
          this.config,
        );

        let saved: boolean;
        if (existing === null) {
          saved = await this.redis.setNx(
            key,
            JSON.stringify(applied.record),
            REDIS_RECORD_TTL_SECONDS * 1000,
          );
          if (!saved && attempt === CAS_MAX_ATTEMPTS - 1) {
            await this.redis.setJson(key, applied.record, {
              ttlSeconds: REDIS_RECORD_TTL_SECONDS,
            });
            saved = true;
          }
        } else {
          saved = await this.redis.compareAndSetJson(
            key,
            existing,
            applied.record,
            REDIS_RECORD_TTL_SECONDS,
          );
          if (!saved && attempt === CAS_MAX_ATTEMPTS - 1) {
            await this.redis.setJson(key, applied.record, {
              ttlSeconds: REDIS_RECORD_TTL_SECONDS,
            });
            saved = true;
          }
        }

        if (saved) {
          finalRecord = applied.record;
          if (applied.transitioned) {
            transitionInfo = {
              from: applied.previousState,
              to: applied.nextState,
              reason: applied.record.reason ?? signal.kind,
            };
          }
          break;
        }
      }
    } catch (error) {
      this.logger.warn(
        `Upstream circuit Redis update failed (${channel}): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      const fallbackExisting = this.cache.get(channel)?.record ?? null;
      const applied = applyCircuitSignal(
        fallbackExisting,
        channel,
        signal,
        nowMs,
        this.config,
      );
      finalRecord = applied.record;
    }

    if (finalRecord) {
      this.cache.set(channel, { record: finalRecord, fetchedAt: Date.now() });
    }

    const policy = getTrafficPolicy(finalRecord, channel, nowMs, this.config);
    this.metrics?.setUpstreamCircuitState(channel, policy.state);
    if (transitionInfo) {
      this.metrics?.incUpstreamCircuitTransition(
        channel,
        transitionInfo.from,
        transitionInfo.to,
        transitionInfo.reason,
      );
      this.logger.warn(
        `Upstream circuit [${channel}] transitioned ${transitionInfo.from} -> ${transitionInfo.to} (reason=${transitionInfo.reason})`,
      );
    }
    return policy;
  }

  /** Test helper to clear local read cache and Redis state for a channel. */
  async resetChannelForTests(channel: UpstreamChannel): Promise<void> {
    this.cache.delete(channel);
    await this.redis.del(this.redisKey(channel));
  }

  private async loadRecord(
    channel: UpstreamChannel,
    nowMs: number,
  ): Promise<UpstreamCircuitRecord | null> {
    const cached = this.cache.get(channel);
    if (cached && Date.now() - cached.fetchedAt < LOCAL_CACHE_TTL_MS) {
      return cached.record
        ? advanceCircuitByTime(cached.record, channel, nowMs, this.config)
        : null;
    }
    try {
      const record = await this.redis.getJson<UpstreamCircuitRecord>(
        this.redisKey(channel),
      );
      this.cache.set(channel, { record, fetchedAt: Date.now() });
      return record
        ? advanceCircuitByTime(record, channel, nowMs, this.config)
        : null;
    } catch (error) {
      this.logger.debug(
        `Upstream circuit Redis read failed (${channel}), failing open: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return cached?.record ?? null;
    }
  }
}
