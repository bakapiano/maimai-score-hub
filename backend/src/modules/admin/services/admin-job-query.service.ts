import { Injectable } from '@nestjs/common';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';

import { descNullsLast } from '../../../common/pg/pg-order';
import { PgService } from '../../../common/pg/pg.service';
import { ACTIVE_QUEUE_STATUSES, jobs } from '../../../common/pg/schema';
import type { JobStatus } from '../../job/job.types';
import type { ActiveJobsStats, SearchJobResult } from './admin.types';

const VALID_JOB_STATUSES = new Set<JobStatus>([
  'queued',
  'processing',
  'completed',
  'failed',
  'canceled',
]);

@Injectable()
export class AdminJobQueryService {
  constructor(private readonly pg: PgService) {}

  async getActiveJobs(): Promise<ActiveJobsStats> {
    const now = Date.now();

    const [statusCounts, activeRows] = await Promise.all([
      this.pg.db
        .select({
          status: jobs.status,
          count: sql<number>`count(*)::int`,
        })
        .from(jobs)
        .where(inArray(jobs.status, [...ACTIVE_QUEUE_STATUSES]))
        .groupBy(jobs.status),
      this.pg.db
        .select()
        .from(jobs)
        .where(inArray(jobs.status, [...ACTIVE_QUEUE_STATUSES]))
        .orderBy(descNullsLast(jobs.createdAt))
        .limit(100),
    ]);

    let queuedCount = 0;
    let processingCount = 0;
    for (const row of statusCounts) {
      if (row.status === 'queued') {
        queuedCount = Number(row.count);
      } else if (row.status === 'processing') {
        processingCount = Number(row.count);
      }
    }

    return {
      queuedCount,
      processingCount,
      jobs: activeRows.map((job) => ({
        id: job.id,
        friendCode: job.friendCode ?? null,
        jobType: job.jobType,
        botUserFriendCode: job.botUserFriendCode ?? null,
        status: job.status,
        stage: job.stage,
        scoreProgress: job.scoreProgress ?? null,
        createdAt: job.createdAt.toISOString(),
        updatedAt: job.updatedAt.toISOString(),
        runningDuration: now - job.createdAt.getTime(),
      })),
    };
  }

  async searchJobs(params: {
    friendCode?: string;
    status?: string;
    page: number;
    pageSize: number;
  }): Promise<{
    data: SearchJobResult[];
    total: number;
    page: number;
    pageSize: number;
  }> {
    const conditions: SQL[] = [];

    if (params.friendCode) {
      conditions.push(eq(jobs.friendCode, params.friendCode));
    }

    if (params.status && VALID_JOB_STATUSES.has(params.status as JobStatus)) {
      conditions.push(eq(jobs.status, params.status as JobStatus));
    }

    const where = conditions.length > 0 ? and(...conditions) : undefined;
    const offset = (params.page - 1) * params.pageSize;

    const [rows, countRows] = await Promise.all([
      this.pg.db
        .select()
        .from(jobs)
        .where(where)
        .orderBy(descNullsLast(jobs.createdAt))
        .limit(params.pageSize)
        .offset(offset),
      this.pg.db
        .select({ count: sql<number>`count(*)::int` })
        .from(jobs)
        .where(where),
    ]);

    const total = Number(countRows[0]?.count ?? 0);

    return {
      data: rows.map((job) => {
        const raw = { ...(job as unknown as Record<string, unknown>) };
        return {
          id: job.id,
          friendCode: job.friendCode ?? null,
          jobType: job.jobType,
          botUserFriendCode: job.botUserFriendCode ?? null,
          status: job.status,
          stage: job.stage,
          error: job.error ?? null,
          scoreProgress: job.scoreProgress ?? null,
          updateScoreDuration: job.updateScoreDuration ?? null,
          createdAt: job.createdAt.toISOString(),
          updatedAt: job.updatedAt.toISOString(),
          raw,
        };
      }),
      total,
      page: params.page,
      pageSize: params.pageSize,
    };
  }
}
