/* eslint-disable max-lines */
import {
  JobPatchBodySchema,
  type JobPatchBody,
} from '@maimai-score-hub/shared';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { PgDialect } from 'drizzle-orm/pg-core';

import type { JobRow } from '../../../common/pg/schema';
import { DxnetAutoUpdateIneligibleException } from '../dxnet-job.exceptions';
import { classifyDxnetJobErrorCode, JobService } from './job.service';

function makeStatsSubject(input: {
  totalCount: number;
  completedCount: number;
  failedCount: number;
  avgDuration?: number;
}) {
  const selectBuilder = {
    from: jest.fn().mockReturnThis(),
    where: jest.fn().mockResolvedValue([{ count: input.totalCount }]),
  };
  const pg = {
    db: {
      select: jest.fn(() => selectBuilder),
    },
    query: jest.fn().mockResolvedValue([
      {
        total_count: input.totalCount,
        completed_count: input.completedCount,
        failed_count: input.failedCount,
        avg_duration: input.avgDuration ?? null,
      },
    ]),
  };

  const service = new JobService(
    pg as never,
    null as never,
    null as never,
    null as never,
    null as never,
    null as never,
    null as never,
    null as never,
    null as never,
    null as never,
    null as never,
  );
  return { service, pg };
}

function makeService(input: Parameters<typeof makeStatsSubject>[0]) {
  return makeStatsSubject(input).service;
}

function useRecentStatsClock() {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-02T03:00:00.000Z'));
  });

  afterEach(() => {
    jest.useRealTimers();
  });
}

const execution = {
  deliveryEpoch: 3,
  attemptsStarted: 2,
  workerId: 'worker',
  queueName: 'queue',
} as NonNullable<JobPatchBody['execution']>;

