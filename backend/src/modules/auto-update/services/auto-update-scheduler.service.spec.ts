/* eslint-disable complexity, max-lines, max-lines-per-function, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access */
import { PgDialect } from 'drizzle-orm/pg-core';

import {
  autoUpdateProbeStates,
  autoUpdateRuns,
  autoUpdateTasks,
  users as usersTable,
} from '../../../common/pg/schema';
import { DxnetAutoUpdateIneligibleException } from '../../job/dxnet-job.exceptions';
import { AutoUpdateSchedulerService } from './auto-update-scheduler.service';

function createService(overrides?: {
  users?: Record<string, unknown>;
  userSelects?: unknown[][];
  stateSelects?: unknown[][];
  taskSelects?: unknown[][];
  taskUpdateReturning?: unknown[][];
  jobs?: Record<string, unknown>;
  botStatus?: Record<string, unknown>;
  sdgb?: Record<string, unknown>;
  syncService?: Record<string, unknown>;
  activity?: Record<string, unknown>;
  musicService?: Record<string, unknown>;
  timing?: Record<string, unknown>;
}) {
  const timing = {
    concurrency: 4,
    rivalBatchLimit: 480,
    sweepHardTimeoutMs: 600_000,
    mapConcurrency: 2,
    mapBatchLimit: 120,
    fastFcfsEnabled: false,
    settledDiffScopedEnabled: true,
    settledMaxRetries: 3,
    settledFullUpdateDelayMs: 45 * 60 * 1000,
    settledFullUpdateRetryMs: 10 * 60 * 1000,
    settledFullUpdateRetryDelayMs: jest.fn((errorCount: number) => {
      if (errorCount <= 1) {
        return 10 * 60 * 1000;
      }
      if (errorCount === 2) {
        return 30 * 60 * 1000;
      }
      return 2 * 60 * 60 * 1000;
    }),
    settledFullUpdateClaimTimeoutMs: 5 * 60 * 1000,
    priorityForTier: jest.fn(() => 30),
    settledFullUpdateDispatchLimit: jest.fn(() => 0),
    initialRivalProbeAt: jest.fn((_fc: string, now: Date) => now),
    initialMapProbeAt: jest.fn((_fc: string, now: Date) => now),
    ...(overrides?.timing ?? {}),
  };
  const users = {
    getAutoUpdateUsers: jest.fn().mockResolvedValue([]),
    ...(overrides?.users ?? {}),
  };
  const userSelectQueue = [...(overrides?.userSelects ?? [])];
  const stateSelectQueue = [...(overrides?.stateSelects ?? [])];
  const taskSelectQueue = [...(overrides?.taskSelects ?? [])];
  const taskUpdateReturningQueue = [...(overrides?.taskUpdateReturning ?? [])];
  const insertedStates: unknown[] = [];
  const insertedTasks: unknown[] = [];
  const updatedStates: Array<Record<string, unknown>> = [];
  const updatedStateWheres: unknown[] = [];
  const updatedTasks: Array<Record<string, unknown>> = [];
  const updatedRuns: Array<Record<string, unknown>> = [];

  const db = {
    select: jest.fn(() => {
      let table: unknown = null;
      const builder: Record<string, jest.Mock> & PromiseLike<unknown[]> = {
        from: jest.fn((t: unknown) => {
          table = t;
          return builder;
        }),
        where: jest.fn((pred: unknown) => {
          if (table === autoUpdateProbeStates) {
            updatedStateWheres.push(pred);
          }
          return builder;
        }),
        orderBy: jest.fn(() => builder),
        limit: jest.fn(() => builder),
        then: (onfulfilled, onrejected) => {
          let rows: unknown[] = [];
          if (table === autoUpdateProbeStates) {
            rows = stateSelectQueue.shift() ?? [];
          } else if (table === autoUpdateTasks) {
            rows = taskSelectQueue.shift() ?? [];
          } else if (table === usersTable) {
            rows = userSelectQueue.shift() ?? [];
          }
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
          if (table === autoUpdateProbeStates) {
            insertedStates.push(v);
          } else if (table === autoUpdateTasks) {
            insertedTasks.push(v);
          }
          return builder;
        }),
        onConflictDoNothing: jest.fn(() => builder),
        onConflictDoUpdate: jest.fn(() => builder),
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
          } else if (table === autoUpdateRuns) {
            updatedRuns.push(patch);
          }
          return builder;
        }),
        where: jest.fn((pred: unknown) => {
          if (table === autoUpdateProbeStates) {
            updatedStateWheres.push(pred);
          }
          return builder;
        }),
        returning: jest.fn(() => {
          if (table === autoUpdateTasks) {
            const next = taskUpdateReturningQueue.shift();
            return Promise.resolve(next ?? [{ id: 'settled-task' }]);
          }
          return Promise.resolve([]);
        }),
        then: (onfulfilled, onrejected) =>
          Promise.resolve([]).then(onfulfilled, onrejected),
      } as never;
      return builder;
    }),
  };
  const withTransaction = jest.fn(
    async <T>(fn: (tx: typeof db) => Promise<T>): Promise<T> => fn(db),
  );
  const pg = { db, withTransaction };

  const jobs = {
    countActiveUpdateScoreBySource: jest.fn().mockResolvedValue(0),
    create: jest.fn().mockResolvedValue({ jobId: 'recent-job' }),
    getActiveUpdateScoreByFriendCode: jest.fn().mockResolvedValue(null),
    findById: jest.fn().mockResolvedValue(null),
    findLatestSettledFullUpdate: jest.fn().mockResolvedValue(null),
    ...(overrides?.jobs ?? {}),
  };
  const botStatus = {
    pickAvailableCabinetBot: jest.fn().mockResolvedValue({
      friendCode: 'bot-fc',
      cabinetUserId: 123,
    }),
    ...(overrides?.botStatus ?? {}),
  };
  const sdgb = {
    addRival: jest.fn().mockResolvedValue({ returnCode1: 2, returnCode2: 2 }),
    ...(overrides?.sdgb ?? {}),
  };
  const activity = {
    recordActivitySignal: jest.fn().mockResolvedValue(undefined),
    ...(overrides?.activity ?? {}),
  };
  const dailyFullUpdate = {
    run: jest.fn().mockResolvedValue({
      businessDate: null,
      staged: 0,
      reconciled: 0,
      dispatched: 0,
      activeDailyUpdateScores: 0,
      dispatchLimit: 0,
    }),
  };

  const syncService = {
    createFromRivalMusic: jest.fn().mockResolvedValue({
      id: 'sync-1',
      scores: [],
      changedChartCount: 1,
      hasUnresolvedCharts: false,
    }),
    ...(overrides?.syncService ?? {}),
  };
  const proberExports = {
    ensureAutoExportWake: jest.fn().mockResolvedValue(undefined),
  };
  const musicService = {
    findAll: jest.fn().mockResolvedValue([]),
    ...(overrides?.musicService ?? {}),
  };

  return {
    service: new AutoUpdateSchedulerService(
      users as any,
      jobs as any,
      botStatus as any,
      sdgb as any,
      syncService as any,
      proberExports as any,
      pg as any,
      timing as any,
      activity as any,
      dailyFullUpdate as any,
      {} as any,
      undefined,
      undefined,
      musicService as any,
    ),
    timing,
    users,
    pg,
    withTransaction,
    db,
    insertedStates,
    insertedTasks,
    updatedStates,
    updatedStateWheres,
    updatedTasks,
    updatedRuns,
    jobs,
    botStatus,
    sdgb,
    syncService,
    activity,
    dailyFullUpdate,
  };
}

