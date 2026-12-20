/* eslint-disable max-lines, max-lines-per-function, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access */
import { PgDialect } from 'drizzle-orm/pg-core';

import {
  autoUpdateFcfsStaged,
  autoUpdateProbeStates,
  autoUpdateRuns,
  autoUpdateTasks,
} from '../../../common/pg/schema';
import { DxnetAutoUpdateIneligibleException } from '../../job/dxnet-job.exceptions';
import {
  AutoUpdateFcfsWindowService,
  latestClosedFcfsWindow,
} from './auto-update-fcfs-window.service';

function createHarness() {
  const selectByTable = new Map<unknown, unknown[][]>();
  const insertedRuns: unknown[] = [];
  const insertedTasks: unknown[] = [];
  const insertedStaged: unknown[] = [];
  const executedSqls: unknown[] = [];
  const orderByArgs: unknown[][] = [];
  const updatedStates: Array<Record<string, unknown>> = [];
  const updatedTasks: Array<Record<string, unknown>> = [];
  const updatedRuns: Array<Record<string, unknown>> = [];
  let stagedReturningOverride: Array<{ friendCode: string }> | null = null;
  let existingUsersOverride: string[] | null = null;
  let taskUpdateReturningOverride: Array<{ id: string }> | null = null;
  let stateUpdateReturningOverride: Array<{ friendCode: string }> | null = null;

  const queueSelect = (table: unknown, rows: unknown[]) => {
    const existing = selectByTable.get(table) ?? [];
    existing.push(rows);
    selectByTable.set(table, existing);
  };

  const db = {
    select: jest.fn(() => {
      let table: unknown = null;
      const builder: Record<string, jest.Mock> & PromiseLike<unknown[]> = {
        from: jest.fn((t: unknown) => {
          table = t;
          return builder;
        }),
        where: jest.fn(() => builder),
        orderBy: jest.fn((...args: unknown[]) => {
          orderByArgs.push(args);
          return builder;
        }),
        limit: jest.fn(() => builder),
        then: (onfulfilled, onrejected) => {
          const rows = selectByTable.get(table)?.shift() ?? [];
          return Promise.resolve(rows).then(onfulfilled, onrejected);
        },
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
          } else if (table === autoUpdateFcfsStaged) {
            insertedStaged.push(v);
          }
          return builder;
        }),
        onConflictDoNothing: jest.fn(() => builder),
        returning: jest.fn(() => {
          if (table === autoUpdateFcfsStaged && stagedReturningOverride) {
            return Promise.resolve(stagedReturningOverride);
          }
          return Promise.resolve(Array.isArray(vals) ? vals : [vals]);
        }),
        then: (onfulfilled, onrejected) =>
          Promise.resolve([]).then(onfulfilled, onrejected),
      } as never;
      return builder;
    }),
    update: jest.fn((table: unknown) => {
      const builder: Record<string, jest.Mock> & PromiseLike<unknown[]> = {
        set: jest.fn((patch: Record<string, unknown>) => {
          if (table === autoUpdateProbeStates) {
            updatedStates.push(patch);
          } else if (table === autoUpdateTasks) {
            updatedTasks.push(patch);
          } else if (table === autoUpdateRuns) {
            updatedRuns.push(patch);
          }
          return builder;
        }),
        where: jest.fn(() => builder),
        returning: jest.fn(() => {
          if (table === autoUpdateTasks) {
            if (taskUpdateReturningOverride !== null) {
              return Promise.resolve(taskUpdateReturningOverride);
            }
            return Promise.resolve([{ id: 'fcfs-task' }]);
          }
          if (table === autoUpdateProbeStates) {
            if (stateUpdateReturningOverride !== null) {
              return Promise.resolve(stateUpdateReturningOverride);
            }
            return Promise.resolve([{ friendCode: 'friend-a' }]);
          }
          return Promise.resolve([]);
        }),
        then: (onfulfilled, onrejected) =>
          Promise.resolve([]).then(onfulfilled, onrejected),
      } as never;
      return builder;
    }),
    execute: jest.fn((query: unknown) => {
      executedSqls.push(query);
      const sqlText = new PgDialect().sqlToQuery(query as never).sql;
      if (sqlText.includes('FOR KEY SHARE')) {
        const codes = existingUsersOverride ?? ['friend-a'];
        return Promise.resolve({
          rows: codes.map((friend_code) => ({ friend_code })),
        });
      }
      return Promise.resolve({ rowCount: 1 });
    }),
  };

  const withTransaction = jest.fn(
    async <T>(fn: (tx: typeof db) => Promise<T>): Promise<T> => fn(db),
  );

  const pg = {
    db,
    withTransaction,
    query: jest.fn().mockResolvedValue([
      {
        pending_users: 12,
        due_users: 8,
        pending_cid_count: 40,
        oldest_due_age_ms: 120_000,
        due_age_percentiles_ms: [30_000, 90_000],
      },
    ]),
  };

  const jobs = {
    getActiveUpdateScoreByFriendCode: jest.fn().mockResolvedValue(null),
    findById: jest.fn().mockResolvedValue(null),
    findLatestFcfsUpdate: jest.fn().mockResolvedValue(null),
    create: jest.fn().mockResolvedValue({ jobId: 'fcfs-job' }),
  };
  const scoreChanges = {
    changedScoreChartsByFriendBetween: jest
      .fn()
      .mockResolvedValue([
        { friendCode: 'friend-a', musicIds: ['17_3', '18_4'] },
      ]),
  };
  const botStatus = {
    getHealthyBots: jest
      .fn()
      .mockResolvedValue([
        { friendCode: 'bot-a' },
        { friendCode: 'bot-b' },
        { friendCode: 'bot-c' },
        { friendCode: 'bot-d' },
      ]),
  };
  const observability = {
    recordStructuredLogs: jest.fn(),
    recordJobTimelineEvent: jest.fn(),
  };
  const timing = {
    fcfsEnabled: true,
    fastFcfsEnabled: false,
    fastFcfsRatePerMinute: 35,
    fastFcfsMaxRatePerMinute: 100,
    fastFcfsL1BgJobsPerBot: 16,
    fastFcfsL2BgJobsPerBot: 32,
    fastFcfsRetryDelayMs: 60_000,
    settledFullUpdateDelayMs: 45 * 60_000,
    fcfsCooldownMs: 30 * 60_000,
    fcfsClaimTimeoutMs: 5 * 60_000,
    fcfsRatePerMinute: 8,
    fcfsBurst: 2,
    fcfsDrainIntervalMs: 5_000,
    fcfsDrainScanLimit: 32,
    fcfsMaxMusicIdsPerJob: 32,
    fcfsContinuationDelayMs: 5 * 60_000,
    fcfsRateForHealthyBots: jest.fn(() => 8),
    fastFcfsRateForHealthyBots: jest.fn((bots: number) =>
      bots <= 0 ? 0 : Math.min(100, bots * 35),
    ),
    fcfsRetryDelayMs: jest.fn((count: number) => count * 30 * 60_000),
    leaseTtlMs: 90_000,
    leaseRenewEveryMs: 30_000,
    sweepHardTimeoutMs: 10 * 60_000,
    sweepAbortGraceMs: 3 * 60_000,
  };
  const leases = {
    run: jest.fn(async (_options: unknown, task: (ctx: any) => any) => ({
      acquired: true,
      value: await task({ signal: new AbortController().signal }),
    })),
  };
  const redis = {
    key: jest.fn((key: string) => key),
    setNx: jest.fn().mockResolvedValue(false),
    tryAcquireLeakyBucket: jest
      .fn()
      .mockResolvedValue({ allowed: true, retryAfterMs: 0 }),
  };
  return {
    service: new AutoUpdateFcfsWindowService(
      pg as any,
      jobs as any,
      scoreChanges as any,
      botStatus as any,
      observability as any,
      timing as any,
      leases as any,
      redis as any,
    ),
    pg,
    db,
    withTransaction,
    queueSelect,
    insertedRuns,
    insertedTasks,
    insertedStaged,
    executedSqls,
    orderByArgs,
    updatedStates,
    updatedTasks,
    updatedRuns,
    setStagedReturning: (rows: Array<{ friendCode: string }>) => {
      stagedReturningOverride = rows;
    },
    setExistingUsers: (codes: string[]) => {
      existingUsersOverride = codes;
    },
    setTaskUpdateReturning: (rows: Array<{ id: string }>) => {
      taskUpdateReturningOverride = rows;
    },
    setStateUpdateReturning: (rows: Array<{ friendCode: string }>) => {
      stateUpdateReturningOverride = rows;
    },
    jobs,
    scoreChanges,
    botStatus,
    observability,
    timing,
    leases,
    redis,
  };
}

