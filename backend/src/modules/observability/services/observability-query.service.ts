/* eslint-disable max-lines */
import { Injectable } from '@nestjs/common';
import { and, asc, count, desc, eq, gte, inArray } from 'drizzle-orm';

import { descNullsLast } from '../../../common/pg/pg-order';
import { PgService } from '../../../common/pg/pg.service';
import {
  ACTIVE_QUEUE_STATUSES,
  autoUpdateProbeStates,
  botStatuses,
  jobs,
  proberExportJobs,
  sdgbJobs,
} from '../../../common/pg/schema';
import { RedisService } from '../../../common/redis/redis.service';
import {
  parseObservabilityEnvironment,
  type ObservabilityEnvironment,
} from './observability-env';
import { VictoriaLogsService } from './victorialogs.service';

type WorkerKind = 'dxnet' | 'sdgb' | 'prober_export';
type RealtimeWorkerWindow = '15m' | '1h' | '6h' | '24h';
type AutoUpdateWindow = '6h' | '24h' | '7d';
type AutoUpdateProject = 'fcfs' | 'settled' | 'daily';

type TerminalJob = {
  jobType: string;
  status: string;
  error: string | null;
  createdAt: Date;
  updatedAt: Date;
  durationMs: number;
};

type QueueRow = {
  jobType: string;
  queued: number;
  processing: number;
  delayed: number;
  failed: number;
  completed: number;
  oldestQueuedAgeSeconds: number | null;
};

type ActiveWorkerJob = {
  id: string;
  jobType: string;
  status: string;
  stage: string | null;
  workerId: string | null;
  botFriendCode: string | null;
  friendCode: string | null;
  durationMs: number;
  createdAt: string;
  updatedAt: string;
};

type WorkerGroup = {
  workerKind: WorkerKind;
  title: string;
  workers: Array<Record<string, unknown>>;
  queueByJobType: QueueRow[];
  activeJobs: ActiveWorkerJob[];
  successRateTrend: Array<{
    bucket: string;
    jobType: string;
    completed: number;
    failed: number;
    total: number;
    successRate: number;
  }>;
  durationTrend: Array<{
    bucket: string;
    jobType: string;
    avgMs: number | null;
    p50Ms: number | null;
    p95Ms: number | null;
  }>;
  recentErrors: Array<{
    jobType: string;
    errorClass: string;
    message: string;
    count: number;
  }>;
};

type WorkerHistory = Pick<
  WorkerGroup,
  'successRateTrend' | 'durationTrend' | 'recentErrors'
>;

const AUTO_UPDATE_PROJECTS: Array<{
  key: AutoUpdateProject;
  label: string;
}> = [
  { key: 'fcfs', label: 'FC/FS' },
  { key: 'settled', label: 'Settled' },
  { key: 'daily', label: 'Daily' },
];

@Injectable()
export class ObservabilityQueryService {
  constructor(
    private readonly vlg: VictoriaLogsService,
    private readonly pg: PgService,
    private readonly redis: RedisService,
  ) {}

  async getStatus() {
    const [ping, status] = await Promise.all([
      this.vlg.ping(),
      Promise.resolve(this.vlg.getStatus()),
    ]);
    return { victorialogs: { ...status, ping } };
  }