function setup() {
  const rawResult = { standard: [{ musicId: '1', score: '100.0000%' }] };
  const row = {
    id: 'job',
    friendCode: 'friend',
    jobType: 'update_score',
    status: 'processing',
    completionPending: true,
    result: rawResult,
    context: { source: 'user_sync' },
  } as unknown as JobRow;
  const createFromJob = jest
    .fn()
    .mockResolvedValue({ id: 'sync', changedChartCount: 1 });
  const ensureAutoExportWake = jest.fn().mockResolvedValue(undefined);
  const updateSets: Array<Partial<JobRow>> = [];
  let casLoseOnce = false;
  const updateMock = jest.fn(() => {
    let pendingPatch: Partial<JobRow> = {};
    const builder: {
      set: jest.Mock;
      where: jest.Mock;
      returning: jest.Mock;
    } = {
      set: jest.fn((patch: Partial<JobRow>) => {
        pendingPatch = patch;
        updateSets.push(patch);
        return builder;
      }),
      where: jest.fn(() => builder),
      returning: jest.fn(() => {
        if (casLoseOnce) {
          casLoseOnce = false;
          return Promise.resolve([]);
        }
        Object.assign(row, pendingPatch);
        return Promise.resolve([{ ...row }]);
      }),
    };
    return builder;
  });
  const pg = {
    db: {
      update: updateMock,
    },
  };
  const service = new JobService(
    pg as never,
    { createFromJob } as never,
    {} as never,
    { ensureAutoExportWake } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const subject = service as unknown as {
    finalizeStagedCompletion(
      job: JobRow,
      id: string,
      execution: NonNullable<JobPatchBody['execution']>,
    ): Promise<JobRow>;
    handleCompletedUpdateScore(job: JobRow, id: string): Promise<boolean>;
  };
  return {
    subject,
    row,
    rawResult,
    createFromJob,
    updateMock,
    updateSets,
    loseNextCas: () => {
      casLoseOnce = true;
    },
    ensureAutoExportWake,
  };
}

describe('JobService committed score result retention', () => {
  it.each([0, 1])(
    'strips raw scores atomically after committing syncs/history (%s changed charts)',
    async (changedChartCount) => {
      const {
        subject,
        row,
        rawResult,
        createFromJob,
        updateMock,
        updateSets,
        ensureAutoExportWake,
      } = setup();
      createFromJob.mockResolvedValue({ id: 'sync', changedChartCount });
      const completed = await subject.finalizeStagedCompletion(
        row,
        'job',
        execution,
      );
      expect(createFromJob).toHaveBeenCalledWith({
        id: 'job',
        friendCode: 'friend',
        jobType: 'update_score',
        result: rawResult,
        context: row.context,
      });
      expect(createFromJob.mock.invocationCallOrder[0]).toBeLessThan(
        updateMock.mock.invocationCallOrder[0],
      );
      expect(updateSets[0]).toMatchObject({
        status: 'completed',
        completionPending: false,
        result: null,
      });
      expect(completed.status).toBe('completed');
      expect(completed.result).toBeNull();
      expect(row.result).toBeNull();
      expect(ensureAutoExportWake).toHaveBeenCalledTimes(
        changedChartCount ? 1 : 0,
      );
    },
  );

  it('retains the raw payload when sync persistence fails', async () => {
    const { subject, row, rawResult, createFromJob, updateMock } = setup();
    createFromJob.mockRejectedValue(new Error('sync commit failed'));
    await expect(
      subject.finalizeStagedCompletion(row, 'job', execution),
    ).rejects.toThrow('sync commit failed');
    expect(updateMock).not.toHaveBeenCalled();
    expect(row).toMatchObject({
      status: 'processing',
      completionPending: true,
      result: rawResult,
    });
  });

  it('retains raw scores if mapping produces no committed sync', async () => {
    const { subject, row, rawResult, createFromJob, updateSets } = setup();
    createFromJob.mockResolvedValue(null);
    await subject.finalizeStagedCompletion(row, 'job', execution);
    expect(updateSets[0]).not.toHaveProperty('result');
    expect(row.result).toEqual(rawResult);
  });

  it('preserves the pending payload on CAS loss and strips it after a successful retry', async () => {
    const { subject, row, rawResult, createFromJob, loseNextCas } = setup();
    loseNextCas();
    await expect(
      subject.finalizeStagedCompletion(row, 'job', execution),
    ).rejects.toMatchObject({ response: { code: 'stale_execution' } });
    expect(row.result).toEqual(rawResult);
    expect(row.completionPending).toBe(true);
    createFromJob.mockResolvedValue({ id: 'sync', changedChartCount: 0 });
    await subject.finalizeStagedCompletion(row, 'job', execution);
    expect(row.result).toBeNull();
    expect(row.status).toBe('completed');
  });
});

describe('JobService score result metadata preservation', () => {
  it.each([
    { status: 'processing' },
    {
      jobType: 'sync_friends',
      result: { friendsUpdatedAt: '2026-11-30T00:00:00Z' },
    },
    { friendCode: null },
    { result: null },
  ])(
    'keeps unrelated job metadata and incomplete payloads intact (%j)',
    async (overrides) => {
      const { subject, row, createFromJob, updateMock } = setup();
      const job = { ...row, status: 'completed', ...overrides } as JobRow;
      await expect(
        subject.handleCompletedUpdateScore(job, 'job'),
      ).resolves.toBe(false);
      expect(createFromJob).not.toHaveBeenCalled();
      expect(updateMock).not.toHaveBeenCalled();
      expect(job.result).toEqual(
        overrides.result === undefined ? row.result : overrides.result,
      );
    },
  );

  it('keeps a successful score commit eligible for stripping when export wake fails', async () => {
    const { subject, row, ensureAutoExportWake } = setup();
    ensureAutoExportWake.mockRejectedValue(new Error('export offline'));
    await expect(
      subject.finalizeStagedCompletion(row, 'job', execution),
    ).resolves.toMatchObject({ status: 'completed' });
    expect(row.result).toBeNull();
  });
});

describe('JobService.getRecentStats', () => {
  const counts = { totalCount: 108, completedCount: 6, failedCount: 91 };
  useRecentStatsClock();

  it('calculates success rate using only completed and failed jobs', async () => {
    const { service, pg } = makeStatsSubject({
      ...counts,
      avgDuration: 1_042_485.6,
    });

    await expect(service.getRecentStats()).resolves.toEqual({
      totalCount: 108,
      completedCount: 6,
      failedCount: 91,
      successRate: 6.19,
      avgDuration: 1_042_486,
    });
    expect(pg.query).toHaveBeenCalledTimes(1);
    expect(pg.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM jobs'),
      [new Date('2026-12-02T02:00:00.000Z')],
    );
  });

  it('returns zero when there are no terminal jobs', async () => {
    const service = makeService({
      totalCount: 11,
      completedCount: 0,
      failedCount: 0,
    });

    await expect(service.getRecentStats()).resolves.toMatchObject({
      totalCount: 11,
      successRate: 0,
      avgDuration: null,
    });
  });
});

describe('JobService.getRecentStats caching', () => {
  const counts = { totalCount: 108, completedCount: 6, failedCount: 91 };
  const pgRow = {
    total_count: 108,
    completed_count: 6,
    failed_count: 91,
    avg_duration: null as number | null,
  };
  useRecentStatsClock();

  it('caches the result for 60 seconds and refreshes at the expiry boundary', async () => {
    const { service, pg } = makeStatsSubject(counts);
    const first = await service.getRecentStats();

    await expect(service.getRecentStats()).resolves.toBe(first);
    jest.advanceTimersByTime(59_999);
    await expect(service.getRecentStats()).resolves.toBe(first);
    expect(pg.query).toHaveBeenCalledTimes(1);

    pg.query.mockResolvedValueOnce([
      { ...pgRow, completed_count: 7, avg_duration: 100 },
    ]);
    jest.advanceTimersByTime(1);

    await expect(service.getRecentStats()).resolves.toMatchObject({
      completedCount: 7,
      avgDuration: 100,
    });
    expect(pg.query).toHaveBeenCalledTimes(2);
  });

  it('deduplicates concurrent requests and starts the TTL after completion', async () => {
    const { service, pg } = makeStatsSubject(counts);
    let resolveQuery!: (rows: Array<typeof pgRow>) => void;
    pg.query.mockReturnValueOnce(
      new Promise<Array<typeof pgRow>>((resolve) => {
        resolveQuery = resolve;
      }),
    );

    const first = service.getRecentStats();
    const second = service.getRecentStats();
    expect(pg.query).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(10_000);
    resolveQuery([pgRow]);

    const results = await Promise.all([first, second]);
    expect(results[0]).toBe(results[1]);
    jest.advanceTimersByTime(59_999);
    await expect(service.getRecentStats()).resolves.toBe(results[0]);
    expect(pg.query).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(1);
    await service.getRecentStats();
    expect(pg.query).toHaveBeenCalledTimes(2);
  });

  it('returns and caches zero counts with a null duration for an empty collection', async () => {
    const { service, pg } = makeStatsSubject(counts);
    pg.query.mockResolvedValueOnce([]);

    const empty = await service.getRecentStats();
    expect(empty).toEqual({
      totalCount: 0,
      completedCount: 0,
      failedCount: 0,
      successRate: 0,
      avgDuration: null,
    });
    await expect(service.getRecentStats()).resolves.toBe(empty);
    expect(pg.query).toHaveBeenCalledTimes(1);
  });
});

describe('JobService.getRecentStats recovery', () => {
  const counts = { totalCount: 108, completedCount: 6, failedCount: 91 };
  const pgRow = {
    total_count: 108,
    completed_count: 6,
    failed_count: 91,
  };
  useRecentStatsClock();

  it.each([null, undefined, NaN, Infinity, -Infinity])(
    'normalizes an unavailable or non-finite average (%s) to null',
    async (avgDuration) => {
      const { service, pg } = makeStatsSubject(counts);
      pg.query.mockResolvedValueOnce([{ ...pgRow, avg_duration: avgDuration }]);

      await expect(service.getRecentStats()).resolves.toMatchObject({
        ...counts,
        avgDuration: null,
      });
    },
  );

  it('clears a rejected in-flight request so concurrent callers can retry', async () => {
    const { service, pg } = makeStatsSubject(counts);
    const error = new Error('aggregation failed');
    pg.query.mockRejectedValueOnce(error);

    const results = await Promise.allSettled([
      service.getRecentStats(),
      service.getRecentStats(),
    ]);
    expect(results).toEqual([
      { status: 'rejected', reason: error },
      { status: 'rejected', reason: error },
    ]);
    expect(pg.query).toHaveBeenCalledTimes(1);

    await expect(service.getRecentStats()).resolves.toMatchObject(counts);
    await expect(service.getRecentStats()).resolves.toMatchObject(counts);
    expect(pg.query).toHaveBeenCalledTimes(2);
  });

  it('retries a failed refresh after an earlier cache entry expires', async () => {
    const { service, pg } = makeStatsSubject(counts);
    await service.getRecentStats();
    jest.advanceTimersByTime(60_000);
    pg.query.mockRejectedValueOnce(new Error('refresh failed'));

    await expect(service.getRecentStats()).rejects.toThrow('refresh failed');
    await expect(service.getRecentStats()).resolves.toMatchObject(counts);
    expect(pg.query).toHaveBeenCalledTimes(3);
  });

  it('clears the in-flight request after a synchronous query error', async () => {
    const { service, pg } = makeStatsSubject(counts);
    pg.query.mockImplementationOnce(() => {
      throw new Error('invalid query');
    });

    await expect(service.getRecentStats()).rejects.toThrow('invalid query');
    await expect(service.getRecentStats()).resolves.toMatchObject(counts);
    expect(pg.query).toHaveBeenCalledTimes(2);
  });
});

describe('JobService prerequisite reuse', () => {
  it('reuses an existing same-Bot prerequisite across redelivery', () => {
    const service = makeService({
      totalCount: 0,
      completedCount: 0,
      failedCount: 0,
    });
    const base = {
      botUserFriendCode: 'bot-a',
      routing: {
        version: 2,
        assignmentMode: 'claim',
        deliveryMode: 'pinned',
      },
      cabinetFriendship: {
        status: 'ready',
        botFriendCode: 'bot-a',
        sdgbJobId: 'sdgb-1',
      },
    };
    const subject = service as unknown as {
      mayReuseCabinetPrerequisite(
        job: Record<string, unknown>,
        botFriendCode: string,
      ): boolean;
    };

    expect(subject.mayReuseCabinetPrerequisite(base, 'bot-a')).toBe(true);
    expect(
      subject.mayReuseCabinetPrerequisite(
        {
          ...base,
          routing: { ...base.routing, deliveryMode: 'shared' },
        },
        'bot-a',
      ),
    ).toBe(true);
    expect(subject.mayReuseCabinetPrerequisite(base, 'bot-b')).toBe(false);
    expect(
      subject.mayReuseCabinetPrerequisite(
        {
          ...base,
          cabinetFriendship: {
            ...base.cabinetFriendship,
            status: 'pending',
          },
        },
        'bot-a',
      ),
    ).toBe(false);
  });
});

describe('JobService execution route fencing', () => {
  it('pins claim continuations to the Bot already stored on the job', () => {
    const service = makeService({
      totalCount: 0,
      completedCount: 0,
      failedCount: 0,
    });
    const subject = service as unknown as {
      assertV2QueueRoute(
        job: Record<string, unknown>,
        queueName: string,
        botFriendCode: string,
      ): void;
    };
    const job = {
      botUserFriendCode: 'bot-a',
      routing: {
        version: 2,
        assignmentMode: 'claim',
        deliveryMode: 'pinned',
        lane: 'background',
      },
    };

    expect(() =>
      subject.assertV2QueueRoute(
        job,
        'dxnet-worker-bot-a-background-jobs',
        'bot-a',
      ),
    ).not.toThrow();
    expect(() =>
      subject.assertV2QueueRoute(
        job,
        'dxnet-worker-bot-b-background-jobs',
        'bot-b',
      ),
    ).toThrow();
  });
});

describe('JobService targeted score input', () => {
  function prepare(service: JobService, input: unknown) {
    return (
      service as unknown as {
        prepareScoreFetchInput(input: unknown): Promise<unknown>;
      }
    ).prepareScoreFetchInput(input);
  }

  it('defaults an untargeted update to EXPERT through UTAGE', async () => {
    const service = makeService({
      totalCount: 0,
      completedCount: 0,
      failedCount: 0,
    });

    await expect(
      prepare(service, {
        friendCode: '123456789012345',
        jobType: 'update_score',
      }),
    ).resolves.toMatchObject({
      diffsToScrape: [2, 3, 4, 10],
      musicIds: null,
    });
  });

  it('rejects simultaneous difficulty and music targets', async () => {
    const service = makeService({
      totalCount: 0,
      completedCount: 0,
      failedCount: 0,
    });

    await expect(
      prepare(service, {
        friendCode: '123456789012345',
        jobType: 'update_score',
        diffsToScrape: [2, 3],
        musicIds: ['100_3'],
      }),
    ).rejects.toThrow('diffsToScrape and musicIds are mutually exclusive');
  });

  it('resolves chart ids while keeping fcfsOnly independent', async () => {
    const service = makeService({
      totalCount: 0,
      completedCount: 0,
      failedCount: 0,
    });
    const targets = [
      {
        musicId: '100_3',
        title: 'Tell Your World',
        type: 'standard',
        category: 'niconico＆VOCALOID™',
        diff: 3,
        genre: 102,
        level: 19,
      },
    ];
    Object.assign(service, {
      music: {
        resolveScoreFetchTargets: jest
          .fn()
          .mockResolvedValue({ targets, missing: [] }),
      },
    });

    await expect(
      prepare(service, {
        friendCode: '123456789012345',
        jobType: 'update_score',
        musicIds: ['100_3', '100_3'],
        fcfsOnly: true,
      }),
    ).resolves.toMatchObject({
      musicIds: ['100_3'],
      diffsToScrape: null,
      scoreFetchTargets: targets,
      fcfsOnly: true,
    });
  });
});

describe('JobService relationship capacity reservation', () => {
  function capacitySubject(otherOwningJobs: number) {
    const service = makeService({
      totalCount: otherOwningJobs,
      completedCount: 0,
      failedCount: 0,
    });
    Object.assign(service, {
      botStatus: {
        getByFriendCode: jest.fn().mockResolvedValue({ friendCount: 50 }),
      },
    });
    return service as unknown as {
      assertEffectiveFriendCapacity(
        botFriendCode: string,
        currentJobId: string,
      ): Promise<void>;
    };
  }

  it('includes the prospective assignment but excludes the current job', async () => {
    await expect(
      capacitySubject(28).assertEffectiveFriendCapacity('bot-a', 'job-a'),
    ).resolves.toBeUndefined();
    await expect(
      capacitySubject(29).assertEffectiveFriendCapacity('bot-a', 'job-a'),
    ).rejects.toThrow('Bot friend capacity is exhausted');
  });

  it('reserves pinned cabinet fallback work before worker-side addRival', async () => {
    const service = makeService({
      totalCount: 0,
      completedCount: 0,
      failedCount: 0,
    });
    Object.assign(service, {
      friendship: {
        getTargetCabinetUserId: jest.fn().mockResolvedValue(42),
      },
      routingControl: {
        isClaimFlowEnabled: jest.fn().mockReturnValue(false),
      },
    });

    await expect(
      (
        service as unknown as {
          resolveV2CabinetUpdate(input: unknown): Promise<unknown>;
        }
      ).resolveV2CabinetUpdate({
        input: { friendCode: '123456789012345' },
        source: 'user_sync',
        definition: {
          lane: 'user_sync',
          priority: 2,
          claimFlow: 'manual_update',
        },
        control: {},
        healthyBots: [
          {
            friendCode: 'bot-a',
            cabinetUserId: 7,
            friendCount: 10,
            friendsUpdatedAt: new Date().toISOString(),
          },
        ],
        now: new Date(),
      }),
    ).resolves.toEqual({
      assignmentMode: 'pinned',
      botUserFriendCode: 'bot-a',
      cabinetStatus: 'pending',
    });
  });
});

describe('JobService sync DAU accounting', () => {
  function runCompletionPatch(overrides: {
    context?: Record<string, unknown> | null;
    routingSource?: string;
  }) {
    const metrics = {
      recordJobStageDuration: jest.fn(),
      recordJobTerminal: jest.fn(),
      recordAuthLogin: jest.fn(),
      recordAuthRegister: jest.fn(),
    };
    const dau = { recordActiveUser: jest.fn() };
    const service = new JobService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { recordJobTimelineEvent: jest.fn() } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      metrics as never,
      dau as never,
    );
    const createdAt = new Date('2026-12-09T01:00:00.000Z');
    const updatedAt = new Date('2026-12-09T01:00:30.000Z');
    const base = {
      id: 'job-sync-1',
      friendCode: '123456789012345',
      jobType: 'update_score',
      stage: 'scrape_scores',
      botUserFriendCode: '336560109012350',
      error: null,
      errorCode: null,
      runAt: null,
      context: overrides.context ?? null,
      routing: overrides.routingSource
        ? { source: overrides.routingSource }
        : null,
      createdAt,
    };
    (
      service as unknown as {
        recordPatchTimeline(
          existing: JobRow,
          updated: JobRow,
          body: JobPatchBody,
        ): void;
      }
    ).recordPatchTimeline(
      {
        ...base,
        status: 'processing',
        updatedAt: createdAt,
      } as unknown as JobRow,
      { ...base, status: 'completed', updatedAt } as unknown as JobRow,
      { status: 'completed', execution },
    );
    return { dau, metrics };
  }

  it('records sync DAU and kind=dxnet metric for user-initiated update_score completion', () => {
    const { dau, metrics } = runCompletionPatch({
      routingSource: 'user_sync',
      context: null,
    });
    expect(dau.recordActiveUser).toHaveBeenCalledTimes(1);
    expect(dau.recordActiveUser).toHaveBeenCalledWith(
      'sync',
      '123456789012345',
    );
    expect(metrics.recordJobTerminal).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'dxnet',
        type: 'update_score',
        status: 'completed',
      }),
    );
  });

  it.each([
    [
      'auto_update_daily_full_update',
      { source: 'auto_update_daily_full_update' },
      'auto_update',
      'daily_full_update',
    ],
    [
      'auto_update_settled_full_update',
      { source: 'auto_update_settled_full_update' },
      'auto_update',
      'settled_full_update',
    ],
    [
      'auto_update_fast_fcfs',
      { source: 'auto_update_fast_fcfs' },
      'auto_update',
      'fast_fcfs_update',
    ],
    ['routing.source=auto_update', null, 'auto_update', 'auto_update_score'],
  ])(
    'skips sync DAU and records kind=auto_update metric for background %s completion',
    (_name, context, routingSource, expectedType) => {
      const { dau, metrics } = runCompletionPatch({ context, routingSource });
      expect(dau.recordActiveUser).not.toHaveBeenCalled();
      expect(metrics.recordJobTerminal).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'auto_update',
          type: expectedType,
          status: 'completed',
        }),
      );
    },
  );

  it('classifies DXNet user vs server errors accurately', () => {
    expect(
      classifyDxnetJobErrorCode(
        {
          jobType: 'send_friend_request',
          stage: 'wait_acceptance',
          errorCode: 'job_deadline_exceeded',
          error: 'DXNet job deadline exceeded',
        },
        'dxnet_job_failed',
      ),
    ).toBe('user_friend_request_timeout');
    expect(
      classifyDxnetJobErrorCode(
        {
          jobType: 'accept_friend_request',
          stage: 'wait_user_request',
          errorCode: null,
          error: '等待用户发送好友申请超时',
        },
        'dxnet_job_failed',
      ),
    ).toBe('user_friend_request_timeout');
    expect(
      classifyDxnetJobErrorCode(
        {
          jobType: 'send_friend_request',
          stage: 'send_request',
          errorCode: null,
          error: '未找到该好友代码对应的用户，请检查好友代码是否正确!',
        },
        'dxnet_job_failed',
      ),
    ).toBe('friend_code_not_found');
    expect(
      classifyDxnetJobErrorCode(
        {
          jobType: 'update_score',
          stage: 'update_score',
          errorCode: null,
          error: 'Targeted Friend VS pages missed charts: 11821_3/type1',
        },
        'dxnet_job_failed',
      ),
    ).toBe('targeted_score_missed');
  });
});