describe('latestClosedFcfsWindow', () => {
  it('uses stable half-hour boundaries', () => {
    expect(
      latestClosedFcfsWindow(new Date('2026-08-18T02:47:00.000Z')),
    ).toEqual({
      start: new Date('2026-08-18T02:00:00.000Z'),
      end: new Date('2026-08-18T02:30:00.000Z'),
      key: '2026-08-18T02:30',
    });
  });
});

describe('AutoUpdateFcfsWindowService', () => {
  it('keeps the producer dormant behind the rollout gate', async () => {
    const { service, timing, leases, db } = createHarness();
    timing.fcfsEnabled = false;

    await expect(
      service.run(new Date('2026-08-18T02:47:00.000Z')),
    ).resolves.toMatchObject({
      changedUsers: 0,
    });
    expect(leases.run).not.toHaveBeenCalled();
    expect(db.select).not.toHaveBeenCalled();
  });

  it('stages exact-chart ids via ledger + batched UPDATE FROM inside a transaction (C12)', async () => {
    const {
      service,
      withTransaction,
      insertedRuns,
      insertedStaged,
      executedSqls,
    } = createHarness();
    const window = latestClosedFcfsWindow(new Date('2026-08-18T02:47:00.000Z'));

    const count = await (service as any).stageWindow(
      window,
      new Date('2026-08-18T02:47:00.000Z'),
    );

    expect(count).toBe(1);
    expect(withTransaction).toHaveBeenCalledTimes(1);
    expect(insertedStaged).toHaveLength(1);
    expect(insertedStaged[0]).toEqual([
      expect.objectContaining({
        bucketKey: 'fcfs-score-window:2026-08-18T02:30',
        friendCode: 'friend-a',
      }),
    ]);
    expect(executedSqls).toHaveLength(2);
    const lockSql = new PgDialect().sqlToQuery(executedSqls[0] as never).sql;
    expect(lockSql).toContain('FOR KEY SHARE');
    const sqlText = new PgDialect().sqlToQuery(executedSqls[1] as never).sql;
    expect(sqlText).toContain('WITH batch AS');
    expect(sqlText).toContain('FROM batch');
    expect(insertedRuns[0]).toEqual(
      expect.objectContaining({
        bucketKey: 'fcfs-score-window:2026-08-18T02:30',
      }),
    );
  });

  it('skips probe-state updates on replayed running window when ledger claims zero new users (C12)', async () => {
    const { service, queueSelect, setStagedReturning, executedSqls } =
      createHarness();
    queueSelect(autoUpdateRuns, [{ status: 'running' }]);
    setStagedReturning([]);
    const window = latestClosedFcfsWindow(new Date('2026-08-18T02:47:00.000Z'));

    const count = await (service as any).stageWindow(
      window,
      new Date('2026-08-18T02:47:00.000Z'),
    );

    expect(count).toBe(0);
    expect(executedSqls).toHaveLength(1);
    expect(new PgDialect().sqlToQuery(executedSqls[0] as never).sql).toContain(
      'FOR KEY SHARE',
    );
  });

  it('filters out deleted users via deterministic FOR KEY SHARE lock before staging ledger rows (B-R3-05)', async () => {
    const {
      service,
      scoreChanges,
      setExistingUsers,
      insertedStaged,
      executedSqls,
    } = createHarness();
    scoreChanges.changedScoreChartsByFriendBetween.mockResolvedValueOnce([
      { friendCode: 'friend-z', musicIds: ['17_3'] },
      { friendCode: 'friend-a', musicIds: ['18_4'] },
    ]);
    setExistingUsers(['friend-a']);
    const window = latestClosedFcfsWindow(new Date('2026-08-18T02:47:00.000Z'));

    const count = await (service as any).stageWindow(
      window,
      new Date('2026-08-18T02:47:00.000Z'),
    );

    expect(count).toBe(1);
    const lockQuery = new PgDialect().sqlToQuery(executedSqls[0] as never);
    expect(lockQuery.sql).toContain('ORDER BY friend_code ASC');
    expect(lockQuery.sql).toContain('FOR KEY SHARE');
    expect(lockQuery.params).toEqual(['friend-a', 'friend-z']);
    expect(insertedStaged).toHaveLength(1);
    expect(insertedStaged[0]).toEqual([
      expect.objectContaining({
        friendCode: 'friend-a',
      }),
    ]);
  });

  it('cancels FCFS task and disables probe state when jobs.create throws DxnetAutoUpdateIneligibleException (C-R3-07)', async () => {
    const { service, jobs, updatedTasks, updatedStates } = createHarness();
    jobs.create.mockRejectedValueOnce(new DxnetAutoUpdateIneligibleException());
    const now = new Date('2026-08-18T02:47:00.000Z');
    const state = {
      friendCode: 'friend-opted-out',
      cabinetUserId: 42,
      pendingFcfsMusicIds: ['17_3'],
      fcfsErrorCount: 0,
    };

    await expect(
      (service as any).dispatchState(state, now, 8, 4),
    ).resolves.toBe('deferred');
    expect(jobs.create).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedCabinetUserId: 42,
      }),
    );
    expect(updatedTasks.at(-1)).toMatchObject({
      status: 'canceled',
      metrics: expect.objectContaining({ outcome: 'canceled_opted_out' }),
    });
    expect(updatedStates.at(-1)).toMatchObject({
      enabled: false,
    });
  });

  it('sorts due FCFS states with NULLS FIRST so first-time users are not starved (C11)', async () => {
    const { service, queueSelect, orderByArgs } = createHarness();
    queueSelect(autoUpdateTasks, []);
    queueSelect(autoUpdateProbeStates, []);

    await (service as any).runDrain(new Date('2026-08-18T02:47:00.000Z'));

    const dialect = new PgDialect();
    const probeOrder = orderByArgs.at(-1) ?? [];
    expect(probeOrder).toHaveLength(2);
    expect(dialect.sqlToQuery(probeOrder[0] as never).sql).toContain(
      'ASC NULLS FIRST',
    );
    expect(dialect.sqlToQuery(probeOrder[1] as never).sql).toContain(
      'ASC NULLS FIRST',
    );
  });

  it('does not restore pending musicIds in requeueTask when processing task CAS loses (C8)', async () => {
    const {
      service,
      withTransaction,
      setTaskUpdateReturning,
      updatedStates,
      updatedTasks,
      observability,
    } = createHarness();
    setTaskUpdateReturning([]);
    const now = new Date('2026-08-18T03:20:00.000Z');
    const task = {
      id: 'fcfs-task',
      type: 'fcfs_enrichment',
      friendCode: 'friend-a',
      status: 'processing',
      createdAt: new Date('2026-08-18T03:00:00.000Z'),
      updatedAt: new Date('2026-08-18T03:00:00.000Z'),
      metrics: { musicIds: ['17_3'], failureCount: 0 },
    };

    await (service as any).requeueTask(task, now, 'job aborted', 'fcfs-job');

    expect(withTransaction).toHaveBeenCalledTimes(1);
    expect(updatedTasks).toHaveLength(1);
    expect(updatedStates).toHaveLength(0);
    expect(observability.recordJobTimelineEvent).not.toHaveBeenCalled();
  });

  it('defers dispatchState without inserting task or calling jobs.create when probe-state claim affects 0 rows (C-R2-10)', async () => {
    const { service, setStateUpdateReturning, insertedTasks, jobs } =
      createHarness();
    setStateUpdateReturning([]);
    const now = new Date('2026-08-18T02:47:00.000Z');
    const state = {
      friendCode: 'friend-disabled',
      cabinetUserId: 42,
      pendingFcfsMusicIds: ['17_3'],
      fcfsErrorCount: 0,
    };

    await expect(
      (service as any).dispatchState(state, now, 8, 4),
    ).resolves.toBe('deferred');
    expect(insertedTasks).toHaveLength(0);
    expect(jobs.create).not.toHaveBeenCalled();
  });

  it('uses the unique half-hour run marker as the multi-instance fence', async () => {
    const { service, queueSelect, scoreChanges, updatedStates } =
      createHarness();
    queueSelect(autoUpdateRuns, [{ status: 'completed' }]);
    const window = latestClosedFcfsWindow(new Date('2026-08-18T02:47:00.000Z'));

    await expect(
      (service as any).stageWindow(
        window,
        new Date('2026-08-18T02:47:00.000Z'),
      ),
    ).resolves.toBe(0);
    expect(
      scoreChanges.changedScoreChartsByFriendBetween,
    ).not.toHaveBeenCalled();
    expect(updatedStates).toHaveLength(0);
  });

  it('dispatches a background targeted fcfsOnly update_score', async () => {
    const { service, jobs, updatedStates, observability } = createHarness();
    const now = new Date('2026-08-18T02:47:00.000Z');
    const state = {
      friendCode: 'friend-a',
      cabinetUserId: 42,
      pendingFcfsMusicIds: ['17_3', '18_4', '17_3'],
      pendingFcfsWindowStart: new Date('2026-08-18T02:00:00.000Z'),
      pendingFcfsWindowEnd: new Date('2026-08-18T02:30:00.000Z'),
      fcfsErrorCount: 0,
    };

    await expect(
      (service as any).dispatchState(state, now, 8, 4),
    ).resolves.toBe('dispatched');
    expect(jobs.create).toHaveBeenCalledWith(
      expect.objectContaining({
        friendCode: 'friend-a',
        jobType: 'update_score',
        source: 'auto_update',
        musicIds: ['17_3', '18_4'],
        fcfsOnly: true,
        context: expect.objectContaining({
          source: 'auto_update_fcfs_score_window',
          autoUpdateFcfs: true,
        }),
      }),
    );
    expect(updatedStates[0]).toMatchObject({
      nextFcfsUpdateAt: new Date('2026-08-18T03:17:00.000Z'),
    });
    expect(updatedStates[0]).toHaveProperty('pendingFcfsMusicIds');
    expect(updatedStates[0]).not.toHaveProperty('lastFcfsUpdateAt');
    expect(observability.recordJobTimelineEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: 'fcfs-job',
        eventName: 'auto_update_fcfs_dispatched',
        attrs: expect.objectContaining({
          cidCount: 2,
          remainingCidCount: 0,
          effectiveRatePerMinute: 8,
          healthyBots: 4,
        }),
      }),
    );
  });

  it('limits each job to 32 music ids and schedules the next chunk soon', async () => {
    const { service, jobs, updatedStates } = createHarness();
    const now = new Date('2026-08-18T02:47:00.000Z');
    const pendingFcfsMusicIds = Array.from(
      { length: 40 },
      (_, index) => `${index}_3`,
    );
    const state = {
      friendCode: 'friend-a',
      cabinetUserId: 42,
      pendingFcfsMusicIds,
      fcfsErrorCount: 0,
    };

    await expect(
      (service as any).dispatchState(state, now, 8, 4),
    ).resolves.toBe('dispatched');
    expect(jobs.create).toHaveBeenCalledWith(
      expect.objectContaining({
        musicIds: pendingFcfsMusicIds.slice(0, 32),
      }),
    );
    expect(updatedStates[0]).toMatchObject({
      nextFcfsUpdateAt: new Date('2026-08-18T02:52:00.000Z'),
    });
    expect(updatedStates[0]).toHaveProperty('pendingFcfsMusicIds');
  });

  it('marks the task completed only after its DXNet job completes', async () => {
    const {
      service,
      queueSelect,
      jobs,
      updatedStates,
      updatedTasks,
      observability,
    } = createHarness();
    const now = new Date('2026-08-18T03:20:00.000Z');
    const task = {
      id: 'fcfs-task',
      type: 'fcfs_enrichment',
      friendCode: 'friend-a',
      status: 'processing',
      createdAt: new Date('2026-08-18T03:00:00.000Z'),
      updatedAt: new Date('2026-08-18T03:00:00.000Z'),
      metrics: { musicIds: ['17_3'], dxnetJobId: 'fcfs-job' },
    };
    queueSelect(autoUpdateTasks, [task]);
    jobs.findById.mockResolvedValue({
      id: 'fcfs-job',
      status: 'completed',
    });

    await expect((service as any).reconcileProcessingTasks(now)).resolves.toBe(
      1,
    );
    expect(updatedStates[0]).toMatchObject({
      lastFcfsUpdateAt: now,
      fcfsErrorCount: 0,
    });
    expect(updatedTasks[0]).toMatchObject({ status: 'completed' });
    expect(observability.recordJobTimelineEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: 'fcfs-job',
        eventName: 'auto_update_fcfs_completed',
        attrs: expect.objectContaining({ cidCount: 1 }),
      }),
    );
  });

  it('puts music ids back into pending when the DXNet job fails', async () => {
    const { service, queueSelect, jobs, updatedStates, updatedTasks } =
      createHarness();
    const now = new Date('2026-08-18T03:20:00.000Z');
    const task = {
      id: 'fcfs-task',
      type: 'fcfs_enrichment',
      friendCode: 'friend-a',
      status: 'processing',
      createdAt: new Date('2026-08-18T03:00:00.000Z'),
      updatedAt: new Date('2026-08-18T03:00:00.000Z'),
      metrics: {
        musicIds: ['17_3', '18_4'],
        dxnetJobId: 'fcfs-job',
        failureCount: 0,
      },
    };
    queueSelect(autoUpdateTasks, [task]);
    jobs.findById.mockResolvedValue({
      id: 'fcfs-job',
      status: 'failed',
      error: 'job aborted',
    });

    await expect((service as any).reconcileProcessingTasks(now)).resolves.toBe(
      1,
    );
    expect(updatedStates[0]).toMatchObject({
      fcfsErrorCount: 1,
      nextFcfsUpdateAt: new Date('2026-08-18T03:50:00.000Z'),
    });
    expect(updatedStates[0]).toHaveProperty('pendingFcfsMusicIds');
    expect(updatedTasks[0]).toMatchObject({
      status: 'failed',
      lastError: 'job aborted',
    });
  });

  it('uses the shared leaky bucket for producer pacing', async () => {
    const { service, redis } = createHarness();
    redis.tryAcquireLeakyBucket.mockResolvedValueOnce({
      allowed: false,
      retryAfterMs: 7_500,
    });

    await expect((service as any).acquireProducerSlot(8)).resolves.toEqual({
      allowed: false,
      retryAfterMs: 7_500,
    });
    expect(redis.tryAcquireLeakyBucket).toHaveBeenCalledWith(
      'dxnet:auto-fcfs:leaky-bucket',
      7_500,
      2,
    );
  });

  it('records the minute backlog snapshot through structured observability', async () => {
    const { service, redis, observability } = createHarness();
    redis.setNx.mockResolvedValueOnce(true);
    const now = new Date('2026-08-18T02:47:00.000Z');

    await (service as any).recordBacklogSnapshotOnce(now, {
      healthyBots: 4,
      ratePerMinute: 8,
      reconciled: 1,
      due: 12,
      dispatched: 1,
      deferred: 2,
      rateLimited: 1,
      failed: 0,
    });

    expect(observability.recordStructuredLogs).toHaveBeenCalledWith(
      expect.objectContaining({
        service: 'backend',
        entries: [
          expect.objectContaining({
            eventName: 'auto_update_fcfs_backlog_snapshot',
            attrs: expect.objectContaining({
              pendingUsers: 12,
              dueUsers: 8,
              pendingCidCount: 40,
              p95DueAgeMs: 90_000,
              healthyBots: 4,
              effectiveRatePerMinute: 8,
            }),
          }),
        ],
      }),
    );
  });

  describe('fast per-diff FC/FS drain (Scheme C + 3-tier backpressure)', () => {
    it('dispatches all pendingFastFcfsDiffs under L0 ordered with AP states first', async () => {
      const { service, timing, pg, queueSelect, jobs, orderByArgs } =
        createHarness();
      timing.fcfsEnabled = false;
      timing.fastFcfsEnabled = true;
      pg.query.mockResolvedValueOnce([{ count: 10 }]); // L0 (< 16 * 4 = 64)
      queueSelect(autoUpdateTasks, []);
      queueSelect(autoUpdateProbeStates, [
        {
          friendCode: 'friend-ap',
          cabinetUserId: 101,
          pendingFastFcfsDiffs: [3, 4],
          pendingFastApDiffs: [3],
          fastFcfsErrorCount: 0,
        },
      ]);

      const now = new Date('2026-08-18T02:47:00.000Z');
      const summary = await service.runDrainOnce(now);

      expect(summary).toMatchObject({
        healthyBots: 4,
        ratePerMinute: 100,
        due: 1,
        dispatched: 1,
        backpressureLevel: 'L0',
        activeBgJobs: 10,
      });
      expect(jobs.create).toHaveBeenCalledWith(
        expect.objectContaining({
          friendCode: 'friend-ap',
          jobType: 'update_score',
          source: 'auto_update',
          expectedCabinetUserId: 101,
          diffsToScrape: [3, 4],
          fcfsOnly: true,
          cancelActiveJobs: false,
          context: expect.objectContaining({
            source: 'auto_update_fast_fcfs',
            autoUpdateFcfs: true,
            diffs: [3, 4],
            hasPotentialAp: true,
          }),
        }),
      );
      const dialect = new PgDialect();
      const orderSqls = (orderByArgs.at(-1) ?? []).map(
        (arg) => dialect.sqlToQuery(arg as never).sql,
      );
      expect(orderSqls[0]).toContain('pending_fast_ap_diffs');
      expect(orderSqls[0]).toContain('DESC');
      expect(orderSqls[1]).toContain('ASC NULLS FIRST');
    });

    it('dispatches ONLY pendingFastApDiffs and demotes non-AP diffs under L1 backpressure', async () => {
      const { service, timing, pg, queueSelect, jobs, executedSqls } =
        createHarness();
      timing.fcfsEnabled = false;
      timing.fastFcfsEnabled = true;
      pg.query.mockResolvedValueOnce([{ count: 64 }]); // L1 (>= 16 * 4, < 32 * 4)
      queueSelect(autoUpdateTasks, []);
      queueSelect(autoUpdateProbeStates, [
        {
          friendCode: 'friend-l1',
          cabinetUserId: 102,
          pendingFastFcfsDiffs: [2, 3],
          pendingFastApDiffs: [3],
          fastFcfsErrorCount: 0,
        },
      ]);

      const now = new Date('2026-08-18T02:47:00.000Z');
      const summary = await service.runDrainOnce(now);

      expect(summary).toMatchObject({
        backpressureLevel: 'L1',
        dispatched: 1,
      });
      expect(executedSqls.length).toBeGreaterThanOrEqual(1);
      const demoteSql = new PgDialect().sqlToQuery(
        executedSqls[0] as never,
      ).sql;
      expect(demoteSql).toContain('pending_settled_diffs');
      expect(demoteSql).toContain('pending_full_update_at');
      expect(jobs.create).toHaveBeenCalledWith(
        expect.objectContaining({
          friendCode: 'friend-l1',
          diffsToScrape: [3],
          context: expect.objectContaining({
            source: 'auto_update_fast_fcfs',
            diffs: [3],
            hasPotentialAp: true,
          }),
        }),
      );
    });

    it('pauses fast drain and demotes non-AP diffs under L2 backpressure or 0 healthy bots', async () => {
      const { service, timing, pg, queueSelect, jobs, executedSqls } =
        createHarness();
      timing.fcfsEnabled = false;
      timing.fastFcfsEnabled = true;
      pg.query.mockResolvedValueOnce([{ count: 128 }]); // L2 (>= 32 * 4)
      queueSelect(autoUpdateTasks, []);

      const now = new Date('2026-08-18T02:47:00.000Z');
      const summary = await service.runDrainOnce(now);

      expect(summary).toMatchObject({
        backpressureLevel: 'L2',
        ratePerMinute: 0,
        dispatched: 0,
      });
      expect(jobs.create).not.toHaveBeenCalled();
      expect(executedSqls.length).toBeGreaterThanOrEqual(1);
    });

    it('retries fast task once after 60s and demotes diffs to settled on 2nd failure', async () => {
      const { service, queueSelect, jobs, updatedStates, updatedTasks } =
        createHarness();
      const now = new Date('2026-08-18T03:00:00.000Z');
      const task1 = {
        id: 'fast-task-1',
        type: 'fcfs_enrichment',
        friendCode: 'friend-bad',
        status: 'processing',
        createdAt: new Date('2026-08-18T02:58:00.000Z'),
        updatedAt: new Date('2026-08-18T02:58:00.000Z'),
        metrics: {
          source: 'fast_fcfs',
          diffs: [3, 4],
          apDiffs: [3],
          dxnetJobId: 'fast-job-1',
          failureCount: 0,
        },
      };
      const task2 = {
        ...task1,
        id: 'fast-task-2',
        metrics: {
          ...task1.metrics,
          dxnetJobId: 'fast-job-2',
          failureCount: 1,
        },
      };
      queueSelect(autoUpdateTasks, [task1, task2]);
      jobs.findById
        .mockResolvedValueOnce({
          id: 'fast-job-1',
          status: 'failed',
          error: 'bot timeout',
        })
        .mockResolvedValueOnce({
          id: 'fast-job-2',
          status: 'failed',
          error: 'bot timeout again',
        });

      await expect(
        (service as any).reconcileProcessingTasks(now),
      ).resolves.toBe(2);

      // 1st failure -> retry in 60s
      expect(updatedStates[0]).toMatchObject({
        nextFastFcfsAt: new Date('2026-08-18T03:01:00.000Z'),
        fastFcfsErrorCount: 1,
      });
      expect(updatedStates[0]).toHaveProperty('pendingFastFcfsDiffs');
      expect(updatedStates[0]).toHaveProperty('pendingFastApDiffs');
      expect(updatedTasks[0]).toMatchObject({
        status: 'failed',
        metrics: expect.objectContaining({ outcome: 'retry_scheduled' }),
      });

      // 2nd failure -> demote diffs to settled
      expect(updatedStates[1]).toMatchObject({
        fastFcfsErrorCount: 0,
      });
      expect(updatedStates[1]).toHaveProperty('pendingSettledDiffs');
      expect(updatedStates[1]).toHaveProperty('pendingFullUpdateAt');
      expect(updatedTasks[1]).toMatchObject({
        status: 'failed',
        metrics: expect.objectContaining({ outcome: 'demoted_to_settled' }),
      });
    });

    it('skips legacy 30-min window staging when fastFcfsEnabled is true', async () => {
      const { service, timing, leases } = createHarness();
      timing.fcfsEnabled = true;
      timing.fastFcfsEnabled = true;

      await expect(
        service.run(new Date('2026-08-18T02:47:00.000Z')),
      ).resolves.toMatchObject({ changedUsers: 0 });
      expect(leases.run).not.toHaveBeenCalled();
    });
  });
});