  async getRealtimeOverview(
    environmentInput: unknown,
    recentMinutesInput?: unknown,
  ) {
    const environment = parseObservabilityEnvironment(environmentInput);
    const recentMinutes = clampRecentMinutes(recentMinutesInput);
    const now = new Date();

    const [
      systemStatus,
      botCountsRows,
      dxnetQueue,
      sdgbQueue,
      oldestDxnetRows,
      oldestSdgbRows,
    ] = await Promise.all([
      this.getStatus(),
      this.pg.query<{
        total: number;
        available: number;
        cabinet_available: number;
      }>(
        `SELECT
           COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE available = true)::int AS available,
           COUNT(*) FILTER (WHERE available = true AND cabinet_user_id IS NOT NULL)::int AS cabinet_available
         FROM bot_statuses`,
      ),
      this.countDxnetQueue(),
      this.countSdgbQueue(),
      this.pg.db
        .select({ createdAt: jobs.createdAt })
        .from(jobs)
        .where(eq(jobs.status, 'queued'))
        .orderBy(asc(jobs.createdAt))
        .limit(1),
      this.pg.db
        .select({ createdAt: sdgbJobs.createdAt })
        .from(sdgbJobs)
        .where(eq(sdgbJobs.status, 'queued'))
        .orderBy(asc(sdgbJobs.createdAt))
        .limit(1),
    ]);

    const botCounts = botCountsRows[0];
    const oldestDxnetQueued = oldestDxnetRows[0];
    const oldestSdgbQueued = oldestSdgbRows[0];

    return {
      environment,
      recentMinutes,
      generatedAt: now.toISOString(),
      system: systemStatus,
      bots: {
        total: Number(botCounts?.total ?? 0),
        available: Number(botCounts?.available ?? 0),
        cabinetAvailable: Number(botCounts?.cabinet_available ?? 0),
      },
      queues: {
        dxnet: {
          ...dxnetQueue,
          oldestQueuedAgeSeconds: ageSeconds(oldestDxnetQueued?.createdAt, now),
        },
        sdgb: {
          ...sdgbQueue,
          oldestQueuedAgeSeconds: ageSeconds(oldestSdgbQueued?.createdAt, now),
        },
      },
      recentErrors: {
        http: [],
        externalApi: [],
      },
      usageToday: [],
    };
  }

  async getRealtimeWorkerGroups(
    environmentInput: unknown,
    windowInput: unknown,
  ): Promise<{
    environment: ObservabilityEnvironment;
    generatedAt: string;
    window: RealtimeWorkerWindow;
    groups: WorkerGroup[];
  }> {
    const environment = parseObservabilityEnvironment(environmentInput);
    const window = parseRealtimeWorkerWindow(windowInput);
    const now = new Date();
    const since = new Date(now.getTime() - realtimeWindowMs(window));
    const bucketMs = getTrendBucketMs(window);

    const [dxnet, sdgb, proberExport] = await Promise.all([
      this.buildDxnetWorkerGroup(now),
      this.buildSdgbWorkerGroup(now),
      this.buildProberExportWorkerGroup(now, since, bucketMs),
    ]);

    return {
      environment,
      generatedAt: now.toISOString(),
      window,
      groups: [
        dxnet,
        sdgb,
        attachWorkerHistory(proberExport, pickWorkerHistory(proberExport)),
      ],
    };
  }

  async getAutoUpdateOverview(environmentInput: unknown, windowInput: unknown) {
    const environment = parseObservabilityEnvironment(environmentInput);
    const window = parseAutoUpdateWindow(windowInput);
    const [row] = await this.pg.db
      .select({ count: count() })
      .from(autoUpdateProbeStates)
      .where(eq(autoUpdateProbeStates.enabled, true));
    const enabledUsers = Number(row?.count ?? 0);

    return {
      environment,
      generatedAt: new Date().toISOString(),
      window,
      enabledUsers,
      projects: AUTO_UPDATE_PROJECTS.map(({ key, label }) => ({
        project: key,
        label,
        ...emptyAutoUpdateMetrics(),
      })),
      trend: [],
    };
  }

  getApiHistory() {
    return [];
  }

  getRumHistory() {
    return [];
  }

  getAnalyticsHistory() {
    return [];
  }

  getWorkersHistory() {
    return [];
  }

  async getStructuredLogs(input: {
    environment?: unknown;
    service?: string;
    workerKind?: string;
    workerId?: string;
    level?: string;
    jobId?: string;
    q?: string;
    sinceMinutes?: unknown;
    limit?: unknown;
  }) {
    parseObservabilityEnvironment(input.environment);
    const limit = Math.min(2000, Math.max(1, Number(input.limit) || 500));
    const sinceMinutes = clampSinceMinutes(input.sinceMinutes);
    const filters = [
      `_time:${sinceMinutes}m`,
      'stream:="structured_logs"',
      ...buildExactFilters({
        service: input.service,
        workerKind: input.workerKind,
        workerId: input.workerId,
        level: input.level,
        jobId: input.jobId,
      }),
    ];
    if (input.q?.trim()) {
      filters.push(`_msg:${quoteLogsQl(input.q.trim())}`);
    }
    const query = `${filters.join(' ')} | sort by (_time) desc`;
    const rows = await this.vlg.queryLogs(query, limit);
    return rows.map((row) => mapStructuredLogRow(row));
  }