describe('AutoUpdateSchedulerService probe fairness', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('drains the production capacity profile within two minutes at measured latency', async () => {
    const rivalStates = Array.from({ length: 480 }, (_, i) => ({
      friendCode: `r${i}`,
    }));
    const mapStates = Array.from({ length: 240 }, (_, i) => ({
      friendCode: `m${i}`,
    }));
    const { service, timing } = createService({
      stateSelects: [rivalStates, mapStates],
    });
    Object.assign(timing, {
      concurrency: 16,
      mapConcurrency: 8,
      mapBatchLimit: 240,
    });
    const internal = service as any;
    jest.spyOn(internal, 'syncEnabledStates').mockResolvedValue(undefined);
    let activeRival = 0;
    let peakRival = 0;
    let activeMap = 0;
    let peakMap = 0;
    const rival = jest
      .spyOn(internal, 'processRivalProbe')
      .mockImplementation(async () => {
        peakRival = Math.max(peakRival, ++activeRival);
        expect(activeMap).toBe(0);
        await new Promise((resolve) => setTimeout(resolve, 1600));
        activeRival--;
        return { action: 'skipped' };
      });
    const map = jest
      .spyOn(internal, 'processMapProbe')
      .mockImplementation(async () => {
        peakMap = Math.max(peakMap, ++activeMap);
        expect(activeRival).toBe(0);
        await new Promise((resolve) => setTimeout(resolve, 1600));
        activeMap--;
        return { action: 'skipped' };
      });
    const sweep = service.runSweep();
    await jest.advanceTimersByTimeAsync(96_000);
    await expect(sweep).resolves.toMatchObject({ totalUsers: 720, failed: 0 });
    expect(rival).toHaveBeenCalledTimes(480);
    expect(map).toHaveBeenCalledTimes(240);
    expect(peakRival).toBe(16);
    expect(peakMap).toBe(8);
  });

  it('reaches Map and settlement with a full slow Rival backlog', async () => {
    const rivalStates = Array.from({ length: 480 }, (_, i) => ({
      friendCode: `r${i}`,
    }));
    const mapStates = Array.from({ length: 120 }, (_, i) => ({
      friendCode: `m${i}`,
    }));
    const { service, updatedStates, dailyFullUpdate } = createService({
      stateSelects: [rivalStates, mapStates],
    });
    const internal = service as any;
    jest.spyOn(internal, 'syncEnabledStates').mockResolvedValue(undefined);
    const rival = jest
      .spyOn(internal, 'processRivalProbe')
      .mockImplementation(async (state: any) => {
        await new Promise((resolve) => setTimeout(resolve, 10_000));
        return { friendCode: state.friendCode, action: 'skipped' };
      });
    const map = jest
      .spyOn(internal, 'processMapProbe')
      .mockImplementation(async (state: any) => {
        await new Promise((resolve) => setTimeout(resolve, 10_000));
        return { friendCode: state.friendCode, action: 'skipped' };
      });
    const sweep = service.runSweep();
    await jest.advanceTimersByTimeAsync(59_999);
    expect(map).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(60_001);
    const summary = await sweep;
    expect(rival).toHaveBeenCalledTimes(24);
    expect(map).toHaveBeenCalledTimes(12);
    expect(summary.totalUsers).toBe(36);
    expect(summary.skippedNoChange).toBe(36);
    expect(summary.entries).toHaveLength(36);
    expect(dailyFullUpdate.run).toHaveBeenCalledTimes(1);
    expect(updatedStates).toHaveLength(0);
  });

  it('finishes admitted long-running Rival calls before entering Map', async () => {
    const states = Array.from({ length: 10 }, (_, i) => ({
      friendCode: `r${i}`,
    }));
    const { service } = createService({
      stateSelects: [states, [{ friendCode: 'map' }]],
    });
    const internal = service as any;
    jest.spyOn(internal, 'syncEnabledStates').mockResolvedValue(undefined);
    const rival = jest
      .spyOn(internal, 'processRivalProbe')
      .mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 120_000));
        return { action: 'failed' };
      });
    const map = jest
      .spyOn(internal, 'processMapProbe')
      .mockResolvedValue({ action: 'skipped' });
    const sweep = service.runSweep();
    await jest.advanceTimersByTimeAsync(119_999);
    expect(map).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    await expect(sweep).resolves.toMatchObject({ totalUsers: 5, failed: 4 });
    expect(rival).toHaveBeenCalledTimes(4);
    expect(map).toHaveBeenCalledTimes(1);
  });

  it('finalizes failed run rows rather than leaving them running forever', async () => {
    const { service, updatedRuns } = createService();
    const error = new Error('lease hard timeout');
    jest.spyOn(service, 'runSweep').mockRejectedValue(error);
    await expect((service as any).runSweepClaimed()).rejects.toBe(error);
    expect(updatedRuns[0]).toEqual({
      status: 'failed',
      finishedAt: expect.any(Date),
      lastError: error.message,
    });
  });
});