describe('JobService auto-update task lookup partial-index predicates', () => {
  it.each([
    ['findLatestDailyFullUpdate', 'dailyTaskId', 'daily-1'],
    ['findLatestFcfsUpdate', 'fcfsTaskId', 'fcfs-1'],
    ['findLatestSettledFullUpdate', 'settledTaskId', 'settled-1'],
  ] as const)(
    '%s includes `context ? %s` so PG matches the partial task lookup index',
    async (methodName, keyName, taskId) => {
      let capturedWhere: unknown = null;
      const selectBuilder: {
        from: jest.Mock;
        where: jest.Mock;
        orderBy: jest.Mock;
        limit: jest.Mock;
      } = {
        from: jest.fn(() => selectBuilder),
        where: jest.fn((predicate: unknown) => {
          capturedWhere = predicate;
          return selectBuilder;
        }),
        orderBy: jest.fn(() => selectBuilder),
        limit: jest.fn().mockResolvedValue([]),
      };
      const service = new JobService(
        { db: { select: jest.fn(() => selectBuilder) } } as never,
        null as never,
        null as never,
        null as never,
        null as never,
        null as never,
        null as never,
        null as never,
        null as never,
        null as never,
        null as never,
      );

      await expect(service[methodName](taskId)).resolves.toBeNull();

      const query = new PgDialect().sqlToQuery(capturedWhere as never);
      expect(query.sql).toContain(`"jobs"."context" ? '${keyName}'`);
      expect(query.sql).toContain(`"jobs"."context" ->> '${keyName}' =`);
      expect(query.params).toContain(taskId);
    },
  );
});