  async getStructuredLogWorkers(input: {
    environment?: unknown;
    sinceMinutes?: unknown;
  }) {
    parseObservabilityEnvironment(input.environment);
    const sinceMinutes = clampSinceMinutes(input.sinceMinutes);
    const query = [
      `_time:${sinceMinutes}m`,
      'stream:="structured_logs"',
      'workerId:*',
      '| stats by (workerId, workerKind) max(_time) as lastSeenAt',
      '| sort by (lastSeenAt) desc',
    ].join(' ');
    const rows = await this.vlg.queryLogs(query, 1000);
    return rows
      .map((row) => ({
        workerId: getStringField(row, 'workerId'),
        workerKind: getStringField(row, 'workerKind'),
        lastSeenAt: getStringField(row, 'lastSeenAt'),
      }))
      .filter((row) => row.workerId.length > 0);
  }

  async getJobDebug(jobId: string, environmentInput: unknown) {
    const environment = parseObservabilityEnvironment(environmentInput);
    const escapedJobId = quoteLogsQl(jobId);
    const [jobRows, sdgbJobRows, rawTimeline, rawExternal, rawLogs] =
      await Promise.all([
        this.pg.db.select().from(jobs).where(eq(jobs.id, jobId)).limit(1),
        this.pg.db
          .select()
          .from(sdgbJobs)
          .where(eq(sdgbJobs.id, jobId))
          .limit(1),
        this.vlg.queryLogs(
          `stream:="job_timeline" jobId:=${escapedJobId} | sort by (_time) asc`,
          1000,
        ),
        this.vlg.queryLogs(
          `stream:="external_api_calls" jobId:=${escapedJobId} | sort by (_time) asc`,
          2000,
        ),
        this.vlg.queryLogs(
          `stream:="structured_logs" jobId:=${escapedJobId} | sort by (_time) asc`,
          2000,
        ),
      ]);

    const job = jobRows[0] ?? null;
    const sdgbJob = sdgbJobRows[0] ?? null;
    const timeline = rawTimeline.map((row) => mapTimelineRow(row));
    const externalApiCalls = rawExternal.map((row) => mapExternalCallRow(row));
    const logs = rawLogs.map((row) => mapStructuredLogRow(row));

    return {
      environment,
      job,
      sdgbJob,
      timeline,
      externalApiCalls,
      logs,
      artifacts: externalApiCalls
        .map((row) => row.artifactKey)
        .filter((key): key is string => typeof key === 'string' && key !== ''),
    };
  }

  private async countDxnetQueue() {
    const rows = await this.pg.query<{ status: string; count: number }>(
      `SELECT status, COUNT(*)::int AS count
       FROM jobs
       WHERE status IN ('queued', 'processing', 'failed', 'completed')
       GROUP BY status`,
    );
    const counts: Record<string, number> = {
      queued: 0,
      processing: 0,
      failed: 0,
      completed: 0,
    };
    for (const row of rows) {
      if (row.status in counts) {
        counts[row.status] = Number(row.count);
      }
    }
    return counts;
  }

  private async countSdgbQueue() {
    const rows = await this.pg.query<{ status: string; count: number }>(
      `SELECT status, COUNT(*)::int AS count
       FROM sdgb_jobs
       WHERE status IN ('queued', 'processing', 'failed', 'completed')
       GROUP BY status`,
    );
    const counts: Record<string, number> = {
      queued: 0,
      processing: 0,
      failed: 0,
      completed: 0,
    };
    for (const row of rows) {
      if (row.status in counts) {
        counts[row.status] = Number(row.count);
      }
    }
    return counts;
  }

  private async buildDxnetWorkerGroup(now: Date): Promise<WorkerGroup> {
    const [bots, queueByJobType, activeJobs] = await Promise.all([
      this.pg.db
        .select()
        .from(botStatuses)
        .orderBy(desc(botStatuses.available), desc(botStatuses.lastReportedAt)),
      this.getQueueByJobType({
        table: 'jobs',
        typeColumn: 'job_type',
        now,
      }),
      this.pg.db
        .select()
        .from(jobs)
        .where(inArray(jobs.status, [...ACTIVE_QUEUE_STATUSES]))
        .orderBy(descNullsLast(jobs.createdAt))
        .limit(100),
    ]);

    return {
      workerKind: 'dxnet',
      title: 'DXNet Worker',
      workers: bots.map((bot) => ({
        workerId: bot.friendCode,
        botFriendCode: bot.friendCode,
        remark: bot.remark ?? null,
        available: bot.available,
        lastSeenAt: bot.lastReportedAt?.toISOString?.() ?? null,
        friendCount: bot.friendCount ?? null,
        cabinetUserId: bot.cabinetUserId ?? null,
      })),
      queueByJobType,
      activeJobs: activeJobs.map((job) => ({
        id: job.id,
        jobType: job.jobType,
        status: job.status,
        stage: job.stage,
        workerId: job.botUserFriendCode,
        botFriendCode: job.botUserFriendCode,
        friendCode: job.friendCode,
        durationMs: now.getTime() - job.createdAt.getTime(),
        createdAt: job.createdAt.toISOString(),
        updatedAt: job.updatedAt.toISOString(),
      })),
      ...emptyWorkerHistory(),
    };
  }