describe('AutoUpdateSchedulerService settled full updates', () => {
  it('creates a full update_score job for due pending settled updates', async () => {
    const { service, updatedStates, jobs } = createService();
    const now = new Date('2026-07-05T07:00:00.000Z');
    const state = {
      friendCode: '634142510810999',
      cabinetUserId: 42,
      lastAutoUpdateActivityAt: new Date('2026-07-05T06:15:00.000Z'),
      pendingFullUpdateAt: new Date('2026-07-05T07:00:00.000Z'),
    };

    const result = await (service as any).processPendingFullUpdate(state, now);

    expect(result).toBe('created');
    expect(jobs.create).toHaveBeenCalledWith(
      expect.objectContaining({
        friendCode: '634142510810999',
        jobType: 'update_score',
        source: 'auto_update',
        diffsToScrape: [0, 1, 2, 3, 4, 10],
        fcfsOnly: true,
        cancelActiveJobs: false,
        context: expect.objectContaining({
          source: 'auto_update_settled_full_update',
          lastActivityAt: '2026-07-05T06:15:00.000Z',
        }),
      }),
    );
    expect(updatedStates[0]).toEqual({
      pendingFullUpdateAt: null,
      pendingSettledDiffs: [],
      schedulerVersion: 'rival-first-v1',
    });
  });

  it('tracks an active full update until it completes', async () => {
    const { service, updatedStates, jobs } = createService({
      jobs: {
        getActiveUpdateScoreByFriendCode: jest.fn().mockResolvedValue({
          id: 'active-job',
          jobType: 'update_score',
          musicIds: null,
        }),
      },
    });
    const now = new Date('2026-07-05T07:00:00.000Z');

    const result = await (service as any).processPendingFullUpdate(
      {
        friendCode: '634142510810999',
        cabinetUserId: 42,
        pendingFullUpdateAt: new Date('2026-07-05T07:00:00.000Z'),
      },
      now,
    );

    expect(result).toBe('coveredByActive');
    expect(jobs.create).not.toHaveBeenCalled();
    expect(updatedStates[0]).toEqual({
      pendingFullUpdateAt: null,
      pendingSettledDiffs: [],
      schedulerVersion: 'rival-first-v1',
    });
  });

  it('keeps settled work pending while a targeted update is active', async () => {
    const { service, updatedStates, insertedTasks, jobs } = createService({
      jobs: {
        getActiveUpdateScoreByFriendCode: jest.fn().mockResolvedValue({
          id: 'targeted-job',
          jobType: 'update_score',
          musicIds: ['17_3'],
        }),
      },
    });

    await expect(
      (service as any).processPendingFullUpdate(
        {
          friendCode: '634142510810999',
          cabinetUserId: 42,
          pendingFullUpdateAt: new Date('2026-07-05T07:00:00.000Z'),
        },
        new Date('2026-07-05T07:00:00.000Z'),
      ),
    ).resolves.toBe('deferred');
    expect(jobs.create).not.toHaveBeenCalled();
    expect(insertedTasks).toHaveLength(0);
    expect(updatedStates).toHaveLength(0);
  });

  it('keeps settled work pending while a partial-difficulty update is active', async () => {
    const { service, jobs, insertedTasks } = createService({
      jobs: {
        getActiveUpdateScoreByFriendCode: jest.fn().mockResolvedValue({
          id: 'partial-diff-job',
          jobType: 'update_score',
          musicIds: null,
          diffsToScrape: [2, 3, 4, 10],
        }),
      },
    });

    await expect(
      (service as any).processPendingFullUpdate(
        {
          friendCode: '634142510810999',
          cabinetUserId: 42,
          pendingFullUpdateAt: new Date('2026-07-05T07:00:00.000Z'),
        },
        new Date('2026-07-05T07:00:00.000Z'),
      ),
    ).resolves.toBe('deferred');
    expect(jobs.create).not.toHaveBeenCalled();
    expect(insertedTasks).toHaveLength(0);
  });

  it('restores settled pending state when the tracked full job fails', async () => {
    const now = new Date('2026-07-05T07:20:00.000Z');
    const task = {
      id: 'settled-task',
      type: 'settled_full_update',
      friendCode: '634142510810999',
      status: 'processing',
      createdAt: new Date('2026-07-05T07:00:00.000Z'),
      updatedAt: new Date('2026-07-05T07:00:00.000Z'),
      metrics: { jobId: 'full-job' },
    };
    const { service, updatedStates, updatedTasks, jobs } = createService({
      taskSelects: [[task]],
      jobs: {
        findById: jest.fn().mockResolvedValue({
          id: 'full-job',
          status: 'failed',
          error: 'job aborted',
        }),
      },
    });

    await expect(
      (service as any).reconcileSettledFullUpdateTasks(now),
    ).resolves.toBe(1);
    expect(updatedStates[0]).toEqual({
      pendingFullUpdateAt: new Date('2026-07-05T07:30:00.000Z'),
      settledErrorCount: 1,
      schedulerVersion: 'rival-first-v1',
    });
    expect(updatedTasks[0]).toMatchObject({
      status: 'failed',
      lastError: 'job aborted',
    });
    expect(jobs.findById).toHaveBeenCalledWith('full-job');
  });

  it('skips settled probe-state retry update when task CAS affects 0 rows inside transaction (C-R2-12)', async () => {
    const now = new Date('2026-07-05T07:20:00.000Z');
    const task = {
      id: 'settled-task',
      type: 'settled_full_update',
      friendCode: '634142510810999',
      status: 'processing',
      metrics: { jobId: 'full-job' },
    };
    const { service, withTransaction, updatedStates, updatedTasks } =
      createService({
        taskUpdateReturning: [[]],
      });

    await (service as any).failSettledFullUpdateTask(task, now, 'boom', 'j1');

    expect(withTransaction).toHaveBeenCalledTimes(1);
    expect(updatedTasks).toHaveLength(1);
    expect(updatedStates).toHaveLength(0);
  });

  it('passes ownerUserId and still advances lastRivalHash when sync reports hasUnresolvedCharts so deleted SEGA songs do not pin users in hot tier', async () => {
    const getRivalHash = jest.fn().mockResolvedValue({
      unchanged: false,
      hash: 'hash-new',
      music: [{ musicId: 99999 }],
      musicCount: 1,
    });
    const createFromRivalMusic = jest.fn().mockResolvedValue({
      id: 'sync-1',
      scores: [{}],
      changedChartCount: 1,
      hasUnresolvedCharts: true,
    });
    const { service, timing, updatedStates } = createService({
      userSelects: [
        [
          {
            id: 'owner-user-1',
            cabinetUserId: 10330503,
            autoUpdate: true,
          },
        ],
      ],
      sdgb: { getRivalHash },
      syncService: { createFromRivalMusic },
    });
    (timing as any).rivalTimeoutMs = 15_000;
    (timing as any).nextProbeAt = jest.fn(
      () => new Date('2026-07-05T07:30:00.000Z'),
    );

    await (service as any).processRivalProbe({
      friendCode: '123456789012345',
      cabinetUserId: 10330503,
      tier: 'warm',
      lastRivalHash: 'hash-old',
    });

    expect(createFromRivalMusic).toHaveBeenCalledWith(
      expect.objectContaining({
        friendCode: '123456789012345',
        ownerUserId: 'owner-user-1',
      }),
      { ownerUserId: 'owner-user-1' },
    );
    expect(updatedStates[0]).toMatchObject({
      lastRivalHash: 'hash-new',
      lastObservedRivalHash: 'hash-new',
    });
  });

  it('forwards prevHash and skips score persistence on unchanged rival probe', async () => {
    const getRivalHash = jest.fn().mockResolvedValue({
      unchanged: true,
      hash: 'hash-existing',
      music: [],
      musicCount: 1446,
    });
    const { service, timing, updatedStates, updatedTasks } = createService({
      userSelects: [
        [
          {
            id: 'owner-user-2',
            cabinetUserId: 10330503,
            autoUpdate: true,
          },
        ],
      ],
      sdgb: { getRivalHash },
    });
    (timing as any).rivalTimeoutMs = 15_000;
    (timing as any).decayTier = jest.fn(() => 'warm');
    (timing as any).nextProbeAt = jest.fn(
      () => new Date('2026-07-05T07:30:00.000Z'),
    );

    const res = await (service as any).processRivalProbe({
      friendCode: '123456789012345',
      cabinetUserId: 10330503,
      tier: 'warm',
      lastRivalHash: 'hash-existing',
    });

    expect(getRivalHash).toHaveBeenCalledWith(
      { cabinetUserId: 10330503 },
      expect.objectContaining({ prevHash: 'hash-existing' }),
    );
    expect(res).toMatchObject({ action: 'skipped', message: 'hash unchanged' });
    expect(updatedStates[0]).toMatchObject({
      tier: 'warm',
      rivalErrorCount: 0,
    });
    expect(updatedTasks[0]).toMatchObject({
      status: 'completed',
      metrics: expect.objectContaining({
        hashChanged: false,
        musicCount: 1446,
      }),
    });
  });

  it('forwards prevFingerprint and skips map delta on unchanged map probe', async () => {
    const getUserMap = jest.fn().mockResolvedValue({
      unchanged: true,
      fingerprint: 'fp-existing',
      distanceSum: 451208171,
      maps: [],
      mapCount: 173,
    });
    const { service, timing, updatedStates, activity } = createService({
      sdgb: { getUserMap },
    });
    (timing as any).mapTimeoutMs = 15_000;
    (timing as any).decayTier = jest.fn(() => 'warm');
    (timing as any).nextMapProbeAt = jest.fn(
      () => new Date('2026-07-05T08:00:00.000Z'),
    );

    const res = await (service as any).processMapProbe({
      friendCode: '123456789012345',
      cabinetUserId: 10330503,
      tier: 'warm',
      mapFingerprint: 'fp-existing',
      mapDistanceSum: 451208171,
    });

    expect(getUserMap).toHaveBeenCalledWith(
      { cabinetUserId: 10330503 },
      expect.objectContaining({ prevFingerprint: 'fp-existing' }),
    );
    expect(res).toMatchObject({ action: 'skipped', message: 'map unchanged' });
    expect(activity.recordActivitySignal).not.toHaveBeenCalled();
    expect(updatedStates[0]).toMatchObject({
      mapFingerprint: 'fp-existing',
      mapDistanceSum: 451208171,
      mapErrorCount: 0,
    });
  });

  it('skips remote getRivalHash and disables probe state when owner is missing, opted-out, or rebound (B-R3-03)', async () => {
    const getRivalHash = jest.fn();
    const createFromRivalMusic = jest.fn();
    const { service, timing, updatedStates, updatedTasks } = createService({
      userSelects: [
        [],
        [{ id: 'u2', cabinetUserId: 10330503, autoUpdate: false }],
        [{ id: 'u3', cabinetUserId: 99999999, autoUpdate: true }],
      ],
      sdgb: { getRivalHash },
      syncService: { createFromRivalMusic },
    });
    (timing as any).rivalTimeoutMs = 15_000;

    for (const fc of ['fc-missing', 'fc-opted-out', 'fc-rebound']) {
      const res = await (service as any).processRivalProbe({
        friendCode: fc,
        cabinetUserId: 10330503,
        tier: 'warm',
        lastRivalHash: 'hash-old',
      });
      expect(res.action).toBe('skipped');
    }

    expect(getRivalHash).not.toHaveBeenCalled();
    expect(createFromRivalMusic).not.toHaveBeenCalled();
    expect(updatedTasks).toHaveLength(3);
    expect(updatedTasks.every((t) => t.status === 'canceled')).toBe(true);
    expect(updatedStates).toHaveLength(3);
    expect(updatedStates.every((s) => s.enabled === false)).toBe(true);
  });

  it('cancels settled full update without retry when jobs.create throws DxnetAutoUpdateIneligibleException (C-R3-07)', async () => {
    const { service, jobs, updatedTasks, updatedStates } = createService({
      jobs: {
        create: jest
          .fn()
          .mockRejectedValueOnce(new DxnetAutoUpdateIneligibleException()),
      },
    });
    const now = new Date('2026-07-05T07:00:00.000Z');
    const state = {
      friendCode: '634142510810999',
      cabinetUserId: 42,
      pendingFullUpdateAt: new Date('2026-07-05T07:00:00.000Z'),
    };

    await expect(
      (service as any).processPendingFullUpdate(state, now),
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
      pendingFullUpdateAt: null,
    });
  });

  it('allows failSettledFullUpdateTask to reschedule when pendingFullUpdateAt matches claimed timestamp and never overwrites newer activity deadlines (C-R3-08, C-R4-03)', async () => {
    const now = new Date('2026-07-05T07:00:00.000Z');
    const claimedDue = new Date('2026-07-05T07:00:00.000Z');
    const { service, updatedStates, updatedStateWheres } = createService({
      taskSelects: [
        [
          {
            id: 'settled-stale-1',
            type: 'settled_full_update',
            friendCode: '634142510810999',
            status: 'processing',
            createdAt: new Date('2026-07-05T06:50:00.000Z'),
            updatedAt: new Date('2026-07-05T06:50:00.000Z'),
            metrics: { pendingFullUpdateAt: claimedDue.toISOString() },
          },
        ],
      ],
    });

    await expect(
      (service as any).reconcileSettledFullUpdateTasks(now),
    ).resolves.toBe(1);

    expect(updatedStates[0]).toEqual({
      pendingFullUpdateAt: new Date('2026-07-05T07:10:00.000Z'),
      settledErrorCount: 1,
      schedulerVersion: 'rival-first-v1',
    });
    const whereQuery = new PgDialect().sqlToQuery(
      updatedStateWheres[0] as never,
    );
    expect(whereQuery.sql).toContain(
      '"auto_update_probe_states"."pending_full_update_at" =',
    );
    expect(whereQuery.sql).not.toContain(
      '"auto_update_probe_states"."pending_full_update_at" >',
    );
    expect(whereQuery.params).toContain(claimedDue.toISOString());
  });

  it('atomically persists lastObservedRivalHash, settled activity deadline, and task completion in one transaction and suppresses duplicate signals on unresolved replay (C-R3-09, C-R4-04)', async () => {
    const getRivalHash = jest.fn().mockResolvedValue({
      unchanged: false,
      hash: 'hash-unresolved',
      music: [{ musicId: 99999 }],
      musicCount: 1,
    });
    const createFromRivalMusic = jest
      .fn()
      .mockResolvedValueOnce({
        id: 'sync-1',
        scores: [{}],
        changedChartCount: 0,
        hasUnresolvedCharts: true,
      })
      .mockResolvedValueOnce({
        id: 'sync-1',
        scores: [{}],
        changedChartCount: 0,
        hasUnresolvedCharts: true,
      });
    const {
      service,
      timing,
      withTransaction,
      updatedStates,
      updatedTasks,
      activity,
    } = createService({
      userSelects: [
        [{ id: 'owner-1', cabinetUserId: 10330503, autoUpdate: true }],
        [{ id: 'owner-1', cabinetUserId: 10330503, autoUpdate: true }],
      ],
      sdgb: { getRivalHash },
      syncService: { createFromRivalMusic },
    });
    (timing as any).rivalTimeoutMs = 15_000;
    (timing as any).nextProbeAt = jest.fn(
      () => new Date('2026-07-05T07:30:00.000Z'),
    );

    // First observation of hash-unresolved: atomically commits lastRivalHash + observed hash + settled deadline + task completion.
    await (service as any).processRivalProbe({
      friendCode: '123456789012345',
      cabinetUserId: 10330503,
      tier: 'warm',
      lastRivalHash: 'hash-old',
      lastObservedRivalHash: 'hash-old',
    });
    expect(withTransaction).toHaveBeenCalledTimes(1);
    expect(updatedStates[0]).toMatchObject({
      lastRivalHash: 'hash-unresolved',
      lastObservedRivalHash: 'hash-unresolved',
      lastScoreChangedAt: expect.any(Date),
      lastAutoUpdateActivityAt: expect.any(Date),
      pendingFullUpdateAt: expect.any(Date),
    });
    expect(updatedTasks[0]).toMatchObject({ status: 'completed' });
    expect(activity.recordActivitySignal).not.toHaveBeenCalled();

    // Subsequent replay of the same observed hash with 0 changed charts (e.g. legacy stuck state): advances lastRivalHash and does NOT bump activity or settled deadline.
    await (service as any).processRivalProbe({
      friendCode: '123456789012345',
      cabinetUserId: 10330503,
      tier: 'hot',
      lastRivalHash: 'hash-old',
      lastObservedRivalHash: 'hash-unresolved',
    });
    expect(withTransaction).toHaveBeenCalledTimes(2);
    expect(updatedStates[1]).toMatchObject({
      lastRivalHash: 'hash-unresolved',
      lastObservedRivalHash: 'hash-unresolved',
    });
    expect(updatedStates[1]).not.toHaveProperty('lastScoreChangedAt');
    expect(updatedStates[1]).not.toHaveProperty('lastAutoUpdateActivityAt');
    expect(updatedStates[1]).not.toHaveProperty('pendingFullUpdateAt');
    expect(activity.recordActivitySignal).not.toHaveBeenCalled();
  });
});