describe('JobService wake generation transition (C3)', () => {
  it('atomically increments deliveryEpoch, clears execution, sets queued, and promotes with previous job', async () => {
    const existing = {
      id: 'job-wake-1',
      friendCode: '123456789012345',
      jobType: 'send_friend_request',
      status: 'processing',
      stage: 'wait_accept',
      completionPending: false,
      runAt: new Date('2026-12-10T01:00:00.000Z'),
      routingVersion: 2,
      routing: {
        version: 2,
        deliveryEpoch: 2,
        lane: 'interactive',
        assignmentMode: 'claim',
        deliveryMode: 'pinned',
        source: 'user_sync',
      },
      execution: {
        deliveryEpoch: 2,
        attemptsStarted: 2,
        workerId: 'worker-1',
        startedAt: '2026-12-10T00:00:00.000Z',
      },
      botUserFriendCode: 'bot-a',
      createdAt: new Date('2026-12-10T00:00:00.000Z'),
      updatedAt: new Date('2026-12-10T00:00:00.000Z'),
    } as unknown as JobRow;

    const updated = {
      ...existing,
      status: 'queued',
      runAt: null,
      execution: null,
      routing: { ...existing.routing!, deliveryEpoch: 3 },
    };

    const selectBuilder = {
      from: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      limit: jest.fn().mockResolvedValue([existing]),
    };
    let capturedSet: Record<string, unknown> | null = null;
    let capturedWhere: unknown = null;
    const updateBuilder: {
      set: jest.Mock;
      where: jest.Mock;
      returning: jest.Mock;
    } = {
      set: jest.fn((patch: Record<string, unknown>) => {
        capturedSet = patch;
        return updateBuilder;
      }),
      where: jest.fn((pred: unknown) => {
        capturedWhere = pred;
        return updateBuilder;
      }),
      returning: jest.fn().mockResolvedValue([updated]),
    };
    const jobQueue = {
      promoteOrEnqueueWorkerJob: jest.fn().mockResolvedValue(undefined),
    };
    const service = new JobService(
      {
        db: {
          select: jest.fn(() => selectBuilder),
          update: jest.fn(() => updateBuilder),
        },
      } as never,
      {} as never,
      {} as never,
      {} as never,
      jobQueue as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    const res = await service.wake('job-wake-1');

    expect(capturedSet).toMatchObject({
      status: 'queued',
      runAt: null,
      execution: null,
      routing: expect.objectContaining({ deliveryEpoch: 3 }) as unknown,
    });
    const whereSql = new PgDialect().sqlToQuery(capturedWhere as never).sql;
    expect(whereSql).toContain('"jobs"."completion_pending" =');
    expect(jobQueue.promoteOrEnqueueWorkerJob).toHaveBeenCalledWith(
      updated,
      existing,
    );
    expect(res.status).toBe('queued');
  });
});

describe('JobService completionPending exclusivity & recovery (C4)', () => {
  it('rejects mutations when completionPending is already true', () => {
    const service = makeService({
      totalCount: 0,
      completedCount: 0,
      failedCount: 0,
    });
    const subject = service as unknown as {
      assertV2JobMayMutate(existing: JobRow, deliveryEpoch: number): void;
    };

    let thrown: unknown;
    try {
      subject.assertV2JobMayMutate(
        {
          id: 'job-pending',
          status: 'processing',
          completionPending: true,
          deadlineAt: new Date(Date.now() + 60_000),
          routing: { version: 2, deliveryEpoch: 3 },
        } as unknown as JobRow,
        3,
      );
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ConflictException);
    expect((thrown as ConflictException).getResponse()).toMatchObject({
      code: 'stale_execution',
    });
  });

  it('recovers stale completionPending update_score jobs idempotently and wakes auto-export after finalize', async () => {
    const staleJob = {
      id: 'job-stale-1',
      friendCode: '123456789012345',
      jobType: 'update_score',
      status: 'processing',
      completionPending: true,
      result: { standard: [{ musicId: '1', score: '100.0000%' }] },
      context: { source: 'user_sync' },
      routing: { version: 2, deliveryEpoch: 2 },
      updatedAt: new Date('2026-12-10T00:00:00.000Z'),
    } as unknown as JobRow;

    const selectQueue = [[staleJob], []];
    const selectBuilder = {
      from: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      limit: jest.fn(() => Promise.resolve(selectQueue.shift() ?? [])),
    };
    const updateBuilder = {
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      returning: jest.fn().mockResolvedValue([
        {
          ...staleJob,
          status: 'completed',
          completionPending: false,
          result: null,
        },
      ]),
    };
    const createFromJob = jest
      .fn()
      .mockResolvedValue({ id: 'sync-1', changedChartCount: 2 });
    const ensureAutoExportWake = jest.fn().mockResolvedValue(undefined);
    const deleteByJobId = jest.fn().mockResolvedValue(undefined);
    const removeCurrentDelivery = jest.fn().mockResolvedValue(undefined);

    const service = new JobService(
      {
        db: {
          select: jest.fn(() => selectBuilder),
          update: jest.fn(() => updateBuilder),
        },
      } as never,
      { createFromJob } as never,
      { deleteByJobId } as never,
      { ensureAutoExportWake } as never,
      { removeCurrentDelivery } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    const recovered = await service.recoverStalePendingCompletions(
      undefined,
      new Date('2026-12-10T00:05:00.000Z'),
    );

    expect(recovered).toBe(1);
    expect(createFromJob).toHaveBeenCalledTimes(1);
    expect(updateBuilder.set).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'completed',
        completionPending: false,
        result: null,
      }),
    );
    expect(removeCurrentDelivery).toHaveBeenCalledWith(staleJob);
    expect(ensureAutoExportWake).toHaveBeenCalledWith('123456789012345');
  });
});

