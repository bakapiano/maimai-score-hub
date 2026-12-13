import { Injectable } from '@nestjs/common';

import { PgService } from '../../../common/pg/pg.service';
import {
  JOB_STATS_CACHE_TTL_MS,
  JOB_STATS_RANGES,
  type JobErrorStats,
  type JobErrorStatsItem,
  type JobStats,
  type JobStatsAggregateRow,
  type JobStatsRangeKey,
  type JobStatsTimeRange,
  type JobTrend,
  type JobTrendPoint,
} from './admin.types';

interface TrendQueryRow {
  year: number;
  month: number;
  day: number;
  bucket: number;
  total_count: number;
  completed_count: number;
  failed_count: number;
  avg_duration: number | null;
}

@Injectable()
export class AdminJobMetricsService {
  private jobStatsCache: { value: JobStats; expiresAt: number } | null = null;
  private jobStatsInFlight: Promise<JobStats> | null = null;

  constructor(private readonly pg: PgService) {}

  async getJobStats(): Promise<JobStats> {
    const now = Date.now();
    if (this.jobStatsCache && this.jobStatsCache.expiresAt > now) {
      return this.jobStatsCache.value;
    }
    if (this.jobStatsInFlight) {
      return this.jobStatsInFlight;
    }

    this.jobStatsInFlight = this.computeJobStats(now)
      .then((value) => {
        this.jobStatsCache = {
          value,
          expiresAt: Date.now() + JOB_STATS_CACHE_TTL_MS,
        };
        return value;
      })
      .finally(() => {
        this.jobStatsInFlight = null;
      });

    return this.jobStatsInFlight;
  }

  private async computeJobStats(now: number): Promise<JobStats> {
    const [nonScoreRow, scoreRow] = await Promise.all([
      this.aggregateJobStats('non-score', false, now),
      this.aggregateJobStats('score', true, now),
    ]);

    return {
      nonScoreUpdate: JOB_STATS_RANGES.map((range) =>
        this.toJobStatsTimeRange(nonScoreRow, range.key, range.label),
      ),
      scoreUpdate: JOB_STATS_RANGES.map((range) => ({
        ...this.toJobStatsTimeRange(scoreRow, range.key, range.label),
        avgDuration: this.roundNullable(scoreRow[`${range.key}AvgDuration`]),
        minDuration:
          this.numberValue(scoreRow[`${range.key}DurationCount`]) > 0
            ? this.roundNullable(scoreRow[`${range.key}MinDuration`])
            : null,
        maxDuration:
          this.numberValue(scoreRow[`${range.key}DurationCount`]) > 0
            ? this.roundNullable(scoreRow[`${range.key}MaxDuration`])
            : null,
      })),
    };
  }

  private async aggregateJobStats(
    kind: 'score' | 'non-score',
    includeDuration: boolean,
    now: number,
  ): Promise<JobStatsAggregateRow> {
    const oneHourAgo = new Date(now - JOB_STATS_RANGES[0].ms);
    const oneDayAgo = new Date(now - JOB_STATS_RANGES[1].ms);
    const sevenDaysAgo = new Date(now - JOB_STATS_RANGES[2].ms);

    const jobTypePredicate =
      kind === 'score'
        ? `job_type = 'update_score'`
        : `job_type <> 'update_score'`;

    const rangeDefs = [
      { key: 'oneHour', param: '$1' },
      { key: 'oneDay', param: '$2' },
      { key: 'sevenDays', param: '$3' },
    ] as const;

    const selectParts: string[] = [];
    for (const r of rangeDefs) {
      selectParts.push(
        `COUNT(*) FILTER (WHERE created_at >= ${r.param})::int AS "${r.key}Total"`,
        `COUNT(*) FILTER (WHERE created_at >= ${r.param} AND status = 'completed')::int AS "${r.key}Completed"`,
        `COUNT(*) FILTER (WHERE created_at >= ${r.param} AND status = 'failed')::int AS "${r.key}Failed"`,
      );
      if (includeDuration) {
        const durCond = `created_at >= ${r.param} AND status = 'completed' AND update_score_duration IS NOT NULL AND update_score_duration > 0`;
        selectParts.push(
          `COUNT(*) FILTER (WHERE ${durCond})::int AS "${r.key}DurationCount"`,
          `AVG(update_score_duration) FILTER (WHERE ${durCond})::double precision AS "${r.key}AvgDuration"`,
          `MIN(update_score_duration) FILTER (WHERE ${durCond})::double precision AS "${r.key}MinDuration"`,
          `MAX(update_score_duration) FILTER (WHERE ${durCond})::double precision AS "${r.key}MaxDuration"`,
        );
      }
    }

    const [row] = await this.pg.query<JobStatsAggregateRow>(
      `SELECT ${selectParts.join(', ')}
       FROM jobs
       WHERE ${jobTypePredicate}
         AND status IN ('completed', 'failed')
         AND created_at >= $3`,
      [oneHourAgo, oneDayAgo, sevenDaysAgo],
    );
    return row ?? {};
  }