describe('AutoUpdateSchedulerService.syncEnabledStates', () => {
  it('performs zero writes in steady state when enabled states already match', async () => {
    const now = new Date('2026-07-05T07:00:00.000Z');
    const { service, insertedStates, updatedStates } = createService({
      users: {
        getAutoUpdateUsers: jest.fn().mockResolvedValue([
          { friendCode: 'fc-1', cabinetUserId: 101 },
          { friendCode: 'fc-2', cabinetUserId: 102 },
        ]),
      },
      stateSelects: [
        [
          {
            friendCode: 'fc-1',
            cabinetUserId: 101,
            enabled: true,
            schedulerVersion: 'rival-first-v1',
          },
          {
            friendCode: 'fc-2',
            cabinetUserId: 102,
            enabled: true,
            schedulerVersion: 'rival-first-v1',
          },
          {
            friendCode: 'fc-disabled',
            cabinetUserId: 103,
            enabled: false,
            schedulerVersion: 'rival-first-v1',
          },
        ],
      ],
    });

    await (service as any).syncEnabledStates(now);

    expect(insertedStates).toHaveLength(0);
    expect(updatedStates).toHaveLength(0);
  });

  it('upserts only new, re-enabled, rebound, or version-drifted users and disables removed users', async () => {
    const now = new Date('2026-07-05T07:00:00.000Z');
    const { service, insertedStates, updatedStates } = createService({
      users: {
        getAutoUpdateUsers: jest.fn().mockResolvedValue([
          { friendCode: 'unchanged', cabinetUserId: 1 },
          { friendCode: 'brand-new', cabinetUserId: 2 },
          { friendCode: 're-enabled', cabinetUserId: 3 },
          { friendCode: 'rebound-qr', cabinetUserId: 44 },
          { friendCode: 'old-version', cabinetUserId: 5 },
        ]),
      },
      stateSelects: [
        [
          {
            friendCode: 'unchanged',
            cabinetUserId: 1,
            enabled: true,
            schedulerVersion: 'rival-first-v1',
          },
          {
            friendCode: 're-enabled',
            cabinetUserId: 3,
            enabled: false,
            schedulerVersion: 'rival-first-v1',
          },
          {
            friendCode: 'rebound-qr',
            cabinetUserId: 4,
            enabled: true,
            schedulerVersion: 'rival-first-v1',
          },
          {
            friendCode: 'old-version',
            cabinetUserId: 5,
            enabled: true,
            schedulerVersion: 'legacy-v0',
          },
          {
            friendCode: 'deleted-or-disabled',
            cabinetUserId: 6,
            enabled: true,
            schedulerVersion: 'rival-first-v1',
          },
          {
            friendCode: 'already-disabled',
            cabinetUserId: 7,
            enabled: false,
            schedulerVersion: 'rival-first-v1',
          },
        ],
      ],
    });

    await (service as any).syncEnabledStates(now);

    expect(insertedStates).toHaveLength(1);
    const rows = insertedStates[0] as Array<Record<string, unknown>>;
    expect(rows.map((r) => r.friendCode)).toEqual([
      'brand-new',
      're-enabled',
      'rebound-qr',
      'old-version',
    ]);
    for (const row of rows) {
      expect(row).toMatchObject({
        enabled: true,
        schedulerVersion: 'rival-first-v1',
        tier: 'cold',
        lastRivalHash: null,
        nextRivalProbeAt: now,
        nextMapProbeAt: now,
      });
    }
    expect(rows[2].cabinetUserId).toBe(44);

    expect(updatedStates).toHaveLength(1);
    expect(updatedStates[0]).toEqual({ enabled: false });
  });
});