  private async buildSdgbWorkerGroup(now: Date): Promise<WorkerGroup> {
    const [workers, queueByJobType, activeJobs] = await Promise.all([
      this.getSdgbWorkerStatuses(),
      this.getQueueByJobType({
        table: 'sdgb_jobs',
        typeColumn: 'job_type',
        now,
      }),
      this.pg.db
        .select()
        .from(sdgbJobs)
        .where(inArray(sdgbJobs.status, [...ACTIVE_QUEUE_STATUSES]))
        .orderBy(descNullsLast(sdgbJobs.createdAt))
        .limit(100),
    ]);

    return {
      workerKind: 'sdgb',
      title: 'SDGB Worker',
      workers,
      queueByJobType,
      activeJobs: activeJobs.map((job) => ({
        id: job.id,
        jobType: job.jobType,
        status: job.status,
        stage: null,
        workerId: null,
        botFriendCode: null,
        friendCode: null,
        durationMs: now.getTime() - (job.claimedAt ?? job.createdAt).getTime(),
        createdAt: job.createdAt.toISOString(),
        updatedAt: job.updatedAt.toISOString(),
      })),
      ...emptyWorkerHistory(),
    };
  }

  private async buildProberExportWorkerGroup(
    now: Date,
    since: Date,
    bucketMs: number,
  ): Promise<WorkerGroup> {
    const [queueByJobType, activeJobs, terminalJobs] = await Promise.all([
      this.getQueueByJobType({
        table: 'prober_export_jobs',
        typeColumn: 'trigger',
        now,
      }),
      this.pg.db
        .select()
        .from(proberExportJobs)
        .where(inArray(proberExportJobs.status, [...ACTIVE_QUEUE_STATUSES]))
        .orderBy(descNullsLast(proberExportJobs.createdAt))
        .limit(100),
      this.pg.db
        .select({
          trigger: proberExportJobs.trigger,
          status: proberExportJobs.status,
          error: proberExportJobs.error,
          createdAt: proberExportJobs.createdAt,
          updatedAt: proberExportJobs.updatedAt,
          completedAt: proberExportJobs.completedAt,
        })
        .from(proberExportJobs)
        .where(
          and(
            inArray(proberExportJobs.status, [
              'completed',
              'failed',
              'partial_failed',
              'skipped',
            ]),
            gte(proberExportJobs.updatedAt, since),
          ),
        ),
    ]);

    const normalizedTerminalJobs: TerminalJob[] = terminalJobs.map((job) => ({
      jobType: job.trigger,
      status: job.status,
      error: job.error ?? null,
      createdAt: job.createdAt,
      updatedAt: job.completedAt ?? job.updatedAt,
      durationMs: Math.max(
        0,
        (job.completedAt ?? job.updatedAt).getTime() - job.createdAt.getTime(),
      ),
    }));

    return {
      workerKind: 'prober_export',
      title: '查分器导出 Worker',
      workers: [
        {
          workerId: 'prober-export-worker',
          alive: true,
          lastSeenAt: now.toISOString(),
          concurrency: Number(process.env.PROBER_EXPORT_CONCURRENCY ?? 1),
        },
      ],
      queueByJobType,
      activeJobs: activeJobs.map((job) => ({
        id: job.id,
        jobType: job.trigger,
        status: job.status,
        stage: job.targets.join(','),
        workerId: 'prober-export-worker',
        botFriendCode: null,
        friendCode: job.friendCode,
        durationMs: now.getTime() - (job.claimedAt ?? job.createdAt).getTime(),
        createdAt: job.createdAt.toISOString(),
        updatedAt: job.updatedAt.toISOString(),
      })),
      successRateTrend: buildSuccessRateTrend(
        normalizedTerminalJobs,
        since,
        bucketMs,
        (status) => status === 'completed' || status === 'skipped',
        (status) => status === 'failed' || status === 'partial_failed',
      ),
      durationTrend: buildDurationTrend(
        normalizedTerminalJobs,
        since,
        bucketMs,
      ),
      recentErrors: buildRecentErrors(normalizedTerminalJobs),
    };
  }

