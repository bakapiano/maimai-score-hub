/* eslint-disable max-lines-per-function, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access */
import { AutoUpdateSchedulerService } from './auto-update-scheduler.service';

function queryResult<T>(value: T) {
  const query: Record<string, jest.Mock> = {};
  query.select = jest.fn(() => query);
  query.sort = jest.fn(() => query);
  query.limit = jest.fn(() => query);
  query.lean = jest.fn(() => query);
  query.exec = jest.fn().mockResolvedValue(value);
  return query;
}

function createService(overrides?: {
  users?: Record<string, unknown>;
  stateModel?: Record<string, unknown>;
  taskModel?: Record<string, unknown>;
  jobs?: Record<string, unknown>;
  botStatus?: Record<string, unknown>;
  sdgb?: Record<string, unknown>;
  activity?: Record<string, unknown>;
}) {
  const timing = {
    concurrency: 4,
    rivalBatchLimit: 480,
    sweepHardTimeoutMs: 600_000,
    mapConcurrency: 2,
    mapBatchLimit: 120,
    settledFullUpdateRetryMs: 10 * 60 * 1000,
    settledFullUpdateClaimTimeoutMs: 5 * 60 * 1000,
    priorityForTier: jest.fn(() => 30),
    settledFullUpdateDispatchLimit: jest.fn(() => 0),
    initialRivalProbeAt: jest.fn((_fc: string, now: Date) => now),
    initialMapProbeAt: jest.fn((_fc: string, now: Date) => now),
  };
  const users = {
    getAutoUpdateUsers: jest.fn().mockResolvedValue([]),
    ...(overrides?.users ?? {}),
  };
  const stateModel = {
    find: jest.fn(() => queryResult([])),
    bulkWrite: jest.fn().mockResolvedValue({}),
    updateMany: jest.fn().mockResolvedValue({ modifiedCount: 0 }),
    updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
    ...(overrides?.stateModel ?? {}),
  };
  const taskModel = {
    find: jest.fn(() => queryResult([])),
    create: jest.fn().mockResolvedValue({}),
    updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
    ...(overrides?.taskModel ?? {}),
  };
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
  const fcfsWindow = {
    run: jest.fn().mockResolvedValue({
      windowKey: '2026-07-05T06:00',
      changedUsers: 0,
      reconciled: 0,
      due: 0,
      dispatched: 0,
      deferred: 0,
      failed: 0,
    }),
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

  const runsModel = {
    findOneAndUpdate: jest.fn().mockResolvedValue(null),
    updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
  };
  return {
    service: new AutoUpdateSchedulerService(
      users as any,
      jobs as any,
      botStatus as any,
      sdgb as any,
      {} as any,
      {} as any,
      stateModel as any,
      taskModel as any,
      runsModel as any,
      timing as any,
      activity as any,
      fcfsWindow as any,
      dailyFullUpdate as any,
      {} as any,
    ),
    timing,
    users,
    stateModel,
    taskModel,
    jobs,
    botStatus,
    sdgb,
    activity,
    fcfsWindow,
    dailyFullUpdate,
    runsModel,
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
    const find = jest
      .fn()
      .mockImplementationOnce(() => queryResult(rivalStates))
      .mockImplementationOnce(() => queryResult(mapStates));
    const { service, timing, fcfsWindow } = createService({
      stateModel: { find },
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
    expect(fcfsWindow.run).toHaveBeenCalledTimes(1);
  });

  it('reaches Map and settlement with a full slow Rival backlog', async () => {
    const rivalStates = Array.from({ length: 480 }, (_, i) => ({
      friendCode: `r${i}`,
    }));
    const mapStates = Array.from({ length: 120 }, (_, i) => ({
      friendCode: `m${i}`,
    }));
    const find = jest
      .fn()
      .mockImplementationOnce(() => queryResult(rivalStates))
      .mockImplementationOnce(() => queryResult(mapStates));
    const { service, stateModel, fcfsWindow, dailyFullUpdate } = createService({
      stateModel: { find },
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
    expect(fcfsWindow.run).toHaveBeenCalledTimes(1);
    expect(dailyFullUpdate.run).toHaveBeenCalledTimes(1);
    // Admission does not advance dates or create tasks for deferred users.
    expect(stateModel.updateOne).not.toHaveBeenCalled();
  });

  it('finishes admitted long-running Rival calls before entering Map', async () => {
    const states = Array.from({ length: 10 }, (_, i) => ({
      friendCode: `r${i}`,
    }));
    const find = jest
      .fn()
      .mockImplementationOnce(() => queryResult(states))
      .mockImplementationOnce(() => queryResult([{ friendCode: 'map' }]));
    const { service } = createService({ stateModel: { find } });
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
    const { service, runsModel } = createService();
    const error = new Error('lease hard timeout');
    jest.spyOn(service, 'runSweep').mockRejectedValue(error);
    await expect((service as any).runSweepClaimed()).rejects.toBe(error);
    expect(runsModel.updateOne).toHaveBeenCalledWith(expect.any(Object), {
      $set: {
        status: 'failed',
        finishedAt: expect.any(Date),
        lastError: error.message,
      },
    });
  });
});

describe('AutoUpdateSchedulerService settled full updates', () => {
  it('creates a full update_score job for due pending settled updates', async () => {
    const { service, stateModel, jobs } = createService();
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
    expect(stateModel.updateOne).toHaveBeenCalledWith(
      {
        friendCode: '634142510810999',
        pendingFullUpdateAt: new Date('2026-07-05T07:00:00.000Z'),
      },
      {
        $set: {
          pendingFullUpdateAt: null,
          schedulerVersion: 'rival-first-v1',
        },
      },
    );
  });

  it('tracks an active full update until it completes', async () => {
    const { service, stateModel, jobs } = createService({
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
    expect(stateModel.updateOne).toHaveBeenCalledWith(
      {
        friendCode: '634142510810999',
        pendingFullUpdateAt: new Date('2026-07-05T07:00:00.000Z'),
      },
      {
        $set: {
          pendingFullUpdateAt: null,
          schedulerVersion: 'rival-first-v1',
        },
      },
    );
  });

  it('keeps settled work pending while a targeted update is active', async () => {
    const { service, stateModel, jobs, taskModel } = createService({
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
    expect(taskModel.create).not.toHaveBeenCalled();
    expect(stateModel.updateOne).not.toHaveBeenCalled();
  });

  it('keeps settled work pending while a partial-difficulty update is active', async () => {
    const { service, jobs, taskModel } = createService({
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
    expect(taskModel.create).not.toHaveBeenCalled();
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
    const taskModel = {
      find: jest.fn(() => queryResult([task])),
      create: jest.fn().mockResolvedValue({}),
      updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
    };
    const { service, stateModel, jobs } = createService({
      taskModel,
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
    expect(stateModel.updateOne).toHaveBeenCalledWith(
      expect.objectContaining({ friendCode: '634142510810999' }),
      {
        $set: {
          pendingFullUpdateAt: new Date('2026-07-05T07:30:00.000Z'),
          schedulerVersion: 'rival-first-v1',
        },
      },
    );
    expect(taskModel.updateOne).toHaveBeenCalledWith(
      { id: 'settled-task', status: 'processing' },
      expect.objectContaining({
        $set: expect.objectContaining({
          status: 'failed',
          lastError: 'job aborted',
        }),
      }),
    );
    expect(jobs.findById).toHaveBeenCalledWith('full-job');
  });

  it('forwards prevHash and skips score persistence on unchanged rival probe', async () => {
    const getRivalHash = jest.fn().mockResolvedValue({
      unchanged: true,
      hash: 'hash-existing',
      music: [],
      musicCount: 1446,
    });
    const { service, timing, stateModel, taskModel } = createService({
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
    expect(stateModel.updateOne).toHaveBeenCalledWith(
      { friendCode: '123456789012345' },
      expect.objectContaining({
        $set: expect.objectContaining({ tier: 'warm', rivalErrorCount: 0 }),
      }),
    );
    expect(taskModel.updateOne).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        $set: expect.objectContaining({
          status: 'completed',
          metrics: expect.objectContaining({
            hashChanged: false,
            musicCount: 1446,
          }),
        }),
      }),
    );
  });

  it('forwards prevFingerprint and skips map delta on unchanged map probe', async () => {
    const getUserMap = jest.fn().mockResolvedValue({
      unchanged: true,
      fingerprint: 'fp-existing',
      distanceSum: 451208171,
      maps: [],
      mapCount: 173,
    });
    const { service, timing, stateModel, activity } = createService({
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
    expect(stateModel.updateOne).toHaveBeenCalledWith(
      { friendCode: '123456789012345' },
      expect.objectContaining({
        $set: expect.objectContaining({
          mapFingerprint: 'fp-existing',
          mapDistanceSum: 451208171,
          mapErrorCount: 0,
        }),
      }),
    );
  });
});

describe('AutoUpdateSchedulerService.syncEnabledStates', () => {
  it('performs zero writes in steady state when enabled states already match', async () => {
    const now = new Date('2026-07-05T07:00:00.000Z');
    const { service, stateModel } = createService({
      users: {
        getAutoUpdateUsers: jest.fn().mockResolvedValue([
          { friendCode: 'fc-1', cabinetUserId: 101 },
          { friendCode: 'fc-2', cabinetUserId: 102 },
        ]),
      },
      stateModel: {
        find: jest.fn(() =>
          queryResult([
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
          ]),
        ),
      },
    });

    await (service as any).syncEnabledStates(now);

    expect(stateModel.bulkWrite).not.toHaveBeenCalled();
    expect(stateModel.updateMany).not.toHaveBeenCalled();
  });

  it('upserts only new, re-enabled, rebound, or version-drifted users and disables removed users', async () => {
    const now = new Date('2026-07-05T07:00:00.000Z');
    const { service, stateModel } = createService({
      users: {
        getAutoUpdateUsers: jest.fn().mockResolvedValue([
          { friendCode: 'unchanged', cabinetUserId: 1 },
          { friendCode: 'brand-new', cabinetUserId: 2 },
          { friendCode: 're-enabled', cabinetUserId: 3 },
          { friendCode: 'rebound-qr', cabinetUserId: 44 },
          { friendCode: 'old-version', cabinetUserId: 5 },
        ]),
      },
      stateModel: {
        find: jest.fn(() =>
          queryResult([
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
          ]),
        ),
      },
    });

    await (service as any).syncEnabledStates(now);

    expect(stateModel.bulkWrite).toHaveBeenCalledTimes(1);
    const [ops, options] = stateModel.bulkWrite.mock.calls[0];
    expect(options).toEqual({ ordered: false });
    expect(
      ops.map((op: { updateOne: { filter: unknown } }) => op.updateOne.filter),
    ).toEqual([
      { friendCode: 'brand-new' },
      { friendCode: 're-enabled' },
      { friendCode: 'rebound-qr' },
      { friendCode: 'old-version' },
    ]);
    for (const op of ops) {
      expect(op.updateOne.upsert).toBe(true);
      expect(Object.keys(op.updateOne.filter)).toEqual(['friendCode']);
      expect(op.updateOne.update.$set).toEqual({
        cabinetUserId: expect.any(Number),
        enabled: true,
        schedulerVersion: 'rival-first-v1',
      });
      expect(op.updateOne.update.$setOnInsert).toMatchObject({
        tier: 'cold',
        lastRivalHash: null,
        nextRivalProbeAt: now,
        nextMapProbeAt: now,
      });
    }
    expect(ops[2].updateOne.update.$set.cabinetUserId).toBe(44);

    expect(stateModel.updateMany).toHaveBeenCalledTimes(1);
    expect(stateModel.updateMany).toHaveBeenCalledWith(
      { friendCode: { $in: ['deleted-or-disabled'] }, enabled: true },
      { $set: { enabled: false } },
    );
  });
});
