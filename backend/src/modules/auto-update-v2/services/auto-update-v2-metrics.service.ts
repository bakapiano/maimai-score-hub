import { Injectable, Logger, Optional } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { Counter, Gauge, Histogram, type Registry } from 'prom-client';

import { PgService } from '../../../common/pg/pg.service';
import { MetricsService } from '../../observability/services/metrics.service';

@Injectable()
export class AutoUpdateV2MetricsService {
  private readonly logger = new Logger(AutoUpdateV2MetricsService.name);

  private readonly statesTotal?: Gauge<'state'>;
  private readonly probeModeUsers?: Gauge<'mode'>;
  private readonly dxnetBackoffUsers?: Gauge;
  private readonly dueProbeBacklog?: Gauge<'state'>;
  private readonly enrichOldestWaitSeconds?: Gauge;
  private readonly probeTotal?: Counter<'kind' | 'outcome'>;
  private readonly enrichTotal?: Counter<'priority' | 'outcome'>;
  private readonly manualPreemptTotal?: Counter<'preempted'>;
  private readonly creditDetectLatencySeconds?: Histogram<'state'>;
  private readonly e2eExportLatencySeconds?: Histogram<'stage'>;
  private readonly burstOffsetSeconds?: Histogram;
  private readonly creditIntervalSeconds?: Histogram;

  constructor(
    @Optional() private readonly pg?: PgService,
    @Optional() metrics?: MetricsService,
  ) {
    const register = metrics?.registry;
    if (!register) {
      return;
    }
    this.statesTotal = getOrCreateGauge(register, {
      name: 'msh_au2_states_total',
      help: 'Number of enabled Auto-Update V2 users by state machine state',
      labelNames: ['state'],
    });
    this.probeModeUsers = getOrCreateGauge(register, {
      name: 'msh_au2_probe_mode_users',
      help: 'Number of enabled Auto-Update V2 users by active sentinel mode',
      labelNames: ['mode'],
    });
    this.dxnetBackoffUsers = getOrCreateGauge(register, {
      name: 'msh_au2_dxnet_backoff_users',
      help: 'Number of enabled Auto-Update V2 users currently in DXNet backoff',
      labelNames: [],
    });
    this.dueProbeBacklog = getOrCreateGauge(register, {
      name: 'msh_au2_due_probe_backlog',
      help: 'Count of overdue Auto-Update V2 probe rows by state',
      labelNames: ['state'],
    });
    this.enrichOldestWaitSeconds = getOrCreateGauge(register, {
      name: 'msh_au2_enrich_oldest_wait_seconds',
      help: 'Age in seconds of the oldest pending Auto-Update V2 DXNet enrich row',
      labelNames: [],
    });
    this.probeTotal = getOrCreateCounter(register, {
      name: 'msh_au2_probe_total',
      help: 'Auto-Update V2 SDGB probe executions by kind and outcome',
      labelNames: ['kind', 'outcome'],
    });
    this.enrichTotal = getOrCreateCounter(register, {
      name: 'msh_au2_enrich_total',
      help: 'Auto-Update V2 DXNet enrich dispatches and outcomes',
      labelNames: ['priority', 'outcome'],
    });
    this.manualPreemptTotal = getOrCreateCounter(register, {
      name: 'msh_au2_manual_preempt_total',
      help: 'Manual update_score jobs executed by V2 cohort users (preempted=true if new charts found)',
      labelNames: ['preempted'],
    });
    this.creditDetectLatencySeconds = getOrCreateHistogram(register, {
      name: 'msh_au2_credit_detect_latency_seconds',
      help: 'Observed SDGB probe hit latency relative to expected window',
      labelNames: ['state'],
      buckets: [5, 15, 30, 60, 120, 300, 600, 900, 1800],
    });
    this.e2eExportLatencySeconds = getOrCreateHistogram(register, {
      name: 'msh_au2_e2e_export_latency_seconds',
      help: 'Auto-Update V2 downstream export latency by stage',
      labelNames: ['stage'],
      buckets: [0.5, 1, 2, 5, 10, 20, 40, 90, 180],
    });
    this.burstOffsetSeconds = getOrCreateHistogram(register, {
      name: 'msh_au2_burst_offset_seconds',
      help: 'Hit offset in seconds relative to burst center (actual - expected)',
      labelNames: [],
      buckets: [-180, -120, -60, -30, 0, 30, 60, 120, 180, 300],
    });
    this.creditIntervalSeconds = getOrCreateHistogram(register, {
      name: 'msh_au2_credit_interval_seconds',
      help: 'Observed interval in seconds between consecutive credits in a session',
      labelNames: [],
      buckets: [480, 600, 720, 900, 1200, 1500, 1800, 2400, 3000],
    });
  }

  recordProbe(
    kind: 'map' | 'rival',
    outcome:
      | 'hit'
      | 'unchanged'
      | 'error'
      | 'circuit_skipped'
      | 'qps_throttled',
  ): void {
    this.probeTotal?.inc({ kind, outcome });
  }

  recordEnrich(
    priority: 'fast' | 'cooling',
    outcome:
      | 'dispatched'
      | 'completed'
      | 'failed'
      | 'pruned'
      | 'backoff_skipped'
      | 'circuit_skipped'
      | 'orphan_released',
  ): void {
    this.enrichTotal?.inc({ priority, outcome });
  }

