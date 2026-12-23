/* eslint-disable max-lines-per-function, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment */
import { PgDialect } from 'drizzle-orm/pg-core';

import {
  autoUpdateProbeStates,
  autoUpdateRuns,
  autoUpdateTasks,
  scoreChanges,
} from '../../../common/pg/schema';
import { DxnetAutoUpdateIneligibleException } from '../../job/dxnet-job.exceptions';
import {
  AutoUpdateDailyFullUpdateService,
  dailyFullUpdateWindow,
} from './auto-update-daily-full-update.service';

function makeSelectBuilder(rows: unknown[], onLimit?: (n: number) => void) {
  const builder: Record<string, jest.Mock> & PromiseLike<unknown[]> = {
    from: jest.fn(() => builder),
    where: jest.fn(() => builder),
    orderBy: jest.fn(() => builder),
    limit: jest.fn((n: number) => {
      onLimit?.(n);
      return builder;
    }),
    then: (onfulfilled, onrejected) =>
      Promise.resolve(rows).then(onfulfilled, onrejected),
  } as never;
  return builder;
}

function createHarness(input?: {
  processingTasks?: Record<string, unknown>[];
  queuedTasks?: Record<string, unknown>[];
  eligibleStates?: Record<string, unknown>[];
  dispatchEligibleFriendCodes?: string[];
  changedCount?: number;
  dailyRun?: Record<string, unknown> | null;
  activeCount?: number;
  leaseAcquired?: boolean;
}) {
  let taskSelectCall = 0;
  let queuedLimit: number | null = null;
  const queuedList = [...(input?.queuedTasks ?? [])];
  const insertedRuns: unknown[] = [];
  const insertedTasks: unknown[] = [];
  const updatedRuns: unknown[] = [];
  const updatedTasks: unknown[] = [];
  const updatedStates: unknown[] = [];
  const innerJoinCalls: unknown[][] = [];
  const whereClauses: unknown[] = [];

  const resolveProbeStateRows = (): unknown[] => {
    if (
      input?.dispatchEligibleFriendCodes !== undefined &&
      taskSelectCall > 0
    ) {
      return input.dispatchEligibleFriendCodes.map((friendCode) => ({
        friendCode,
      }));
    }
    if (input?.eligibleStates !== undefined) {
      return input.eligibleStates;
    }
    return taskSelectCall > 0 ? [{ friendCode: 'eligible' }] : [];
  };

  const resolveSelectRows = (table: unknown): unknown[] => {
    if (table === autoUpdateRuns) {
      return input?.dailyRun ? [input.dailyRun] : [];
    }
    if (table === scoreChanges) {
      return [
        { count: input?.changedCount ?? input?.eligibleStates?.length ?? 0 },
      ];
    }
    if (table === autoUpdateProbeStates) {
      return resolveProbeStateRows();
    }
    if (table === autoUpdateTasks) {
      const rows =
        taskSelectCall === 0
          ? (input?.processingTasks ?? [])
          : (input?.queuedTasks ?? []);
      taskSelectCall += 1;
      return rows;
    }
    return [];
  };

  const db = {
    selectDistinct: jest.fn(() => {
      const builder: Record<string, jest.Mock> = {
        from: jest.fn(() => builder),
        where: jest.fn((clause: unknown) => {
          whereClauses.push(clause);
          return builder;
        }),
        as: jest.fn((alias: string) => ({
          alias,
          friendCode: scoreChanges.friendCode,
        })),
      };
      return builder;
    }),
    select: jest.fn(() => {
      let table: unknown = null;
      const builder: Record<string, jest.Mock> & PromiseLike<unknown[]> = {
        from: jest.fn((t: unknown) => {
          table = t;
          return builder;
        }),
        innerJoin: jest.fn((...args: unknown[]) => {
          innerJoinCalls.push(args);
          return builder;
        }),
        where: jest.fn((clause: unknown) => {
          whereClauses.push(clause);
          return builder;
        }),
        orderBy: jest.fn(() => builder),
        limit: jest.fn((n: number) => {
          if (table === autoUpdateTasks && taskSelectCall === 1) {
            queuedLimit = n;
          }
          return builder;
        }),
        then: (onfulfilled, onrejected) =>
          Promise.resolve(resolveSelectRows(table)).then(
            onfulfilled,
            onrejected,
          ),
      } as never;
      return builder;
    }),
    insert: jest.fn((table: unknown) => {
      let vals: unknown;
      const builder: Record<string, jest.Mock> & PromiseLike<unknown[]> = {
        values: jest.fn((v: unknown) => {
          vals = v;
          if (table === autoUpdateRuns) {
            insertedRuns.push(v);
          } else if (table === autoUpdateTasks) {
            insertedTasks.push(v);
          }
          return builder;
        }),
        onConflictDoNothing: jest.fn(() => builder),
        returning: jest.fn(() =>
          Promise.resolve(Array.isArray(vals) ? vals : [vals]),
        ),
        then: (onfulfilled, onrejected) =>
          Promise.resolve([]).then(onfulfilled, onrejected),
      } as never;
      return builder;
    }),
    update: jest.fn((table: unknown) => {
      let patch: unknown;
      const builder: Record<string, jest.Mock> & PromiseLike<unknown[]> = {
        set: jest.fn((p: unknown) => {
          patch = p;
          if (table === autoUpdateRuns) {
            updatedRuns.push(p);
          } else if (table === autoUpdateTasks) {
            updatedTasks.push(p);
          } else if (table === autoUpdateProbeStates) {
            updatedStates.push(p);
          }
          return builder;
        }),
        where: jest.fn(() => builder),
        returning: jest.fn(() => {
          if (table === autoUpdateTasks) {
            const next = queuedList.shift();
            return Promise.resolve(
              next ? [{ ...next, ...(patch as object) }] : [],
            );
          }
          return Promise.resolve([]);
        }),
        then: (onfulfilled, onrejected) =>
          Promise.resolve([]).then(onfulfilled, onrejected),
      } as never;
      return builder;
    }),
  };
  const pg = { db };

  const jobs = {
    countActiveUpdateScoreBySource: jest
      .fn()
      .mockResolvedValue(input?.activeCount ?? 0),
    findById: jest.fn().mockResolvedValue(null),
    findLatestDailyFullUpdate: jest.fn().mockResolvedValue(null),
    getActiveFullUpdateScoreByFriendCode: jest.fn().mockResolvedValue(null),
    create: jest
      .fn()
      .mockImplementation(({ friendCode }: { friendCode: string }) =>
        Promise.resolve({ jobId: `job-${friendCode}` }),
      ),
  };
  const timing = {
    dailyFullUpdateHour: 1,
    dailyFullUpdateDrainIntervalMs: 5_000,
    dailyFullUpdateBatchLimit: 8,
    dailyFullUpdateMaxActive: 8,
    dailyFullUpdateRetryMs: 10 * 60_000,
    dailyFullUpdateMaxAttempts: 3,
    dailyFullUpdateClaimTimeoutMs: 5 * 60_000,
    leaseTtlMs: 90_000,
    leaseRenewEveryMs: 30_000,
    sweepHardTimeoutMs: 10 * 60_000,
    sweepAbortGraceMs: 3 * 60_000,
    dailyFullUpdateDispatchLimit: jest.fn((active: number) =>
      Math.min(8, Math.max(0, 8 - active)),
    ),
  };
  const leases = {
    run: jest.fn(
      async (
        _options: unknown,
        task: (context: { signal: AbortSignal }) => Promise<number>,
      ) => {
        if (input?.leaseAcquired === false) {
          return { acquired: false };
        }
        return {
          acquired: true,
          value: await task({ signal: new AbortController().signal }),
        };
      },
    ),
  };
  const service = new AutoUpdateDailyFullUpdateService(
    pg as any,
    jobs as any,
    timing as any,
    leases as any,
  );
  return {
    service,
    db,
    insertedRuns,
    insertedTasks,
    updatedRuns,
    updatedTasks,
    updatedStates,
    innerJoinCalls,
    whereClauses,
    getQueuedLimit: () => queuedLimit,
    jobs,
    timing,
    leases,
  };
}