  private async getQueueByJobType(input: {
    table: 'jobs' | 'sdgb_jobs' | 'prober_export_jobs';
    typeColumn: 'job_type' | 'trigger';
    now: Date;
  }): Promise<QueueRow[]> {
    const queryRows = await this.pg.query<{
      job_type: string | null;
      queued: number;
      processing: number;
      oldest_queued_at: Date | null;
    }>(
      `SELECT ${input.typeColumn} AS job_type,
              COUNT(*) FILTER (WHERE status = 'queued')::int AS queued,
              COUNT(*) FILTER (WHERE status = 'processing')::int AS processing,
              MIN(created_at) FILTER (WHERE status = 'queued') AS oldest_queued_at
       FROM ${input.table}
       WHERE status IN ('queued', 'processing')
       GROUP BY ${input.typeColumn}
       ORDER BY ${input.typeColumn} ASC`,
    );

    return queryRows
      .map((row) => ({
        jobType: row.job_type || 'unknown',
        queued: Number(row.queued ?? 0),
        processing: Number(row.processing ?? 0),
        delayed: 0,
        failed: 0,
        completed: 0,
        oldestQueuedAgeSeconds: ageSeconds(row.oldest_queued_at, input.now),
      }))
      .sort((a, b) => a.jobType.localeCompare(b.jobType));
  }

  private async getSdgbWorkerStatuses(): Promise<
    Array<Record<string, unknown>>
  > {
    const prefix = this.redis.key('sdgb:workers:');
    const keys = await this.redis.keys(prefix + '*');
    const rows: Array<Record<string, unknown>> = [];
    for (const key of keys) {
      if (key.slice(prefix.length).includes(':')) {
        continue;
      }
      const status = await this.redis.getJson<{
        workerId?: string;
        workerClass?: string;
        capabilities?: string[];
        laneMemberships?: unknown[];
        upstreamHealth?: string;
        breakerState?: string;
        lastSeenAt?: string;
        jobsClaimed?: number;
      }>(key);
      if (status?.workerId) {
        rows.push({
          workerId: status.workerId,
          workerClass: status.workerClass ?? null,
          capabilities: status.capabilities ?? [],
          laneMemberships: status.laneMemberships ?? [],
          upstreamHealth: status.upstreamHealth ?? null,
          breakerState: status.breakerState ?? null,
          lastSeenAt: status.lastSeenAt ?? null,
          jobsClaimed: status.jobsClaimed ?? 0,
        });
      }
    }
    return rows.sort((a, b) =>
      getStringField(b, 'lastSeenAt').localeCompare(
        getStringField(a, 'lastSeenAt'),
      ),
    );
  }
}

function buildExactFilters(
  fields: Record<string, string | undefined>,
): string[] {
  const result: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    const trimmed = value?.trim();
    if (trimmed) {
      result.push(`${key}:=${quoteLogsQl(trimmed)}`);
    }
  }
  return result;
}

function quoteLogsQl(value: string): string {
  const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${escaped}"`;
}

function mapStructuredLogRow(row: Record<string, unknown>) {
  const workerId = getStringField(row, 'workerId');
  return {
    ts: getStringField(row, '_time'),
    service: getStringField(row, 'service'),
    instance: getStringField(row, 'instance') || workerId,
    level: getStringField(row, 'level') || 'info',
    message: getStringField(row, '_msg'),
    traceId: getStringField(row, 'traceId'),
    requestId: getStringField(row, 'requestId'),
    jobId: getStringField(row, 'jobId'),
    workerKind: getStringField(row, 'workerKind'),
    workerId,
    botFriendCode: getStringField(row, 'botFriendCode'),
    eventName: getStringField(row, 'event'),
    errorClass: getStringField(row, 'errorName'),
    attrs: {},
  };
}