describe('AutoUpdateSchedulerService Scheme C & settled retry cap', () => {
  it('routes potential AP / high-prob FC diffs to fast lane and low-prob diffs to settled lane when fastFcfsEnabled is true', async () => {
    const getRivalHash = jest.fn().mockResolvedValue({
      unchanged: false,
      hash: 'hash-scheme-c',
      music: [{ musicId: 100 }],
      musicCount: 1,
    });
    const createFromRivalMusic = jest.fn().mockResolvedValue({
      id: 'sync-c',
      scores: [{}],
      changedChartCount: 2,
      hasUnresolvedCharts: false,
      changes: [
        {
          musicId: '100',
          chartIndex: 3,
          type: 'dx',
          before: { fc: null },
          after: { score: '100.8000%' },
          changedFields: ['score'],
          achievementDelta: 0.5,
          dxScoreDelta: null,
          ratingDelta: null,
          fcRankDelta: null,
          fsRankDelta: null,
        },
        {
          musicId: '100',
          chartIndex: 4,
          type: 'dx',
          before: { fc: null },
          after: { score: '97.0000%' },
          changedFields: ['score'],
          achievementDelta: 1.0,
          dxScoreDelta: null,
          ratingDelta: null,
          fcRankDelta: null,
          fsRankDelta: null,
        },
      ],
    });
    const { service, timing, updatedStates } = createService({
      timing: { fastFcfsEnabled: true },
      userSelects: [[{ id: 'owner-c', cabinetUserId: 42, autoUpdate: true }]],
      sdgb: { getRivalHash },
      syncService: { createFromRivalMusic },
      musicService: {
        findAll: jest.fn().mockResolvedValue([
          {
            id: '100',
            type: 'dx',
            charts: [
              { notes: [1000, 0, 0, 0, 0] },
              { notes: [1000, 0, 0, 0, 0] },
              { notes: [1000, 0, 0, 0, 0] },
              { notes: [1000, 0, 0, 0, 0] },
              { notes: [1000, 0, 0, 0, 0] },
            ],
          },
        ]),
      },
    });
    (timing as any).rivalTimeoutMs = 15_000;
    (timing as any).nextProbeAt = jest.fn(
      () => new Date('2026-07-05T07:30:00.000Z'),
    );

    await (service as any).processRivalProbe({
      friendCode: 'fc-scheme-c',
      cabinetUserId: 42,
      tier: 'warm',
      lastRivalHash: 'hash-old',
      lastObservedRivalHash: 'hash-old',
    });

    const patch = updatedStates[0];
    expect(patch).toMatchObject({
      fastFcfsErrorCount: 0,
      settledErrorCount: 0,
      pendingFullUpdateAt: expect.any(Date),
    });
    const dialect = new PgDialect();
    expect(
      dialect.sqlToQuery(patch.pendingFastFcfsDiffs as never).params,
    ).toEqual([3]);
    expect(
      dialect.sqlToQuery(patch.pendingFastApDiffs as never).params,
    ).toEqual([3]);
    expect(
      dialect.sqlToQuery(patch.pendingSettledDiffs as never).params,
    ).toEqual([3, 4]);
  });

  it('uses diff-scoped diffsToScrape and coversDiffs in processPendingFullUpdate', async () => {
    const { service, jobs } = createService({
      jobs: {
        getActiveUpdateScoreByFriendCode: jest.fn().mockResolvedValue({
          id: 'partial-cover-job',
          jobType: 'update_score',
          musicIds: null,
          diffsToScrape: [2, 3, 4],
        }),
      },
    });

    await expect(
      (service as any).processPendingFullUpdate(
        {
          friendCode: 'fc-diff-scoped',
          cabinetUserId: 42,
          pendingFullUpdateAt: new Date('2026-07-05T07:00:00.000Z'),
          pendingSettledDiffs: [3, 4],
          settledErrorCount: 0,
        },
        new Date('2026-07-05T07:00:00.000Z'),
      ),
    ).resolves.toBe('coveredByActive');
    expect(jobs.create).not.toHaveBeenCalled();

    jobs.getActiveUpdateScoreByFriendCode.mockResolvedValueOnce(null);
    await expect(
      (service as any).processPendingFullUpdate(
        {
          friendCode: 'fc-diff-scoped',
          cabinetUserId: 42,
          pendingFullUpdateAt: new Date('2026-07-05T07:00:00.000Z'),
          pendingSettledDiffs: [3, 4],
          settledErrorCount: 0,
        },
        new Date('2026-07-05T07:00:00.000Z'),
      ),
    ).resolves.toBe('created');
    expect(jobs.create).toHaveBeenCalledWith(
      expect.objectContaining({
        diffsToScrape: [3, 4],
        fcfsOnly: true,
      }),
    );
  });

  it('applies exponential retry backoff and stops infinite retrying after settledMaxRetries (3)', async () => {
    const now = new Date('2026-07-05T08:00:00.000Z');
    const { service, updatedStates, updatedTasks } = createService();

    // Failure 1 -> retry in 10m and restore diffs
    await (service as any).failSettledFullUpdateTask(
      {
        id: 't1',
        friendCode: 'fc-loop',
        metrics: { diffs: [3], errorCount: 0 },
      },
      now,
      'dxnet timeout',
      'j1',
    );
    expect(updatedStates[0]).toMatchObject({
      pendingFullUpdateAt: new Date('2026-07-05T08:10:00.000Z'),
      settledErrorCount: 1,
    });
    expect(updatedStates[0]).toHaveProperty('pendingSettledDiffs');
    expect(updatedTasks[0]).toMatchObject({
      metrics: expect.objectContaining({
        errorCount: 1,
        outcome: 'retry_scheduled',
      }),
    });

    // Failure 2 -> retry in 30m
    await (service as any).failSettledFullUpdateTask(
      {
        id: 't2',
        friendCode: 'fc-loop',
        metrics: { diffs: [3], errorCount: 1 },
      },
      now,
      'dxnet timeout',
      'j2',
    );
    expect(updatedStates[1]).toMatchObject({
      pendingFullUpdateAt: new Date('2026-07-05T08:30:00.000Z'),
      settledErrorCount: 2,
    });

    // Failure 3 (>= maxRetries=3) -> clear pendingFullUpdateAt and pendingSettledDiffs
    await (service as any).failSettledFullUpdateTask(
      {
        id: 't3',
        friendCode: 'fc-loop',
        metrics: { diffs: [3], errorCount: 2 },
      },
      now,
      'dxnet timeout',
      'j3',
    );
    expect(updatedStates[2]).toEqual({
      pendingFullUpdateAt: null,
      pendingSettledDiffs: [],
      settledErrorCount: 3,
      schedulerVersion: 'rival-first-v1',
    });
    expect(updatedTasks[2]).toMatchObject({
      metrics: expect.objectContaining({
        errorCount: 3,
        outcome: 'max_retries_exhausted',
      }),
    });
  });

  it('resets settledErrorCount to 0 when settled job completes', async () => {
    const now = new Date('2026-07-05T08:00:00.000Z');
    const task = {
      id: 'settled-ok',
      type: 'settled_full_update',
      friendCode: 'fc-ok',
      status: 'processing',
      metrics: { jobId: 'job-ok', errorCount: 2 },
    };
    const { service, updatedStates, updatedTasks } = createService({
      taskSelects: [[task]],
      jobs: {
        findById: jest.fn().mockResolvedValue({
          id: 'job-ok',
          status: 'completed',
        }),
      },
    });

    await expect(
      (service as any).reconcileSettledFullUpdateTasks(now),
    ).resolves.toBe(1);
    expect(updatedTasks[0]).toMatchObject({ status: 'completed' });
    expect(updatedStates[0]).toMatchObject({ settledErrorCount: 0 });
  });

  it('skips settled full update and arms cooldown without retrying on cabinet_friend_limit_reached', async () => {
    const now = new Date('2026-07-05T08:00:00.000Z');
    const task = {
      id: 'settled-full-limit',
      type: 'settled_full_update',
      friendCode: 'fc-full',
      status: 'processing',
      metrics: { jobId: 'job-full', errorCount: 0, diffs: [3] },
    };
    const { service, updatedStates, updatedTasks } = createService({
      taskSelects: [[task]],
      jobs: {
        findById: jest.fn().mockResolvedValue({
          id: 'job-full',
          status: 'failed',
          errorCode: 'cabinet_friend_limit_reached',
          error: 'target friend list full',
        }),
      },
    });

    await expect(
      (service as any).reconcileSettledFullUpdateTasks(now),
    ).resolves.toBe(1);
    expect(updatedTasks[0]).toMatchObject({
      status: 'canceled',
      runAt: null,
      metrics: expect.objectContaining({ outcome: 'skipped_friend_limit' }),
    });
    expect(updatedStates[0]).toMatchObject({
      dxnetFriendBlockedUntil: new Date(now.getTime() + 72 * 60 * 60_000),
      pendingFullUpdateAt: null,
      pendingSettledDiffs: [],
      settledErrorCount: 0,
      pendingFastFcfsDiffs: [],
      pendingFastApDiffs: [],
      nextFastFcfsAt: null,
      fastFcfsErrorCount: 0,
    });
  });
});
