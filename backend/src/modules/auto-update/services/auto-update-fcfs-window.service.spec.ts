/* eslint-disable max-lines-per-function, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access */
import {
  autoUpdateProbeStates,
  autoUpdateRuns,
  autoUpdateTasks,
} from '../../../common/pg/schema';
import {
  AutoUpdateFcfsWindowService,
  latestClosedFcfsWindow,
} from './auto-update-fcfs-window.service';

function createHarness() {
  const selectByTable = new Map<unknown, unknown[][]>();
  const insertedRuns: unknown[] = [];
  const insertedTasks: unknown[] = [];
  const updatedStates: Array<Record<string, unknown>> = [];
  const updatedTasks: Array<Record<string, unknown>> = [];
  const updatedRuns: Array<Record<string, unknown>> = [];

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
        orderBy: jest.fn(() => builder),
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
          } else if (table === autoUpdateRuns) {
            updatedRuns.push(patch);
          }
          return builder;
        }),
        where: jest.fn(() => builder),
        then: (onfulfilled, onrejected) =>
          Promise.resolve([]).then(onfulfilled, onrejected),
      } as never;
      return builder;
    }),
  };

  const pg = {
    db,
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
    fcfsCooldownMs: 30 * 60_000,
    fcfsClaimTimeoutMs: 5 * 60_000,
    fcfsRatePerMinute: 8,
    fcfsBurst: 2,
    fcfsDrainIntervalMs: 5_000,
    fcfsDrainScanLimit: 32,
    fcfsMaxMusicIdsPerJob: 32,
    fcfsContinuationDelayMs: 5 * 60_000,
    fcfsRateForHealthyBots: jest.fn(() => 8),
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
    queueSelect,
    insertedRuns,
    insertedTasks,
    updatedStates,
    updatedTasks,
    updatedRuns,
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

  it('stages exact-chart ids from score and DX score changes', async () => {
    const { service, updatedStates, insertedRuns } = createHarness();
    const window = latestClosedFcfsWindow(new Date('2026-08-18T02:47:00.000Z'));

    const count = await (service as any).stageWindow(
      window,
      new Date('2026-08-18T02:47:00.000Z'),
    );

    expect(count).toBe(1);
    expect(updatedStates).toHaveLength(1);
    expect(updatedStates[0]).toMatchObject({
      pendingFcfsWindowStart: window.start,
      pendingFcfsWindowEnd: window.end,
    });
    expect(updatedStates[0]).toHaveProperty('pendingFcfsMusicIds');
    expect(insertedRuns[0]).toEqual(
      expect.objectContaining({
        bucketKey: 'fcfs-score-window:2026-08-18T02:30',
      }),
    );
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
});
