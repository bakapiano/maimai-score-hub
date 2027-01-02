import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { CronJob } from 'cron';

import { PgService } from '../../../common/pg/pg.service';
import type { AutoUpdateTaskType } from '../../../common/pg/schema';
import { RedisService } from '../../../common/redis/redis.service';
import { ObservabilityIngestService } from '../../observability/services/observability-ingest.service';

const RATE_WINDOW_MINUTES = 15;
const SNAPSHOT_FENCE_TTL_MS = 120_000;
const PROJECT_TASK_TYPES = {
  fcfs: 'fcfs_enrichment',
  settled: 'settled_full_update',
  daily: 'daily_full_update',
} as const satisfies Record<string, AutoUpdateTaskType>;

type AutoUpdateProject = keyof typeof PROJECT_TASK_TYPES;
type QueueSnapshot = {
  pending: number;
  queuePercentilesMs: number[];
};
type QueueQueryRow = {
  pending: number;
  queue_percentiles_ms: number[] | null;
};
type TaskCountRow = { type: AutoUpdateTaskType; count: number };

@Injectable()
export class AutoUpdateMetricsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AutoUpdateMetricsService.name);
  private cron: CronJob | null = null;

  constructor(
    private readonly pg: PgService,
    private readonly observability: ObservabilityIngestService,
    private readonly redis: RedisService,
  ) {}

  onModuleInit(): void {
    if (process.env.PROCESS_ROLE === 'scheduler') {
      return;
    }
    this.cron = new CronJob(
      '* * * * *',
      () => {
        this.recordSnapshotOnce().catch((error) =>
          this.logger.warn(
            `failed to record auto-update pressure snapshot: ${
              error instanceof Error ? error.message : error
            }`,
          ),
        );
      },
      null,
      true,
    );
  }

  onModuleDestroy(): void {
    this.cron?.stop();
    this.cron = null;
  }

  async recordSnapshot(now: Date): Promise<void> {
    const since = new Date(now.getTime() - RATE_WINDOW_MINUTES * 60_000);
    const [enabledUsers, fcfs, settled, daily, completed, failures] =
      await Promise.all([
        this.countEnabledUsers(),
        this.queryFcfsQueue(now),
        this.querySettledQueue(now),
        this.queryDailyTaskQueue(now),
        this.queryTaskCounts('completed', since),
        this.queryTaskCounts('failed', since),
      ]);

    const completedByType = new Map(
      completed.map((row) => [row.type, Number(row.count)]),
    );
    const failuresByType = new Map(
      failures.map((row) => [row.type, Number(row.count)]),
    );
    const queues: Record<AutoUpdateProject, QueueSnapshot> = {
      fcfs,
      settled,
      daily,
    };

    this.observability.recordStructuredLogs({
      service: 'backend',
      workerKind: 'backend',
      entries: (Object.keys(PROJECT_TASK_TYPES) as AutoUpdateProject[]).map(
        (project) => {
          const taskType = PROJECT_TASK_TYPES[project];
          const queue = queues[project];
          const completedCount = completedByType.get(taskType) ?? 0;
          const completePerMinute = completedCount / RATE_WINDOW_MINUTES;
          return {
            ts: now.toISOString(),
            level: 'log' as const,
            eventName: 'auto_update_pressure_snapshot',
            message: 'auto_update_pressure_snapshot',
            attrs: {
              project,
              enabledUsers,
              pending: queue.pending,
              queueP50Ms: queue.queuePercentilesMs[0] ?? 0,
              queueP95Ms: queue.queuePercentilesMs[1] ?? 0,
              completePerMinute: round(completePerMinute, 2),
              drainEtaMinutes:
                queue.pending === 0
                  ? 0
                  : completePerMinute > 0
                    ? round(queue.pending / completePerMinute, 1)
                    : -1,
              recentFailures: failuresByType.get(taskType) ?? 0,
              rateWindowMinutes: RATE_WINDOW_MINUTES,
            },
          };
        },
      ),
    });
  }

  private async recordSnapshotOnce(): Promise<void> {
    const now = new Date();
    const minute = now.toISOString().slice(0, 16);
    const won = await this.redis.setNx(
      this.redis.key(`observability:auto-update-pressure:${minute}`),
      '1',
      SNAPSHOT_FENCE_TTL_MS,
    );
    if (won) {
      await this.recordSnapshot(now);
    }
  }

  private async countEnabledUsers(): Promise<number> {
    const [row] = await this.pg.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM auto_update_probe_states WHERE enabled = true`,
    );
    return Number(row?.count ?? 0);
  }

  private async queryFcfsQueue(now: Date): Promise<QueueSnapshot> {
    const [row] = await this.pg.query<QueueQueryRow>(
      `SELECT
         COUNT(*)::int AS pending,
         COALESCE(
           PERCENTILE_CONT(ARRAY[0.5, 0.95]) WITHIN GROUP (
             ORDER BY GREATEST(
               0,
               EXTRACT(EPOCH FROM ($1::timestamptz - COALESCE(next_fast_fcfs_at, updated_at))) * 1000
             )
           ),
           ARRAY[]::double precision[]
         ) AS queue_percentiles_ms
       FROM auto_update_probe_states
       WHERE enabled = true
         AND cardinality(pending_fast_fcfs_diffs) > 0
         AND (next_fast_fcfs_at IS NULL OR next_fast_fcfs_at <= $1)
         AND (backoff_until IS NULL OR backoff_until <= $1)`,
      [now],
    );
    return toQueueSnapshot(row);
  }

  private async querySettledQueue(now: Date): Promise<QueueSnapshot> {
    const [row] = await this.pg.query<QueueQueryRow>(
      `SELECT
         COUNT(*)::int AS pending,
         COALESCE(
           PERCENTILE_CONT(ARRAY[0.5, 0.95]) WITHIN GROUP (
             ORDER BY GREATEST(
               0,
               EXTRACT(EPOCH FROM ($1::timestamptz - pending_full_update_at)) * 1000
             )
           ),
           ARRAY[]::double precision[]
         ) AS queue_percentiles_ms
       FROM auto_update_probe_states
       WHERE enabled = true
         AND pending_full_update_at IS NOT NULL
         AND pending_full_update_at <= $1
         AND (backoff_until IS NULL OR backoff_until <= $1)`,
      [now],
    );
    return toQueueSnapshot(row);
  }

  private async queryDailyTaskQueue(now: Date): Promise<QueueSnapshot> {
    const [row] = await this.pg.query<QueueQueryRow>(
      `SELECT
         COUNT(*)::int AS pending,
         COALESCE(
           PERCENTILE_CONT(ARRAY[0.5, 0.95]) WITHIN GROUP (
             ORDER BY GREATEST(
               0,
               EXTRACT(EPOCH FROM ($1::timestamptz - run_at)) * 1000
             )
           ),
           ARRAY[]::double precision[]
         ) AS queue_percentiles_ms
       FROM auto_update_tasks
       WHERE type = $2
         AND status = 'queued'
         AND run_at <= $1`,
      [now, PROJECT_TASK_TYPES.daily],
    );
    return toQueueSnapshot(row);
  }

  private async queryTaskCounts(
    status: 'completed' | 'failed',
    since: Date,
  ): Promise<TaskCountRow[]> {
    return this.pg.query<TaskCountRow>(
      `SELECT type, COUNT(*)::int AS count
       FROM auto_update_tasks
       WHERE type IN ('fcfs_enrichment', 'settled_full_update', 'daily_full_update')
         AND status = $1
         AND updated_at >= $2
       GROUP BY type`,
      [status, since],
    );
  }
}

function toQueueSnapshot(row: QueueQueryRow | undefined): QueueSnapshot {
  if (!row) {
    return { pending: 0, queuePercentilesMs: [] };
  }
  const percentiles = Array.isArray(row.queue_percentiles_ms)
    ? row.queue_percentiles_ms.map((v) => Number(v))
    : [];
  return {
    pending: Number(row.pending ?? 0),
    queuePercentilesMs: percentiles,
  };
}

function round(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}