describe('JobService atomic addCompletedDiff SQL (C10)', () => {
  it('uses atomic jsonb_set with containment check instead of app-side read-modify-write', () => {
    const service = makeService({
      totalCount: 0,
      completedCount: 0,
      failedCount: 0,
    });
    const subject = service as unknown as {
      applyScorePatch(
        update: Record<string, unknown>,
        existing: JobRow,
        body: Partial<JobPatchBody>,
      ): void;
    };
    const update: Record<string, unknown> = {};
    subject.applyScorePatch(
      update,
      { scoreProgress: { completedDiffs: [2], totalDiffs: 4 } } as JobRow,
      { addCompletedDiff: 3 },
    );

    const query = new PgDialect().sqlToQuery(update.scoreProgress as never);
    expect(query.sql).toContain('jsonb_set');
    expect(query.sql).toContain('jsonb_typeof(');
    expect(query.sql).toContain('@> jsonb_build_array(');
    expect(query.params).toEqual([3, 3]);
  });

  it('rejects out-of-range and non-integer addCompletedDiff at service and shared schema boundaries (C-R2-13)', () => {
    const service = makeService({
      totalCount: 0,
      completedCount: 0,
      failedCount: 0,
    });
    const subject = service as unknown as {
      applyScorePatch(
        update: Record<string, unknown>,
        existing: JobRow,
        body: Partial<JobPatchBody>,
      ): void;
    };

    for (const bad of [-1, 15, 1.5, 2147483648]) {
      expect(() =>
        subject.applyScorePatch({}, {} as JobRow, { addCompletedDiff: bad }),
      ).toThrow(BadRequestException);
    }
    expect(
      JobPatchBodySchema.safeParse({
        addCompletedDiff: 15,
        execution: {
          deliveryEpoch: 1,
          attemptsStarted: 1,
          queueName: 'q',
          workerId: 'w',
        },
      }).success,
    ).toBe(false);
    expect(
      JobPatchBodySchema.safeParse({
        addCompletedDiff: 14,
        execution: {
          deliveryEpoch: 1,
          attemptsStarted: 1,
          queueName: 'q',
          workerId: 'w',
        },
      }).success,
    ).toBe(true);
  });
});