// Keep unused helper reference clean
void makeSelectBuilder;

describe('dailyFullUpdateWindow', () => {
  it('opens at 01:00 China time for the previous UTC+8 calendar day', () => {
    expect(
      dailyFullUpdateWindow(new Date('2026-08-17T16:59:59.000Z'), 1),
    ).toBeNull();
    expect(
      dailyFullUpdateWindow(new Date('2026-08-17T17:00:00.000Z'), 1),
    ).toEqual({
      businessDate: '2026-08-17',
      start: new Date('2026-08-16T16:00:00.000Z'),
      end: new Date('2026-08-17T16:00:00.000Z'),
    });
  });
});

describe('AutoUpdateDailyFullUpdateService staging', () => {
  it('stages one deterministic task per eligible changed user using an in-DB JOIN (C5)', async () => {
    const {
      service,
      db,
      insertedRuns,
      insertedTasks,
      updatedRuns,
      innerJoinCalls,
      whereClauses,
    } = createHarness({
      eligibleStates: [
        { friendCode: 'friend-a', cabinetUserId: 101 },
        { friendCode: 'friend-b', cabinetUserId: 102 },
      ],
      changedCount: 5,
    });

    const result = await service.run(new Date('2026-08-17T18:00:00.000Z'));

    expect(result.businessDate).toBe('2026-08-17');
    expect(result.staged).toBe(2);
    expect(db.selectDistinct).toHaveBeenCalledTimes(1);
    expect(innerJoinCalls).toHaveLength(1);
    const dialect = new PgDialect();
    const joinWhereSql = dialect.sqlToQuery(whereClauses[1] as never);
    expect(joinWhereSql.sql).toContain('"score_changes"."observed_at" >=');
    expect(joinWhereSql.sql).toContain('"score_changes"."observed_at" <');
    expect(joinWhereSql.params).toEqual([
      '2026-08-16T16:00:00.000Z',
      '2026-08-17T16:00:00.000Z',
    ]);
    expect(insertedTasks[0]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'daily-full-update:2026-08-17:friend-a',
          status: 'queued',
        }),
      ]),
    );
    expect(insertedRuns[0]).toEqual(
      expect.objectContaining({
        bucketKey: 'daily-full-update:2026-08-17',
        status: 'running',
      }),
    );
    expect(updatedRuns[0]).toEqual(
      expect.objectContaining({
        status: 'completed',
        totalUsers: 2,
        skippedNoChange: 3,
      }),
    );
  });

  it('lets the daily lease owner alone stage the business date', async () => {
    const { service, db } = createHarness({
      leaseAcquired: false,
    });

    const result = await service.run(new Date('2026-08-17T18:00:00.000Z'));

    expect(result.staged).toBe(0);
    expect(db.select).not.toHaveBeenCalled();
    expect(db.selectDistinct).not.toHaveBeenCalled();
  });

  it('uses the completed daily run marker as the once-per-day fence', async () => {
    const { service, db, insertedTasks } = createHarness({
      dailyRun: { status: 'completed' },
    });

    await service.run(new Date('2026-08-17T18:05:00.000Z'));

    expect(db.selectDistinct).not.toHaveBeenCalled();
    expect(insertedTasks).toHaveLength(0);
  });
});