function mapTimelineRow(row: Record<string, unknown>) {
  return {
    ts: getStringField(row, '_time'),
    jobId: getStringField(row, 'jobId'),
    jobKind: getStringField(row, 'workerKind'),
    jobType: getStringField(row, 'event'),
    fromStatus: getStringField(row, 'fromStatus'),
    toStatus: getStringField(row, 'toStatus'),
    fromStage: getStringField(row, 'fromStage'),
    toStage: getStringField(row, 'toStage'),
    workerId: getStringField(row, 'workerId'),
    botFriendCode: getStringField(row, 'botFriendCode'),
    durationMs: numericValue(row.durationMs),
    errorClass: getStringField(row, 'errorName'),
    message: getStringField(row, '_msg'),
  };
}

function mapExternalCallRow(row: Record<string, unknown>) {
  return {
    ts: getStringField(row, '_time'),
    traceId: getStringField(row, 'traceId'),
    jobId: getStringField(row, 'jobId'),
    workerKind:
      getStringField(row, 'workerKind') || getStringField(row, 'service'),
    workerId: getStringField(row, 'workerId'),
    botFriendCode: getStringField(row, 'botFriendCode'),
    urlGroup: getStringField(row, 'event'),
    statusCode: numericValue(row.errorCode),
    durationMs: numericValue(row.durationMs),
    errorClass: getStringField(row, 'errorName'),
    artifactKey: getStringField(row, 'artifactKey'),
    message: getStringField(row, '_msg'),
  };
}

function emptyWorkerHistory(): WorkerHistory {
  return {
    successRateTrend: [],
    durationTrend: [],
    recentErrors: [],
  };
}

function pickWorkerHistory(group: WorkerGroup): WorkerHistory {
  return {
    successRateTrend: group.successRateTrend,
    durationTrend: group.durationTrend,
    recentErrors: group.recentErrors,
  };
}

function attachWorkerHistory(
  group: WorkerGroup,
  history: WorkerHistory,
): WorkerGroup {
  const queueRows = new Map(
    group.queueByJobType.map((row) => [row.jobType, { ...row }]),
  );
  for (const trend of history.successRateTrend) {
    const row = queueRows.get(trend.jobType) ?? {
      jobType: trend.jobType,
      queued: 0,
      processing: 0,
      delayed: 0,
      failed: 0,
      completed: 0,
      oldestQueuedAgeSeconds: null,
    };
    row.completed += trend.completed;
    row.failed += trend.failed;
    queueRows.set(trend.jobType, row);
  }
  return {
    ...group,
    queueByJobType: [...queueRows.values()].sort((a, b) =>
      a.jobType.localeCompare(b.jobType),
    ),
    ...history,
  };
}