  recordManualPreempt(preempted: boolean): void {
    this.manualPreemptTotal?.inc({ preempted: preempted ? 'true' : 'false' });
  }

  observeCreditDetectLatency(
    state: 'idle' | 'in_session' | 'cooling',
    seconds: number,
  ): void {
    if (Number.isFinite(seconds) && seconds >= 0) {
      this.creditDetectLatencySeconds?.observe({ state }, seconds);
    }
  }

  observeE2eExportLatency(
    stage: 'hit_to_export1' | 'hit_to_enrich' | 'enrich_to_export2',
    seconds: number,
  ): void {
    if (Number.isFinite(seconds) && seconds >= 0) {
      this.e2eExportLatencySeconds?.observe({ stage }, seconds);
    }
  }

  observeBurstOffset(offsetSeconds: number): void {
    if (Number.isFinite(offsetSeconds)) {
      this.burstOffsetSeconds?.observe(offsetSeconds);
    }
  }

  observeCreditInterval(intervalSeconds: number): void {
    if (Number.isFinite(intervalSeconds) && intervalSeconds > 0) {
      this.creditIntervalSeconds?.observe(intervalSeconds);
    }
  }

  async refreshDbGauges(): Promise<{ inSessionCount: number }> {
    if (!this.pg) {
      return { inSessionCount: 0 };
    }
    try {
      const stateRes = await this.pg.db.execute(sql`
        SELECT
          COUNT(*) FILTER (WHERE state = 'idle')::int AS idle_cnt,
          COUNT(*) FILTER (WHERE state = 'in_session')::int AS in_session_cnt,
          COUNT(*) FILTER (WHERE state = 'cooling')::int AS cooling_cnt,
          COUNT(*) FILTER (WHERE probe_mode = 'map')::int AS map_cnt,
          COUNT(*) FILTER (WHERE probe_mode = 'rival')::int AS rival_cnt,
          COUNT(*) FILTER (WHERE dxnet_backoff_until IS NOT NULL AND dxnet_backoff_until > now())::int AS dxnet_backoff_cnt,
          COUNT(*) FILTER (WHERE state = 'idle' AND next_probe_at <= now() AND (probe_backoff_until IS NULL OR probe_backoff_until <= now()))::int AS due_idle,
          COUNT(*) FILTER (WHERE state = 'in_session' AND next_probe_at <= now() AND (probe_backoff_until IS NULL OR probe_backoff_until <= now()))::int AS due_in_session,
          COUNT(*) FILTER (WHERE state = 'cooling' AND next_probe_at <= now() AND (probe_backoff_until IS NULL OR probe_backoff_until <= now()))::int AS due_cooling,
          COALESCE(EXTRACT(EPOCH FROM (now() - MIN(enrich_due_at) FILTER (WHERE cardinality(dirty_diffs) > 0 AND active_dxnet_job_id IS NULL AND (dxnet_backoff_until IS NULL OR dxnet_backoff_until <= now())))), 0)::double precision AS oldest_enrich_wait
        FROM auto_update_v2_states
        WHERE enabled = true
      `);
      const row = (stateRes.rows?.[0] ?? {}) as Record<string, unknown>;
      const num = (k: string) => Number(row[k] ?? 0) || 0;
      const inSessionCount = num('in_session_cnt');

      this.statesTotal?.set({ state: 'idle' }, num('idle_cnt'));
      this.statesTotal?.set({ state: 'in_session' }, inSessionCount);
      this.statesTotal?.set({ state: 'cooling' }, num('cooling_cnt'));
      this.probeModeUsers?.set({ mode: 'map' }, num('map_cnt'));
      this.probeModeUsers?.set({ mode: 'rival' }, num('rival_cnt'));
      this.dxnetBackoffUsers?.set(num('dxnet_backoff_cnt'));
      this.dueProbeBacklog?.set({ state: 'idle' }, num('due_idle'));
      this.dueProbeBacklog?.set({ state: 'in_session' }, num('due_in_session'));
      this.dueProbeBacklog?.set({ state: 'cooling' }, num('due_cooling'));
      this.enrichOldestWaitSeconds?.set(Math.max(0, num('oldest_enrich_wait')));

      return { inSessionCount };
    } catch (err) {
      this.logger.warn(
        `failed refreshing au2 DB gauges: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { inSessionCount: 0 };
    }
  }
}

function getOrCreateGauge<T extends string>(
  register: Registry,
  opts: { name: string; help: string; labelNames: T[] },
): Gauge<T> {
  const existing = register.getSingleMetric(opts.name);
  if (existing) {
    return existing as Gauge<T>;
  }
  return new Gauge({ ...opts, registers: [register] });
}

function getOrCreateCounter<T extends string>(
  register: Registry,
  opts: { name: string; help: string; labelNames: T[] },
): Counter<T> {
  const existing = register.getSingleMetric(opts.name);
  if (existing) {
    return existing as Counter<T>;
  }
  return new Counter({ ...opts, registers: [register] });
}

function getOrCreateHistogram<T extends string>(
  register: Registry,
  opts: {
    name: string;
    help: string;
    labelNames: T[];
    buckets: number[];
  },
): Histogram<T> {
  const existing = register.getSingleMetric(opts.name);
  if (existing) {
    return existing as Histogram<T>;
  }
  return new Histogram({ ...opts, registers: [register] });
}
