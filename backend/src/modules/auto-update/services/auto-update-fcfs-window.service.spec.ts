/* eslint-disable max-lines-per-function, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access */
import { PgDialect } from 'drizzle-orm/pg-core';

import {
  autoUpdateProbeStates,
  autoUpdateTasks,
} from '../../../common/pg/schema';
import { DxnetAutoUpdateIneligibleException } from '../../job/dxnet-job.exceptions';
import { AutoUpdateFcfsWindowService } from './auto-update-fcfs-window.service';

function createHarness() {
  const selectByTable = new Map<unknown, unknown[][]>();
  const insertedTasks: unknown[] = [];
  const executedSqls: unknown[] = [];
  const orderByArgs: unknown[][] = [];
  const updatedStates: Array<Record<string, unknown>> = [];
  const updatedTasks: Array<Record<string, unknown>> = [];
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
          if (table === autoUpdateTasks) {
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
      const builder: Record<string, jest.Mock> & PromiseLike<unknown[]> = {
        set: jest.fn((patch: Record<string, unknown>) => {
          if (table === autoUpdateProbeStates) {
            updatedStates.push(patch);
          } else if (table === autoUpdateTasks) {
            updatedTasks.push(patch);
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
      return Promise.resolve({ rowCount: 1 });
    }),
  };

  const withTransaction = jest.fn(
    async <T>(fn: (tx: typeof db) => Promise<T>): Promise<T> => fn(db),
  );

  const pg = {
    db,
    withTransaction,
    query: jest.fn().mockResolvedValue([{ count: 0 }]),
  };

  const jobs = {
    getActiveUpdateScoreByFriendCode: jest.fn().mockResolvedValue(null),
    findById: jest.fn().mockResolvedValue(null),
    findLatestFcfsUpdate: jest.fn().mockResolvedValue(null),
    create: jest.fn().mockResolvedValue({ jobId: 'fcfs-job' }),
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
    fastFcfsEnabled: true,
    fastFcfsRatePerMinute: 35,
    fastFcfsMaxRatePerMinute: 100,
    fastFcfsL1BgJobsPerBot: 16,
    fastFcfsL2BgJobsPerBot: 32,
    fastFcfsRetryDelayMs: 60_000,
    settledFullUpdateDelayMs: 45 * 60_000,
    fcfsClaimTimeoutMs: 5 * 60_000,
    fcfsBurst: 2,
    fcfsDrainIntervalMs: 5_000,
    fcfsDrainScanLimit: 32,
    fastFcfsRateForHealthyBots: jest.fn((bots: number) =>
      bots <= 0 ? 0 : Math.min(100, bots * 35),
    ),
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
    tryAcquireLeakyBucket: jest
      .fn()
      .mockResolvedValue({ allowed: true, retryAfterMs: 0 }),
  };
  return {
    service: new AutoUpdateFcfsWindowService(
      pg as any,
      jobs as any,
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
    insertedTasks,
    executedSqls,
    orderByArgs,
    updatedStates,
    updatedTasks,
    setTaskUpdateReturning: (rows: Array<{ id: string }>) => {
      taskUpdateReturningOverride = rows;
    },
    setStateUpdateReturning: (rows: Array<{ friendCode: string }>) => {
      stateUpdateReturningOverride = rows;
    },
    jobs,
    botStatus,
    observability,
    timing,
    leases,
    redis,
  };
}

describe('AutoUpdateFcfsWindowService (fast per-diff FC/FS drain)', () => {
  it('keeps the fast FC/FS drain dormant behind AUTO_UPDATE_FAST_FCFS_ENABLED=false', async () => {
    const { service, timing, leases, db } = createHarness();
    timing.fastFcfsEnabled = false;

    await expect(
      service.runDrainOnce(new Date('2026-08-18T02:47:00.000Z')),
    ).resolves.toBeNull();
    expect(leases.run).not.toHaveBeenCalled();
    expect(db.select).not.toHaveBeenCalled();
  });

  it('dispatches all pendingFastFcfsDiffs under L0 ordered with AP states first', async () => {
    const { service, pg, queueSelect, jobs, orderByArgs, observability } =
      createHarness();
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
    expect(observability.recordJobTimelineEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: 'fcfs-job',
        eventName: 'auto_update_fcfs_dispatched',
        attrs: expect.objectContaining({
          diffCount: 2,
          hasPotentialAp: true,
          backpressureLevel: 'L0',
          effectiveRatePerMinute: 100,
          healthyBots: 4,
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
    const { service, pg, queueSelect, jobs, executedSqls } = createHarness();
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
    const demoteSql = new PgDialect().sqlToQuery(executedSqls[0] as never).sql;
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
    const { service, pg, queueSelect, jobs, executedSqls } = createHarness();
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

  it('defers dispatch without inserting task or calling jobs.create when probe-state claim affects 0 rows', async () => {
    const { service, setStateUpdateReturning, insertedTasks, jobs } =
      createHarness();
    setStateUpdateReturning([]);
    const now = new Date('2026-08-18T02:47:00.000Z');
    const state = {
      friendCode: 'friend-disabled',
      cabinetUserId: 42,
      pendingFastFcfsDiffs: [3],
      pendingFastApDiffs: [],
      fastFcfsErrorCount: 0,
    };

    await expect(
      (service as any).dispatchFastState(state, now, 100, 4, 'L0'),
    ).resolves.toBe('deferred');
    expect(insertedTasks).toHaveLength(0);
    expect(jobs.create).not.toHaveBeenCalled();
  });

  it('cancels task and disables probe state when jobs.create throws DxnetAutoUpdateIneligibleException', async () => {
    const { service, jobs, updatedTasks, updatedStates } = createHarness();
    jobs.create.mockRejectedValueOnce(new DxnetAutoUpdateIneligibleException());
    const now = new Date('2026-08-18T02:47:00.000Z');
    const state = {
      friendCode: 'friend-opted-out',
      cabinetUserId: 42,
      pendingFastFcfsDiffs: [3],
      pendingFastApDiffs: [3],
      fastFcfsErrorCount: 0,
    };

    await expect(
      (service as any).dispatchFastState(state, now, 100, 4, 'L0'),
    ).resolves.toBe('deferred');
    expect(updatedTasks.at(-1)).toMatchObject({
      status: 'canceled',
      metrics: expect.objectContaining({ outcome: 'canceled_opted_out' }),
    });
    expect(updatedStates.at(-1)).toMatchObject({
      enabled: false,
      pendingFastFcfsDiffs: [],
      pendingFastApDiffs: [],
      nextFastFcfsAt: null,
    });
  });

  it('uses the shared leaky bucket for fast producer pacing', async () => {
    const { service, redis } = createHarness();
    redis.tryAcquireLeakyBucket.mockResolvedValueOnce({
      allowed: false,
      retryAfterMs: 600,
    });

    await expect(
      (service as any).acquireFastProducerSlot(100),
    ).resolves.toEqual({
      allowed: false,
      retryAfterMs: 600,
    });
    expect(redis.tryAcquireLeakyBucket).toHaveBeenCalledWith(
      'dxnet:auto-fast-fcfs:leaky-bucket',
      600,
      2,
    );
  });

  it('marks fast task completed and resets fastFcfsErrorCount after DXNet job completes', async () => {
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
      id: 'fast-task',
      type: 'fcfs_enrichment',
      friendCode: 'friend-a',
      status: 'processing',
      createdAt: new Date('2026-08-18T03:19:58.000Z'),
      updatedAt: new Date('2026-08-18T03:19:58.000Z'),
      metrics: { source: 'fast_fcfs', diffs: [3], dxnetJobId: 'fcfs-job' },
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
      fastFcfsErrorCount: 0,
    });
    expect(updatedTasks[0]).toMatchObject({ status: 'completed' });
    expect(observability.recordJobTimelineEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: 'fcfs-job',
        eventName: 'auto_update_fcfs_completed',
        attrs: expect.objectContaining({ diffCount: 1 }),
      }),
    );
  });

  it('does not update probe state in failFastTask when processing task CAS loses', async () => {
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
      id: 'fast-task',
      type: 'fcfs_enrichment',
      friendCode: 'friend-a',
      status: 'processing',
      metrics: { source: 'fast_fcfs', diffs: [3], failureCount: 0 },
    };

    await (service as any).failFastTask(task, now, 'job aborted', 'fcfs-job');

    expect(withTransaction).toHaveBeenCalledTimes(1);
    expect(updatedTasks).toHaveLength(1);
    expect(updatedStates).toHaveLength(0);
    expect(observability.recordJobTimelineEvent).not.toHaveBeenCalled();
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

    await expect((service as any).reconcileProcessingTasks(now)).resolves.toBe(
      2,
    );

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

  it('skips fast FC/FS and sets DXNet friend-limit cooldown without retrying on cabinet_friend_limit_reached', async () => {
    const { service, queueSelect, jobs, updatedStates, updatedTasks } =
      createHarness();
    const now = new Date('2026-08-18T03:00:00.000Z');
    const task = {
      id: 'fast-task-full',
      type: 'fcfs_enrichment',
      friendCode: 'friend-full',
      status: 'processing',
      createdAt: new Date('2026-08-18T02:58:00.000Z'),
      updatedAt: new Date('2026-08-18T02:58:00.000Z'),
      metrics: {
        source: 'fast_fcfs',
        diffs: [3, 4],
        apDiffs: [3],
        dxnetJobId: 'fast-job-full',
        failureCount: 0,
      },
    };
    queueSelect(autoUpdateTasks, [task]);
    jobs.findById.mockResolvedValueOnce({
      id: 'fast-job-full',
      status: 'failed',
      errorCode: 'cabinet_friend_limit_reached',
      error: 'target friend list full',
    });

    await expect((service as any).reconcileProcessingTasks(now)).resolves.toBe(
      1,
    );

    expect(updatedTasks[0]).toMatchObject({
      status: 'canceled',
      metrics: expect.objectContaining({ outcome: 'skipped_friend_limit' }),
    });
    expect(updatedStates[0]).toMatchObject({
      dxnetFriendBlockedUntil: new Date(now.getTime() + 72 * 60 * 60_000),
      pendingFastFcfsDiffs: [],
      pendingFastApDiffs: [],
      nextFastFcfsAt: null,
      pendingSettledDiffs: [],
      pendingFullUpdateAt: null,
      fastFcfsErrorCount: 0,
      settledErrorCount: 0,
    });
  });
});