function numericValue(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function getStringField(row: Record<string, unknown>, key: string): string {
  const value = row[key];
  return typeof value === 'string' ? value : '';
}

function parseRealtimeWorkerWindow(input: unknown): RealtimeWorkerWindow {
  if (input === '15m' || input === '6h' || input === '24h') {
    return input;
  }
  return '1h';
}

function realtimeWindowMs(window: RealtimeWorkerWindow): number {
  if (window === '24h') {
    return 24 * 60 * 60 * 1000;
  }
  if (window === '6h') {
    return 6 * 60 * 60 * 1000;
  }
  if (window === '15m') {
    return 15 * 60 * 1000;
  }
  return 60 * 60 * 1000;
}

function getTrendBucketMs(window: RealtimeWorkerWindow): number {
  if (window === '24h') {
    return 60 * 60 * 1000;
  }
  if (window === '6h') {
    return 15 * 60 * 1000;
  }
  if (window === '15m') {
    return 60 * 1000;
  }
  return 5 * 60 * 1000;
}

function buildSuccessRateTrend(
  jobs: TerminalJob[],
  since: Date,
  bucketMs: number,
  isSuccess: (status: string) => boolean,
  isFailure: (status: string) => boolean,
) {
  const buckets = new Map<
    string,
    {
      bucket: string;
      jobType: string;
      completed: number;
      failed: number;
      total: number;
      successRate: number;
    }
  >();

  for (const job of jobs) {
    if (!isSuccess(job.status) && !isFailure(job.status)) {
      continue;
    }
    const bucket = bucketIso(job.updatedAt, since, bucketMs);
    const key = `${bucket}:${job.jobType}`;
    const row = buckets.get(key) ?? {
      bucket,
      jobType: job.jobType,
      completed: 0,
      failed: 0,
      total: 0,
      successRate: 0,
    };
    if (isSuccess(job.status)) {
      row.completed++;
    }
    if (isFailure(job.status)) {
      row.failed++;
    }
    row.total++;
    row.successRate =
      row.total > 0 ? Math.round((row.completed / row.total) * 10000) / 100 : 0;
    buckets.set(key, row);
  }

  return [...buckets.values()].sort(
    (a, b) =>
      a.bucket.localeCompare(b.bucket) || a.jobType.localeCompare(b.jobType),
  );
}

function buildDurationTrend(
  jobs: TerminalJob[],
  since: Date,
  bucketMs: number,
) {
  const buckets = new Map<
    string,
    { bucket: string; jobType: string; values: number[] }
  >();
  for (const job of jobs) {
    const bucket = bucketIso(job.updatedAt, since, bucketMs);
    const key = `${bucket}:${job.jobType}`;
    const row = buckets.get(key) ?? {
      bucket,
      jobType: job.jobType,
      values: [],
    };
    row.values.push(job.durationMs);
    buckets.set(key, row);
  }

  return [...buckets.values()]
    .map((row) => ({
      bucket: row.bucket,
      jobType: row.jobType,
      avgMs:
        row.values.length > 0
          ? Math.round(
              row.values.reduce((sum, value) => sum + value, 0) /
                row.values.length,
            )
          : null,
      p50Ms: percentile(row.values, 0.5),
      p95Ms: percentile(row.values, 0.95),
    }))
    .sort(
      (a, b) =>
        a.bucket.localeCompare(b.bucket) || a.jobType.localeCompare(b.jobType),
    );
}

function buildRecentErrors(jobs: TerminalJob[]) {
  const errors = new Map<
    string,
    { jobType: string; errorClass: string; message: string; count: number }
  >();
  for (const job of jobs) {
    if (job.status !== 'failed' && job.status !== 'partial_failed') {
      continue;
    }
    const message = job.error || 'unknown';
    const errorClass = classifyError(message);
    const key = `${job.jobType}:${errorClass}:${message}`;
    const row = errors.get(key) ?? {
      jobType: job.jobType,
      errorClass,
      message,
      count: 0,
    };
    row.count++;
    errors.set(key, row);
  }
  return [...errors.values()].sort((a, b) => b.count - a.count).slice(0, 20);
}

function bucketIso(date: Date, since: Date, bucketMs: number): string {
  const bucket =
    Math.floor((date.getTime() - since.getTime()) / bucketMs) * bucketMs +
    since.getTime();
  return new Date(bucket).toISOString();
}

function percentile(values: number[], p: number): number | null {
  if (!values.length) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(sorted.length * p) - 1),
  );
  return Math.round(sorted[index]);
}

function classifyError(message: string): string {
  const normalized = message.toLowerCase();
  if (normalized.includes('567') || normalized.includes('限流')) {
    return 'rate_limit_567';
  }
  if (normalized.includes('timeout') || normalized.includes('超时')) {
    return 'timeout';
  }
  if (normalized.includes('cookie') || normalized.includes('login')) {
    return 'auth';
  }
  if (normalized.includes('http')) {
    return 'http_error';
  }
  return 'job_failed';
}

function ageSeconds(date: Date | undefined | null, now: Date): number | null {
  if (!date) {
    return null;
  }
  return Math.max(0, Math.floor((now.getTime() - date.getTime()) / 1000));
}

function clampSinceMinutes(input: unknown): number {
  const parsed = Number(input);
  return Number.isFinite(parsed)
    ? Math.min(7 * 24 * 60, Math.max(1, Math.floor(parsed)))
    : 60;
}

function clampRecentMinutes(input: unknown): number {
  const parsed = Number(input);
  return Number.isFinite(parsed)
    ? Math.min(24 * 60, Math.max(1, Math.floor(parsed)))
    : 15;
}

function parseAutoUpdateWindow(input: unknown): AutoUpdateWindow {
  if (input === '24h' || input === '7d') {
    return input;
  }
  return '6h';
}

function emptyAutoUpdateMetrics() {
  return {
    pending: 0,
    p50Ms: 0,
    p95Ms: 0,
    completePerMinute: 0,
    drainEtaMinutes: 0,
    recentFailures: 0,
  };
}