  private toJobStatsTimeRange(
    row: JobStatsAggregateRow,
    key: JobStatsRangeKey,
    label: string,
  ): JobStatsTimeRange {
    const totalCount = this.numberValue(row[`${key}Total`]);
    const completedCount = this.numberValue(row[`${key}Completed`]);
    return {
      label,
      totalCount,
      completedCount,
      failedCount: this.numberValue(row[`${key}Failed`]),
      successRate:
        totalCount > 0
          ? Math.round((completedCount / totalCount) * 10000) / 100
          : 0,
    };
  }

  private numberValue(value: number | null | undefined): number {
    const n = typeof value === 'string' ? Number(value) : value;
    return typeof n === 'number' && Number.isFinite(n) ? n : 0;
  }

  private roundNullable(value: number | null | undefined): number | null {
    const n = typeof value === 'string' ? Number(value) : value;
    return typeof n === 'number' && Number.isFinite(n) ? Math.round(n) : null;
  }

  async getJobTrend(hours = 24): Promise<JobTrend> {
    const now = new Date();
    const startTime = new Date(now.getTime() - hours * 60 * 60 * 1000);
    const granularityHours = this.getTrendGranularityHours(hours);
    const timePoints = this.buildTrendTimePoints(
      startTime,
      now,
      granularityHours,
    );

    const [nonScoreUpdate, scoreUpdate] = await Promise.all([
      this.buildTrendForType(
        'non-score',
        startTime,
        timePoints,
        granularityHours,
      ),
      this.buildTrendForType('score', startTime, timePoints, granularityHours),
    ]);

    return {
      nonScoreUpdate,
      scoreUpdate,
    };
  }

  private getTrendGranularityHours(hours: number): number {
    if (hours <= 48) {
      return 1;
    }
    if (hours <= 168) {
      return 6;
    }
    return 24;
  }

  private buildTrendTimePoints(
    startTime: Date,
    now: Date,
    granularityHours: number,
  ): Date[] {
    const granularityMs = granularityHours * 60 * 60 * 1000;

    const timePoints: Date[] = [];
    const firstPoint = new Date(
      Math.floor(startTime.getTime() / granularityMs) * granularityMs,
    );
    for (let t = firstPoint.getTime(); t <= now.getTime(); t += granularityMs) {
      timePoints.push(new Date(t));
    }
    return timePoints;
  }

