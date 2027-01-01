import { JobService } from './job.service';

function makeSelectChain(rows: unknown[] = []) {
  const chain = {
    from: jest.fn(),
    where: jest.fn(),
    orderBy: jest.fn(),
    limit: jest.fn(() => Promise.resolve(rows)),
  };
  chain.from.mockReturnValue(chain);
  chain.where.mockReturnValue(chain);
  chain.orderBy.mockReturnValue(chain);
  return chain;
}

function createRoutingHarness(input: {
  freshBot: string | null;
  cabinetUserId: number | null;
  pooledBot?: { botFriendCode: string; kind: 'cabinet_temp' | 'manual' } | null;
  snapshotBotAllowed?: boolean;
}) {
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
  const friendshipPool =
    input.pooledBot !== undefined
      ? {
          tryAcquireActiveBot: jest.fn().mockResolvedValue(input.pooledBot),
          tryAcquireSnapshotBot: jest
            .fn()
            .mockResolvedValue(input.snapshotBotAllowed ?? true),
          acquireLease: jest
            .fn()
            .mockResolvedValue({ acquired: true, blockedByEviction: false }),
        }
      : undefined;
  const service = new JobService(
    pg as never,
    {} as never,
    {} as never,
    {} as never,
    { enqueueWorkerJob: jest.fn().mockResolvedValue(undefined) } as never,
    {
      resolveFreshSnapshotBot: jest.fn().mockResolvedValue(input.freshBot),
      resolveCompletedFriendshipProof: jest.fn().mockResolvedValue(null),
      getTargetCabinetUserId: jest.fn().mockResolvedValue(input.cabinetUserId),
    } as never,
    { recordJobTimelineEvent: jest.fn() } as never,
    {
      getHealthyBots: jest.fn().mockResolvedValue([
        {
          friendCode: '336560109012350',
          available: true,
          cabinetUserId: 12465070,
          friendCount: 27,
          friendsUpdatedAt: new Date().toISOString(),
        },
      ]),
    } as never,
    {
      get: jest.fn().mockResolvedValue({
        epoch: 1,
        botAllowlist: null,
        enabledClaimFlows: ['qr_identity', 'manual_update'],
        claimCanaryByFlow: {},
      }),
      isClaimFlowEnabled: jest.fn().mockReturnValue(true),
    } as never,
    { run: jest.fn() } as never,
    {} as never,
    undefined,
    undefined,
    undefined,
    friendshipPool as never,
  );
  return {
    service,
    friendshipPool,
    getInserted: () => insertedValues,
  };
}

describe('JobService update_score stale-snapshot race protection', () => {
  it('routes cabinet-bound users through cabinet preparation when pool has no active lease', async () => {
    const { service, getInserted } = createRoutingHarness({
      freshBot: '336560109012350',
      cabinetUserId: 12156242,
      pooledBot: null,
    });

    await service.create({
      friendCode: '483290534357810',
      jobType: 'update_score',
      source: 'user_sync',
      cancelActiveJobs: false,
    });

    expect(getInserted()).toMatchObject({
      botUserFriendCode: null,
      routing: {
        assignmentMode: 'claim',
        deliveryMode: 'shared',
      },
      cabinetFriendship: {
        status: 'pending',
      },
    });
  });

  it('reuses a warm leased cabinet_temp connection from Friendship Lease Pool with zero addRival', async () => {
    const { service, friendshipPool, getInserted } = createRoutingHarness({
      freshBot: '336560109012350',
      cabinetUserId: 12156242,
      pooledBot: { botFriendCode: '336560109012350', kind: 'cabinet_temp' },
    });

    await service.create({
      friendCode: '483290534357810',
      jobType: 'update_score',
      source: 'user_sync',
      cancelActiveJobs: false,
    });

    expect(friendshipPool?.tryAcquireActiveBot).toHaveBeenCalledTimes(1);
    expect(getInserted()).toMatchObject({
      botUserFriendCode: '336560109012350',
      routing: {
        assignmentMode: 'pinned',
        deliveryMode: 'pinned',
      },
      cabinetFriendship: {
        status: 'not_required',
      },
    });
  });

  it('keeps unbound manual-friend users pinned with not_required when present in a <=5m bot snapshot', async () => {
    const { service, getInserted } = createRoutingHarness({
      freshBot: '336560109012350',
      cabinetUserId: null,
    });

    await service.create({
      friendCode: '999999999999999',
      jobType: 'update_score',
      source: 'user_sync',
      cancelActiveJobs: false,
    });

    expect(getInserted()).toMatchObject({
      botUserFriendCode: '336560109012350',
      routing: {
        assignmentMode: 'pinned',
        deliveryMode: 'pinned',
      },
      cabinetFriendship: {
        status: 'not_required',
      },
    });
  });

  it('refuses stale <=5m snapshot fallback when pool knows the friendship is evicting or absent', async () => {
    const { service, friendshipPool } = createRoutingHarness({
      freshBot: '336560109012350',
      cabinetUserId: null,
      pooledBot: null,
      snapshotBotAllowed: false,
    });

    await expect(
      service.create({
        friendCode: '999999999999999',
        jobType: 'update_score',
        source: 'user_sync',
        cancelActiveJobs: false,
      }),
    ).rejects.toMatchObject({
      response: { code: 'needs_friendship' },
    });
    expect(friendshipPool?.tryAcquireSnapshotBot).toHaveBeenCalledTimes(1);
  });
});
