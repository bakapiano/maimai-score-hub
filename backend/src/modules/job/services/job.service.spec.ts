import { JobService } from './job.service';
import type { JobEntity } from '../schemas/job.schema';
import type { JobPatchBody } from '@maimai-score-hub/shared';

function makeService(input: {
  totalCount: number;
  completedCount: number;
  failedCount: number;
  avgDuration?: number;
}) {
  const jobModel = {
    countDocuments: jest
      .fn()
      .mockImplementation((filter: { status?: string }) => {
        if (filter.status === 'completed') {
          return Promise.resolve(input.completedCount);
        }
        if (filter.status === 'failed') {
          return Promise.resolve(input.failedCount);
        }
        return Promise.resolve(input.totalCount);
      }),
    aggregate: jest
      .fn()
      .mockResolvedValue(
        input.avgDuration === undefined
          ? []
          : [{ avgDuration: input.avgDuration }],
      ),
  };

  return new JobService(
    jobModel as never,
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
  } as unknown as JobEntity;
  const createFromJob = jest
    .fn()
    .mockResolvedValue({ id: 'sync', changedChartCount: 1 });
  const ensureAutoExportWake = jest.fn().mockResolvedValue(undefined);
  const findOneAndUpdate = jest.fn(
    (
      _filter: unknown,
      update: { $set: Partial<JobEntity>; $unset?: { result: number } },
    ) => {
      Object.assign(row, update.$set);
      if (update.$unset?.result) {
        delete row.result;
      }
      return Promise.resolve({ toObject: () => ({ ...row }) });
    },
  );
  const service = new JobService(
    { findOneAndUpdate } as never,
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
      job: JobEntity,
      id: string,
      execution: NonNullable<JobPatchBody['execution']>,
    ): Promise<JobEntity>;
    handleCompletedUpdateScore(job: JobEntity, id: string): Promise<boolean>;
  };
  return {
    subject,
    row,
    rawResult,
    createFromJob,
    findOneAndUpdate,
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
        findOneAndUpdate,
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
        findOneAndUpdate.mock.invocationCallOrder[0],
      );
      expect(findOneAndUpdate).toHaveBeenCalledWith(
        {
          id: 'job',
          status: 'processing',
          completionPending: true,
          'routing.deliveryEpoch': 3,
          'execution.deliveryEpoch': 3,
          'execution.attemptsStarted': 2,
          'execution.workerId': 'worker',
        },
        {
          $set: expect.objectContaining({
            status: 'completed',
            completionPending: false,
          }) as unknown,
          $unset: { result: 1 },
        },
        { new: true },
      );
      expect(completed.status).toBe('completed');
      expect(completed.result).toBeUndefined();
      expect(row.result).toBeUndefined();
      expect(ensureAutoExportWake).toHaveBeenCalledTimes(
        changedChartCount ? 1 : 0,
      );
    },
  );

  it('retains the raw payload when sync persistence fails', async () => {
    const { subject, row, rawResult, createFromJob, findOneAndUpdate } =
      setup();
    createFromJob.mockRejectedValue(new Error('sync commit failed'));
    await expect(
      subject.finalizeStagedCompletion(row, 'job', execution),
    ).rejects.toThrow('sync commit failed');
    expect(findOneAndUpdate).not.toHaveBeenCalled();
    expect(row).toMatchObject({
      status: 'processing',
      completionPending: true,
      result: rawResult,
    });
  });

  it('retains raw scores if mapping produces no committed sync', async () => {
    const { subject, row, rawResult, createFromJob, findOneAndUpdate } =
      setup();
    createFromJob.mockResolvedValue(null);
    await subject.finalizeStagedCompletion(row, 'job', execution);
    expect(findOneAndUpdate.mock.calls[0][1].$unset).toBeUndefined();
    expect(row.result).toEqual(rawResult);
  });

  it('preserves the pending payload on CAS loss and strips it after a successful retry', async () => {
    const { subject, row, rawResult, createFromJob, findOneAndUpdate } =
      setup();
    findOneAndUpdate.mockResolvedValueOnce(null as never);
    await expect(
      subject.finalizeStagedCompletion(row, 'job', execution),
    ).rejects.toMatchObject({ response: { code: 'stale_execution' } });
    expect(row.result).toEqual(rawResult);
    expect(row.completionPending).toBe(true);
    createFromJob.mockResolvedValue({ id: 'sync', changedChartCount: 0 });
    await subject.finalizeStagedCompletion(row, 'job', execution);
    expect(row.result).toBeUndefined();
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
      const { subject, row, createFromJob, findOneAndUpdate } = setup();
      const job = { ...row, status: 'completed', ...overrides } as JobEntity;
      await expect(
        subject.handleCompletedUpdateScore(job, 'job'),
      ).resolves.toBe(false);
      expect(createFromJob).not.toHaveBeenCalled();
      expect(findOneAndUpdate).not.toHaveBeenCalled();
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
    expect(row.result).toBeUndefined();
  });
});

describe('JobService.getRecentStats', () => {
  it('calculates success rate using only completed and failed jobs', async () => {
    const service = makeService({
      totalCount: 108,
      completedCount: 6,
      failedCount: 91,
      avgDuration: 1_042_486,
    });

    await expect(service.getRecentStats()).resolves.toEqual({
      totalCount: 108,
      completedCount: 6,
      failedCount: 91,
      successRate: 6.19,
      avgDuration: 1_042_486,
    });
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
    });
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