describe('JobService Round 2 safety guards (C-R2-04, C-R2-14, B-R2-01, B-R2-03)', () => {
  it('guards cleanupOldJobs on terminal statuses and completionPending=false (C-R2-14)', async () => {
    let capturedWhere: unknown = null;
    const deleteBuilder: {
      where: jest.Mock;
      returning: jest.Mock;
    } = {
      where: jest.fn((pred: unknown) => {
        capturedWhere = pred;
        return deleteBuilder;
      }),
      returning: jest.fn().mockResolvedValue([{ id: 'old-1' }]),
    };
    const service = new JobService(
      { db: { delete: jest.fn(() => deleteBuilder) } } as never,
      null as never,
      null as never,
      null as never,
      null as never,
      null as never,
      null as never,
      null as never,
      null as never,
      null as never,
      null as never,
    );

    await expect(service.cleanupOldJobs()).resolves.toBe(1);
    const query = new PgDialect().sqlToQuery(capturedWhere as never);
    expect(query.sql).toContain('"jobs"."status" in');
    expect(query.sql).toContain('"jobs"."completion_pending" =');
    expect(query.params).toContain(false);
  });

  it('passes ownerUserId to SyncService and retains job.result when hasUnresolvedCharts is true (B-R2-01, B-R2-03)', async () => {
    const { subject, row, rawResult, createFromJob, updateSets } = setup();
    row.context = { source: 'user_sync', ownerUserId: 'user-owner-1' };
    createFromJob.mockResolvedValue({
      id: 'sync-1',
      changedChartCount: 1,
      hasUnresolvedCharts: true,
    });

    await subject.finalizeStagedCompletion(row, 'job', execution);

    expect(createFromJob).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'job', friendCode: 'friend' }),
      { ownerUserId: 'user-owner-1' },
    );
    expect(updateSets[0]).not.toHaveProperty('result');
    expect(row.result).toEqual(rawResult);
  });
});

