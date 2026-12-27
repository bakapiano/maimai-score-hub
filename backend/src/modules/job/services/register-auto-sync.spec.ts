import { JobFriendshipService } from './job-friendship.service';
import { JobService } from './job.service';

function makeSelectChain(rows: unknown[]) {
  const chain = {
    from: jest.fn(),
    where: jest.fn(),
    orderBy: jest.fn(),
    limit: jest.fn(() => Promise.resolve(rows)),
    then: (
      onFulfilled?: (value: unknown[]) => unknown,
      onRejected?: (reason: unknown) => unknown,
    ) => Promise.resolve(rows).then(onFulfilled, onRejected),
  };
  chain.from.mockReturnValue(chain);
  chain.where.mockReturnValue(chain);
  chain.orderBy.mockReturnValue(chain);
  return chain;
}

describe('Register auto-sync triggers & friendship proof', () => {
  it('JobFriendshipService accepts accept_friend_request as completed friendship proof', async () => {
    const now = new Date();
    const pg = {
      db: {
        select: jest.fn(() =>
          makeSelectChain([{ botUserFriendCode: 'bot-1', updatedAt: now }]),
        ),
      },
    };
    const service = new JobFriendshipService(
      pg as never,
      {} as never,
      {} as never,
      {} as never,
    );

    const bot = await service.resolveCompletedFriendshipProof({
      friendCode: '123456789012345',
      friendshipJobId: 'accept-job-1',
      now,
    });

    expect(bot).toBe('bot-1');
  });

  it('JobService.ensureInitialRegisterSyncJob enqueues pinned update_score once and skips login jobs', async () => {
    let selectCall = 0;
    const selectRows: unknown[][] = [[], [], [{ id: 'existing-sync-job' }]];
    const pg = {
      db: {
        select: jest.fn(() => makeSelectChain(selectRows[selectCall++] ?? [])),
      },
    };
    const service = new JobService(
      pg as never,
      { hasSync: jest.fn().mockResolvedValue(false) } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { recordJobTimelineEvent: jest.fn() } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const createSpy = jest
      .spyOn(service, 'create')
      .mockResolvedValue({ jobId: 'auto-sync-job-1', job: {} as never });

    const first = await service.ensureInitialRegisterSyncJob({
      id: 'reg-job-1',
      friendCode: '123456789012345',
      botUserFriendCode: 'bot-1',
      jobType: 'accept_friend_request',
      status: 'completed',
      context: { authFlow: 'register' },
    });

    expect(first).toBe('auto-sync-job-1');
    expect(createSpy).toHaveBeenCalledWith({
      friendCode: '123456789012345',
      jobType: 'update_score',
      source: 'user_sync',
      botUserFriendCode: 'bot-1',
      friendshipJobId: 'reg-job-1',
      cancelActiveJobs: false,
      context: {
        trigger: 'register_auto_sync',
        authFlow: 'register',
        registerJobId: 'reg-job-1',
      },
    });

    const second = await service.ensureInitialRegisterSyncJob({
      id: 'reg-job-1',
      friendCode: '123456789012345',
      botUserFriendCode: 'bot-1',
      jobType: 'accept_friend_request',
      status: 'completed',
      context: { authFlow: 'register' },
    });
    expect(second).toBe('existing-sync-job');
    expect(createSpy).toHaveBeenCalledTimes(1);

    const loginResult = await service.ensureInitialRegisterSyncJob({
      id: 'login-job-1',
      friendCode: '123456789012345',
      botUserFriendCode: 'bot-1',
      jobType: 'send_friend_request',
      status: 'completed',
      context: { authFlow: 'login' },
    });
    expect(loginResult).toBeNull();
    expect(createSpy).toHaveBeenCalledTimes(1);
  });
});

describe('Register auto-sync cleanup protection', () => {
  it('JobService.create pins temporaryCabinetFriendship update_score as ready without reserving a new friend slot', async () => {
    let insertedValues: Record<string, unknown> | null = null;
    const pg = {
      db: {
        select: jest.fn(() => makeSelectChain([{ id: 'user-1' }])),
        insert: jest.fn(() => ({
          values: jest.fn((vals: Record<string, unknown>) => {
            insertedValues = vals;
            return { returning: jest.fn().mockResolvedValue([vals]) };
          }),
        })),
      },
    };
    const assignmentMutex = { run: jest.fn() };
    const jobQueue = {
      enqueueWorkerJob: jest.fn().mockResolvedValue(undefined),
    };
    const service = new JobService(
      pg as never,
      {} as never,
      {} as never,
      {} as never,
      jobQueue as never,
      {
        resolveFreshSnapshotBot: jest.fn().mockResolvedValue('bot-qr-1'),
        resolveCompletedFriendshipProof: jest.fn().mockResolvedValue(null),
      } as never,
      { recordJobTimelineEvent: jest.fn() } as never,
      {
        getHealthyBots: jest.fn().mockResolvedValue([
          {
            friendCode: 'bot-qr-1',
            available: true,
            cabinetUserId: 1001,
            friendCount: 50,
            friendsUpdatedAt: new Date().toISOString(),
          },
        ]),
      } as never,
      {
        get: jest.fn().mockResolvedValue({
          epoch: 1,
          botAllowlist: null,
          enabledClaimFlows: ['qr_identity', 'user_sync'],
          claimCanaryByFlow: {},
        }),
      } as never,
      assignmentMutex as never,
      {} as never,
    );

    const created = await service.create({
      friendCode: '123456789012349',
      jobType: 'update_score',
      source: 'user_sync',
      botUserFriendCode: 'bot-qr-1',
      expectedCabinetUserId: 777_777,
      cancelActiveJobs: false,
      context: {
        ownerUserId: 'user-1',
        trigger: 'qr_register_auto_sync',
        temporaryCabinetFriendship: true,
      },
    });

    expect(created.jobId).toBeTruthy();
    expect(assignmentMutex.run).not.toHaveBeenCalled();
    expect(jobQueue.enqueueWorkerJob).toHaveBeenCalledTimes(1);
    expect(insertedValues).toMatchObject({
      botUserFriendCode: 'bot-qr-1',
      routing: {
        assignmentMode: 'pinned',
        deliveryMode: 'pinned',
      },
      cabinetFriendship: {
        status: 'ready',
        botFriendCode: 'bot-qr-1',
      },
    });

    const canReuse = (
      service as unknown as {
        mayReuseCabinetPrerequisite(
          existing: Record<string, unknown>,
          botFriendCode: string,
        ): boolean;
      }
    ).mayReuseCabinetPrerequisite(insertedValues!, 'bot-qr-1');
    expect(canReuse).toBe(true);
  });

  it('JobService.getActiveFriendCodesByBot deduplicates pinned and queued-claim active friendCodes', async () => {
    const pg = {
      db: {
        select: jest.fn(() =>
          makeSelectChain([
            { friendCode: '111' },
            { friendCode: '222' },
            { friendCode: '111' },
            { friendCode: null },
          ]),
        ),
      },
    };
    const service = new JobService(
      pg as never,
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

    const codes = await service.getActiveFriendCodesByBot('bot-1');
    expect(codes).toEqual(['111', '222']);
  });
});