  private async buildTrendForType(
    kind: 'score' | 'non-score',
    startTime: Date,
    timePoints: Date[],
    granularityHours: number,
  ): Promise<JobTrendPoint[]> {
    const jobTypePredicate =
      kind === 'score'
        ? `job_type = 'update_score'`
        : `job_type <> 'update_score'`;

    const bucketExpr =
      granularityHours < 24
        ? `(FLOOR(EXTRACT(HOUR FROM created_at AT TIME ZONE 'UTC') / $2) * $2)::int`
        : `0::int`;

    const params: unknown[] =
      granularityHours < 24 ? [startTime, granularityHours] : [startTime];

    const results = await this.pg.query<TrendQueryRow>(
      `SELECT
         EXTRACT(YEAR FROM created_at AT TIME ZONE 'UTC')::int AS year,
         EXTRACT(MONTH FROM created_at AT TIME ZONE 'UTC')::int AS month,
         EXTRACT(DAY FROM created_at AT TIME ZONE 'UTC')::int AS day,
         ${bucketExpr} AS bucket,
         COUNT(*)::int AS total_count,
         COUNT(*) FILTER (WHERE status = 'completed')::int AS completed_count,
         COUNT(*) FILTER (WHERE status = 'failed')::int AS failed_count,
         AVG(update_score_duration) FILTER (
           WHERE status = 'completed'
             AND update_score_duration IS NOT NULL
             AND update_score_duration > 0
         )::double precision AS avg_duration
       FROM jobs
       WHERE ${jobTypePredicate}
         AND created_at >= $1
       GROUP BY 1, 2, 3, 4
       ORDER BY 1, 2, 3, 4`,
      params,
    );

    return this.toTrendPoints(results, timePoints, granularityHours);
  }

  private toTrendPoints(
    results: TrendQueryRow[],
    timePoints: Date[],
    granularityHours: number,
  ): JobTrendPoint[] {
    const resultMap = new Map<string, TrendQueryRow>();
    for (const r of results) {
      const key = `${r.year}-${r.month}-${r.day}-${r.bucket}`;
      resultMap.set(key, r);
    }
    return timePoints.map((tp) =>
      this.toTrendPoint(tp, resultMap, granularityHours),
    );
  }

  private toTrendPoint(
    tp: Date,
    resultMap: Map<string, TrendQueryRow>,
    granularityHours: number,
  ): JobTrendPoint {
    const bucket =
      granularityHours < 24
        ? Math.floor(tp.getUTCHours() / granularityHours) * granularityHours
        : 0;
    const key = `${tp.getUTCFullYear()}-${tp.getUTCMonth() + 1}-${tp.getUTCDate()}-${bucket}`;
    const data = resultMap.get(key);

    return {
      hour: tp.toISOString(),
      totalCount: Number(data?.total_count ?? 0),
      completedCount: Number(data?.completed_count ?? 0),
      failedCount: Number(data?.failed_count ?? 0),
      avgDuration:
        data?.avg_duration !== null &&
        data?.avg_duration !== undefined &&
        Number.isFinite(Number(data.avg_duration))
          ? Math.round(Number(data.avg_duration))
          : null,
    };
  }

  async getJobErrorStats(): Promise<JobErrorStats[]> {
    const now = new Date();
    const timeRanges = [
      { label: '1小时', ms: 60 * 60 * 1000 },
      { label: '24小时', ms: 24 * 60 * 60 * 1000 },
      { label: '7天', ms: 7 * 24 * 60 * 60 * 1000 },
      { label: '30天', ms: 30 * 24 * 60 * 60 * 1000 },
      { label: '全部', ms: Infinity },
    ];

    const buildErrorStatsForRange = async (
      startTime: Date | null,
    ): Promise<JobErrorStatsItem[]> => {
      const sqlText = startTime
        ? `SELECT error, COUNT(*)::int AS count
           FROM jobs
           WHERE status = 'failed' AND error IS NOT NULL AND created_at >= $1
           GROUP BY error
           ORDER BY count DESC
           LIMIT 50`
        : `SELECT error, COUNT(*)::int AS count
           FROM jobs
           WHERE status = 'failed' AND error IS NOT NULL
           GROUP BY error
           ORDER BY count DESC
           LIMIT 50`;

      const results = await this.pg.query<{ error: string; count: number }>(
        sqlText,
        startTime ? [startTime] : [],
      );

      return results.map((r) => ({
        error: r.error || '未知错误',
        count: Number(r.count),
      }));
    };

    const errorStats: JobErrorStats[] = [];
    for (const range of timeRanges) {
      const startTime =
        range.ms === Infinity ? null : new Date(now.getTime() - range.ms);
      const items = await buildErrorStatsForRange(startTime);
      errorStats.push({ label: range.label, items });
    }

    return errorStats;
  }
}