describe('AutoUpdateDailyFullUpdateService dispatch', () => {
  it('fills only the free portion of its independent eight-job waterline', async () => {
    const tasks = [
      {
        id: 'daily-full-update:2026-08-16:friend-a',
        type: 'daily_full_update',
        friendCode: 'friend-a',
        status: 'queued',
        attempts: 1,
        metrics: { businessDate: '2026-08-16' },
      },
      {
        id: 'daily-full-update:2026-08-16:friend-b',
        type: 'daily_full_update',
        friendCode: 'friend-b',
        status: 'queued',
        attempts: 1,
        metrics: { businessDate: '2026-08-16' },
      },
    ];
    const { service, getQueuedLimit, jobs } = createHarness({
      queuedTasks: tasks,
      activeCount: 6,
    });

    const result = await service.run(new Date('2026-08-17T17:00:00.000Z'));

    expect(result.dispatchLimit).toBe(2);
    expect(result.dispatched).toBe(2);
    expect(jobs.countActiveUpdateScoreBySource).toHaveBeenCalledWith(
      'auto_update_daily_full_update',
    );
    expect(getQueuedLimit()).toBe(2);
    expect(jobs.create).toHaveBeenCalledTimes(2);
    expect(jobs.create).toHaveBeenCalledWith(
      expect.objectContaining({
        friendCode: 'friend-a',
        source: 'auto_update',
        diffsToScrape: [0, 1, 2, 3, 4, 10],
        fcfsOnly: true,
        context: expect.objectContaining({
          source: 'auto_update_daily_full_update',
          dailyTaskId: tasks[0].id,
        }),
      }),
    );
  });

  it('requeues a failed tracked job with bounded retry delay', async () => {
    const task = {
      id: 'daily-full-update:2026-08-16:friend-a',
      type: 'daily_full_update',
      friendCode: 'friend-a',
      status: 'processing',
      attempts: 1,
      updatedAt: new Date('2026-08-17T16:00:00.000Z'),
      metrics: { jobId: 'job-a' },
    };
    const { service, jobs, updatedTasks } = createHarness({
      processingTasks: [task],
      activeCount: 8,
    });
    jobs.findById.mockResolvedValue({
      id: 'job-a',
      status: 'failed',
      error: 'worker failed',
    });

    await service.run(new Date('2026-08-17T17:00:00.000Z'));

    expect(updatedTasks[0]).toEqual(
      expect.objectContaining({
        status: 'queued',
        runAt: new Date('2026-08-17T17:10:00.000Z'),
        lastError: 'worker failed',
      }),
    );
  });

  it('cancels queued daily tasks when user has opted out of auto-update since staging (C-R2-11)', async () => {
    const task = {
      id: 'daily-full-update:2026-08-16:opted-out',
      type: 'daily_full_update',
      friendCode: 'opted-out',
      cabinetUserId: 999,
      status: 'queued',
      attempts: 0,
      metrics: { businessDate: '2026-08-16' },
    };
    const { service, jobs, updatedTasks } = createHarness({
      queuedTasks: [task],
      dispatchEligibleFriendCodes: [],
      activeCount: 0,
    });

    const result = await service.run(new Date('2026-08-17T17:00:00.000Z'));

    expect(result.dispatched).toBe(0);
    expect(jobs.create).not.toHaveBeenCalled();
    expect(updatedTasks[0]).toMatchObject({
      status: 'canceled',
      runAt: null,
      lastError: 'auto_update disabled by user',
      metrics: expect.objectContaining({ outcome: 'canceled_opted_out' }),
    });
  });

  it('cancels daily task without requeuing when jobs.create throws DxnetAutoUpdateIneligibleException (C-R3-07)', async () => {
    const task = {
      id: 'daily-full-update:2026-08-16:raced-opt-out',
      type: 'daily_full_update',
      friendCode: 'raced-opt-out',
      cabinetUserId: 777,
      status: 'queued',
      attempts: 0,
      metrics: { businessDate: '2026-08-16' },
    };
    const { service, jobs, updatedTasks } = createHarness({
      queuedTasks: [task],
      dispatchEligibleFriendCodes: ['raced-opt-out'],
      activeCount: 0,
    });
    jobs.create.mockRejectedValueOnce(new DxnetAutoUpdateIneligibleException());

    const result = await service.run(new Date('2026-08-17T17:00:00.000Z'));

    expect(result.dispatched).toBe(0);
    expect(jobs.create).toHaveBeenCalledWith(
      expect.objectContaining({
        friendCode: 'raced-opt-out',
        expectedCabinetUserId: 777,
      }),
    );
    expect(updatedTasks.at(-1)).toMatchObject({
      status: 'canceled',
      runAt: null,
      metrics: expect.objectContaining({ outcome: 'canceled_opted_out' }),
    });
  });

  it('skips daily full update without requeuing and sets friend-limit cooldown on cabinet_friend_limit_reached', async () => {
    const now = new Date('2026-08-17T17:00:00.000Z');
    const task = {
      id: 'daily-full-update:2026-08-16:friend-full',
      type: 'daily_full_update',
      friendCode: 'friend-full',
      cabinetUserId: 888,
      status: 'processing',
      attempts: 1,
      updatedAt: new Date('2026-08-17T16:59:00.000Z'),
      metrics: { businessDate: '2026-08-16', jobId: 'job-limit' },
    };
    const { service, jobs, updatedTasks, updatedStates } = createHarness({
      processingTasks: [task],
      activeCount: 8,
    });
    jobs.findById.mockResolvedValue({
      id: 'job-limit',
      status: 'failed',
      errorCode: 'cabinet_friend_limit_reached',
      error: 'target friend list full',
    });

    await service.run(now);

    expect(updatedTasks[0]).toMatchObject({
      status: 'canceled',
      runAt: null,
      metrics: expect.objectContaining({ outcome: 'skipped_friend_limit' }),
    });
    expect(updatedStates[0]).toMatchObject({
      dxnetFriendBlockedUntil: new Date(now.getTime() + 72 * 60 * 60_000),
      pendingFullUpdateAt: null,
      pendingSettledDiffs: [],
      pendingFastFcfsDiffs: [],
      pendingFastApDiffs: [],
      nextFastFcfsAt: null,
    });
  });
});