describe('JobService Round 2 receipt-hit recovery (C-R2-04)', () => {
  it('finalizes stale pending completion directly when sync_source_receipts already exists (C-R2-04)', async () => {
    const staleJob = {
      id: 'job-receipt-hit',
      friendCode: '123456789012345',
      jobType: 'update_score',
      status: 'processing',
      completionPending: true,
      result: { standard: [] },
      context: { source: 'user_sync' },
      routing: { version: 2, deliveryEpoch: 1 },
      updatedAt: new Date('2026-12-10T00:00:00.000Z'),
    } as unknown as JobRow;
    const selectQueue = [
      [staleJob],
      [
        {
          sourceId: 'job-receipt-hit',
          hasUnresolvedCharts: false,
          changedChartCount: 1,
        },
      ],
    ];
    const selectBuilder = {
      from: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      limit: jest.fn(() => Promise.resolve(selectQueue.shift() ?? [])),
    };
    const updateBuilder = {
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      returning: jest.fn().mockResolvedValue([
        {
          ...staleJob,
          status: 'completed',
          completionPending: false,
          result: null,
        },
      ]),
    };
    const createFromJob = jest.fn();
    const ensureAutoExportWake = jest.fn().mockResolvedValue(undefined);
    const service = new JobService(
      {
        db: {
          select: jest.fn(() => selectBuilder),
          update: jest.fn(() => updateBuilder),
        },
      } as never,
      { createFromJob } as never,
      { deleteByJobId: jest.fn().mockResolvedValue(undefined) } as never,
      { ensureAutoExportWake } as never,
      {
        removeCurrentDelivery: jest.fn().mockResolvedValue(undefined),
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    const recovered = await service.recoverStalePendingCompletions(
      undefined,
      new Date('2026-12-10T00:05:00.000Z'),
    );

    expect(recovered).toBe(1);
    expect(createFromJob).not.toHaveBeenCalled();
    expect(ensureAutoExportWake).toHaveBeenCalledWith('123456789012345');
    expect(updateBuilder.set).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'completed',
        completionPending: false,
        result: null,
      }),
    );
  });
});

describe('JobService Round 3 safety guards (C-R3-04, C-R3-05, C-R3-07)', () => {
  it.each([
    ['unresolved charts', true],
    ['legacy null receipt metadata', null],
  ])(
    'retains job.result on receipt-hit recovery when hasUnresolvedCharts is %s (C-R3-04)',
    async (_label, hasUnresolvedCharts) => {
      const staleJob = {
        id: 'job-receipt-keep',
        friendCode: '123456789012345',
        jobType: 'update_score',
        status: 'processing',
        completionPending: true,
        result: { standard: [{ musicId: '999', score: '100.0000%' }] },
        context: { source: 'user_sync' },
        routing: { version: 2, deliveryEpoch: 1 },
        updatedAt: new Date('2026-12-10T00:00:00.000Z'),
      } as unknown as JobRow;
      const selectQueue = [
        [staleJob],
        [
          {
            sourceId: 'job-receipt-keep',
            hasUnresolvedCharts,
            changedChartCount: 0,
          },
        ],
      ];
      const selectBuilder: {
        from: jest.Mock;
        where: jest.Mock;
        orderBy: jest.Mock;
        limit: jest.Mock;
      } = {
        from: jest.fn(() => selectBuilder),
        where: jest.fn(() => selectBuilder),
        orderBy: jest.fn(() => selectBuilder),
        limit: jest.fn(() => Promise.resolve(selectQueue.shift() ?? [])),
      };
      const updateSets: Array<Record<string, unknown>> = [];
      const updateBuilder: {
        set: jest.Mock;
        where: jest.Mock;
        returning: jest.Mock;
      } = {
        set: jest.fn((patch: Record<string, unknown>) => {
          updateSets.push(patch);
          return updateBuilder;
        }),
        where: jest.fn(() => updateBuilder),
        returning: jest.fn().mockResolvedValue([
          {
            ...staleJob,
            status: 'completed',
            completionPending: false,
          },
        ]),
      };
      const createFromJob = jest.fn();
      const ensureAutoExportWake = jest.fn().mockResolvedValue(undefined);
      const service = new JobService(
        {
          db: {
            select: jest.fn(() => selectBuilder),
            update: jest.fn(() => updateBuilder),
          },
        } as never,
        { createFromJob } as never,
        { deleteByJobId: jest.fn().mockResolvedValue(undefined) } as never,
        { ensureAutoExportWake } as never,
        {
          removeCurrentDelivery: jest.fn().mockResolvedValue(undefined),
        } as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );

      await expect(
        service.recoverStalePendingCompletions(
          undefined,
          new Date('2026-12-10T00:05:00.000Z'),
        ),
      ).resolves.toBe(1);
      expect(createFromJob).not.toHaveBeenCalled();
      expect(ensureAutoExportWake).not.toHaveBeenCalled();
      expect(updateSets[0]).toMatchObject({
        status: 'completed',
        completionPending: false,
      });
      expect(updateSets[0]).not.toHaveProperty('result');
    },
  );
});

describe('JobService Round 3 receipt lookup & auto-update eligibility (C-R3-05, C-R3-07)', () => {
  it('defers pending completion without incrementing retry budget or failing when receipt lookup errors (C-R3-05)', async () => {
    const staleJob = {
      id: 'job-receipt-err',
      friendCode: '123456789012345',
      jobType: 'update_score',
      status: 'processing',
      completionPending: true,
      result: { standard: [] },
      context: {
        source: 'user_sync',
        pendingCompletionRecoveryAttempts: 5,
      },
      routing: { version: 2, deliveryEpoch: 1 },
      updatedAt: new Date('2026-12-10T00:00:00.000Z'),
    } as unknown as JobRow;

    let selectCount = 0;
    const selectBuilder: {
      from: jest.Mock;
      where: jest.Mock;
      orderBy: jest.Mock;
      limit: jest.Mock;
    } = {
      from: jest.fn(() => selectBuilder),
      where: jest.fn(() => selectBuilder),
      orderBy: jest.fn(() => selectBuilder),
      limit: jest.fn(() => {
        selectCount += 1;
        if (selectCount === 1) {
          return Promise.resolve([staleJob]);
        }
        return Promise.reject(new Error('pg timeout'));
      }),
    };
    const updateSets: Array<Record<string, unknown>> = [];
    const updateBuilder: {
      set: jest.Mock;
      where: jest.Mock;
      returning: jest.Mock;
    } = {
      set: jest.fn((patch: Record<string, unknown>) => {
        updateSets.push(patch);
        return updateBuilder;
      }),
      where: jest.fn().mockResolvedValue([]),
      returning: jest.fn().mockResolvedValue([]),
    };
    const createFromJob = jest.fn();
    const service = new JobService(
      {
        db: {
          select: jest.fn(() => selectBuilder),
          update: jest.fn(() => updateBuilder),
        },
      } as never,
      { createFromJob } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    await expect(
      service.recoverStalePendingCompletions(
        undefined,
        new Date('2026-12-10T00:05:00.000Z'),
      ),
    ).resolves.toBe(0);
    expect(createFromJob).not.toHaveBeenCalled();
    expect(updateSets).toHaveLength(1);
    expect(updateSets[0]).toEqual({ updatedAt: expect.any(Date) as unknown });
    expect(updateSets[0]).not.toHaveProperty('status', 'failed');
    expect(updateSets[0]).not.toHaveProperty('context');
  });
});

describe('JobService Round 3/4 auto_update eligibility lock (C-R3-07, C-R4-02)', () => {
  it('locks users FOR SHARE in a transaction and rejects ineligible auto_update job creation (C-R3-07, C-R4-02)', async () => {
    const executedSqls: unknown[] = [];
    const tx = {
      execute: jest.fn((q: unknown) => {
        executedSqls.push(q);
        return Promise.resolve({
          rows: [
            {
              id: 'u1',
              auto_update: false,
              cabinet_user_id: 10330503,
            },
          ],
        });
      }),
      insert: jest.fn(),
    };
    const withTransaction = jest.fn(
      async <T>(fn: (trx: typeof tx) => Promise<T>): Promise<T> => fn(tx),
    );
    const jobQueue = {
      enqueueWorkerJob: jest.fn(),
    };
    const service = new JobService(
      { db: {}, withTransaction } as never,
      {} as never,
      {} as never,
      {} as never,
      jobQueue as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const subject = service as unknown as {
      persistV2Job(params: Record<string, unknown>): Promise<unknown>;
    };

    await expect(
      subject.persistV2Job({
        id: 'job-auto-1',
        input: {
          friendCode: '123456789012345',
          jobType: 'update_score',
          source: 'auto_update',
          expectedCabinetUserId: 10330503,
        },
        source: 'auto_update',
        definition: { lane: 'background', priority: 10 },
        assignment: {
          assignmentMode: 'claim',
          botUserFriendCode: null,
          cabinetStatus: 'pending',
        },
        scoreFetch: {
          diffsToScrape: [0, 1, 2, 3, 4, 10],
          musicIds: null,
          scoreFetchTargets: null,
          fcfsOnly: true,
        },
        deadlineAt: new Date('2026-12-10T01:00:00.000Z'),
        now: new Date('2026-12-10T00:00:00.000Z'),
      }),
    ).rejects.toBeInstanceOf(DxnetAutoUpdateIneligibleException);

    expect(withTransaction).toHaveBeenCalledTimes(1);
    const lockSql = new PgDialect().sqlToQuery(executedSqls[0] as never).sql;
    expect(lockSql).toContain('FOR SHARE');
    expect(lockSql).not.toContain('FOR KEY SHARE');
    expect(tx.insert).not.toHaveBeenCalled();
    expect(jobQueue.enqueueWorkerJob).not.toHaveBeenCalled();
  });
});

describe('JobService bot friendsUpdatedAt 10m freshness window', () => {
  it('accepts a 6m-old snapshot across both capacity and worker eligibility checks, and rejects >10m', () => {
    const service = new JobService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const subject = service as unknown as {
      hasFreshRelationshipCapacity(
        bot: { friendCount: number | null; friendsUpdatedAt: string | null },
        now: Date,
      ): boolean;
      assertV2RelationshipEligibility(
        existing: Record<string, unknown>,
        bot: Record<string, unknown>,
      ): void;
    };

    const now = new Date();
    const sixMinutesAgo = new Date(now.getTime() - 6 * 60_000).toISOString();
    const elevenMinutesAgo = new Date(
      now.getTime() - 11 * 60_000,
    ).toISOString();

    expect(
      subject.hasFreshRelationshipCapacity(
        { friendCount: 24, friendsUpdatedAt: sixMinutesAgo },
        now,
      ),
    ).toBe(true);
    expect(
      subject.hasFreshRelationshipCapacity(
        { friendCount: 24, friendsUpdatedAt: elevenMinutesAgo },
        now,
      ),
    ).toBe(false);

    const existing = {
      cabinetFriendship: { status: 'not_required' },
    };
    expect(() =>
      subject.assertV2RelationshipEligibility(existing, {
        friendCode: 'bot-a',
        cabinetUserId: 123,
        friendCount: 24,
        friendsUpdatedAt: sixMinutesAgo,
      }),
    ).not.toThrow();
    let caught: unknown;
    try {
      subject.assertV2RelationshipEligibility(existing, {
        friendCode: 'bot-a',
        cabinetUserId: 123,
        friendCount: 24,
        friendsUpdatedAt: elevenMinutesAgo,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toMatchObject({
      response: { code: 'bot_ineligible', reason: 'snapshot_stale' },
    });
  });
});
