import { DxnetCabinetPreparationService } from './dxnet-cabinet-preparation.service';

describe('DxnetCabinetPreparationService idempotency', () => {
  it('keys add-rival by delivery epoch and Bot rather than BullMQ attempt', async () => {
    const sdgb = {
      enqueueAddRival: jest.fn().mockResolvedValue({ id: 'sdgb-1' }),
    };
    const service = new DxnetCabinetPreparationService(
      {} as never,
      {} as never,
      {} as never,
      sdgb as never,
    );
    const subject = service as unknown as {
      enqueueOrReuseAddRival(
        job: Record<string, unknown>,
        execution: { deliveryEpoch: number; attemptsStarted: number },
        botFriendCode: string,
        botCabinetUserId: number,
        targetCabinetUserId: number,
      ): Promise<string>;
    };

    await expect(
      subject.enqueueOrReuseAddRival(
        {
          id: 'job-1',
          priority: 2,
          cabinetFriendship: { sdgbJobId: null },
        },
        { deliveryEpoch: 4, attemptsStarted: 7 },
        'bot-a',
        100,
        200,
      ),
    ).resolves.toBe('sdgb-1');
    expect(sdgb.enqueueAddRival).toHaveBeenCalledWith(
      { botCabinetUserId: 100, targetCabinetUserId: 200 },
      expect.objectContaining({
        idempotencyKey: 'dxnet:job-1:delivery:4:bot:bot-a:add-rival',
      }),
    );
  });
});

describe('DxnetCabinetPreparationService fencing & cross-replica recovery (C4, C6)', () => {
  it('rejects preparation when completionPending is true (C4)', async () => {
    const selectBuilder = {
      from: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      limit: jest.fn().mockResolvedValue([
        {
          id: 'job-1',
          status: 'processing',
          completionPending: true,
          routing: { version: 2, deliveryEpoch: 1 },
          execution: {
            deliveryEpoch: 1,
            attemptsStarted: 1,
            workerId: 'w1',
          },
          cabinetFriendship: { status: 'pending' },
        },
      ]),
    };
    const service = new DxnetCabinetPreparationService(
      { db: { select: jest.fn(() => selectBuilder) } } as never,
      {} as never,
      {} as never,
      {} as never,
    );

    await expect(
      service.prepare('job-1', {
        execution: {
          deliveryEpoch: 1,
          attemptsStarted: 1,
          workerId: 'w1',
        },
      }),
    ).rejects.toMatchObject({
      response: { code: 'stale_execution' },
    });
  });

  it('passes idempotencyKey to waitForTerminal and resolves outcomeUnknown to uncertain (C6)', async () => {
    const baseJob = {
      id: 'job-2',
      friendCode: '123456789012345',
      priority: 1,
      status: 'processing',
      completionPending: false,
      botUserFriendCode: 'bot-a',
      routing: { version: 2, deliveryEpoch: 3 },
      execution: { deliveryEpoch: 3, attemptsStarted: 2, workerId: 'w2' },
      cabinetFriendship: {
        status: 'running',
        botFriendCode: 'bot-a',
        sdgbJobId: 'nats:from-replica-a',
      },
    };
    const selectBuilder = {
      from: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      limit: jest.fn().mockResolvedValue([baseJob]),
    };
    const updateBuilder = {
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      returning: jest.fn().mockResolvedValue([baseJob]),
    };
    const sdgb = {
      enqueueAddRival: jest.fn(),
      waitForTerminal: jest.fn().mockResolvedValue({
        id: 'nats:from-replica-a',
        status: 'failed',
        outcomeUnknown: true,
        failureClass: 'outcome_unknown',
        error: 'coordinator expired',
      }),
    };
    const service = new DxnetCabinetPreparationService(
      {
        db: {
          select: jest.fn(() => selectBuilder),
          update: jest.fn(() => updateBuilder),
        },
      } as never,
      { getTargetCabinetUserId: jest.fn().mockResolvedValue(200) } as never,
      {
        getByFriendCode: jest.fn().mockResolvedValue({ cabinetUserId: 100 }),
      } as never,
      sdgb as never,
    );

    const result = await service.prepare('job-2', {
      execution: {
        deliveryEpoch: 3,
        attemptsStarted: 2,
        workerId: 'w2',
      },
    });

    expect(sdgb.enqueueAddRival).not.toHaveBeenCalled();
    expect(sdgb.waitForTerminal).toHaveBeenCalledWith('nats:from-replica-a', {
      timeoutMs: 90_000,
      idempotencyKey: 'dxnet:job-2:delivery:3:bot:bot-a:add-rival',
    });
    expect(result).toEqual({ status: 'uncertain' });
  });
});

interface MockUpdateBuilder {
  set: jest.Mock;
  where: jest.Mock;
  returning: jest.Mock;
}

function createZeroZeroHarness(input: {
  job: Record<string, unknown>;
  selectResults: unknown[][];
  botFriendCount?: number;
  returnCode1?: number;
  returnCode2?: number;
}) {
  let selectIdx = 0;
  const selectBuilder = {
    from: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    limit: jest.fn(() =>
      Promise.resolve(input.selectResults[selectIdx++] ?? []),
    ),
  };
  const updateSets: Array<Record<string, unknown>> = [];
  const updateBuilder: MockUpdateBuilder = {
    set: jest.fn((values: Record<string, unknown>) => {
      updateSets.push(values);
      return updateBuilder;
    }),
    where: jest.fn().mockReturnThis(),
    returning: jest.fn().mockResolvedValue([input.job]),
  };
  const sdgb = {
    enqueueAddRival: jest.fn().mockResolvedValue({ id: 'nats:rc-1' }),
    waitForTerminal: jest.fn().mockResolvedValue({
      id: 'nats:rc-1',
      status: 'completed',
      result: {
        returnCode1: input.returnCode1 ?? 0,
        returnCode2: input.returnCode2 ?? 0,
      },
      error: null,
    }),
  };
  const service = new DxnetCabinetPreparationService(
    {
      db: {
        select: jest.fn(() => selectBuilder),
        update: jest.fn(() => updateBuilder),
      },
    } as never,
    {
      getTargetCabinetUserId: jest.fn().mockResolvedValue(11544403),
    } as never,
    {
      getByFriendCode: jest.fn().mockResolvedValue({
        cabinetUserId: 12465070,
        friendCount: input.botFriendCount ?? 27,
      }),
    } as never,
    sdgb as never,
  );
  return { service, sdgb, updateSets };
}

describe('DxnetCabinetPreparationService returnCode classification', () => {
  function createPrepareHarness(input: {
    botFriendCount: number;
    returnCode1: number;
    returnCode2: number;
  }) {
    const baseJob = {
      id: 'job-rc',
      friendCode: '867338186751434',
      priority: 1,
      status: 'processing',
      completionPending: false,
      botUserFriendCode: '336560109012350',
      routing: { version: 2, deliveryEpoch: 1 },
      execution: { deliveryEpoch: 1, attemptsStarted: 1, workerId: 'w1' },
      cabinetFriendship: {
        status: 'pending',
        botFriendCode: '336560109012350',
        sdgbJobId: null,
      },
    };
    return createZeroZeroHarness({
      job: baseJob,
      selectResults: [[baseJob]],
      botFriendCount: input.botFriendCount,
      returnCode1: input.returnCode1,
      returnCode2: input.returnCode2,
    });
  }

  it.each([
    [2, 1],
    [2, 2],
    [1, 1],
    [1, 0],
  ])('marks ready when returnCode1=%i returnCode2=%i', async (rc1, rc2) => {
    const { service, updateSets } = createPrepareHarness({
      botFriendCount: 30,
      returnCode1: rc1,
      returnCode2: rc2,
    });
    const result = await service.prepare('job-rc', {
      execution: { deliveryEpoch: 1, attemptsStarted: 1, workerId: 'w1' },
    });
    expect(result).toEqual({ status: 'ready' });
    expect(updateSets.at(-1)?.status).toBeUndefined();
    expect(updateSets.at(-1)?.errorCode).toBeUndefined();
  });

  it('fails fast with cabinet_friend_limit_reached on (0, 0) when bot is not full', async () => {
    const { service, updateSets } = createPrepareHarness({
      botFriendCount: 30,
      returnCode1: 0,
      returnCode2: 0,
    });
    const result = await service.prepare('job-rc', {
      execution: { deliveryEpoch: 1, attemptsStarted: 1, workerId: 'w1' },
    });
    expect(result).toEqual({ status: 'failed' });
    expect(updateSets.at(-1)).toMatchObject({
      status: 'failed',
      errorCode: 'cabinet_friend_limit_reached',
      runAt: null,
    });
  });

  it('fails with cabinet_friendship_failed on (0, 0) when bot itself is near 100 friends', async () => {
    const { service, updateSets } = createPrepareHarness({
      botFriendCount: 98,
      returnCode1: 0,
      returnCode2: 0,
    });
    const result = await service.prepare('job-rc', {
      execution: { deliveryEpoch: 1, attemptsStarted: 1, workerId: 'w1' },
    });
    expect(result).toEqual({ status: 'failed' });
    expect(updateSets.at(-1)).toMatchObject({
      status: 'failed',
      errorCode: 'cabinet_friendship_failed',
      runAt: null,
    });
  });
});

function makeIdentityJob(id: string, identityAttemptId: string) {
  return {
    id,
    friendCode: null,
    jobType: 'get_full_friend_list',
    priority: 1,
    status: 'processing',
    completionPending: false,
    botUserFriendCode: '336560109012350',
    routing: { version: 2, deliveryEpoch: 1 },
    execution: { deliveryEpoch: 1, attemptsStarted: 1, workerId: 'w1' },
    context: {
      purpose: 'cabinet_binding_resolution',
      identityAttemptId,
    },
    cabinetFriendship: {
      status: 'pending',
      botFriendCode: '336560109012350',
      sdgbJobId: null,
    },
  };
}

describe('DxnetCabinetPreparationService already-friend (0, 0) & fast-skip', () => {
  it('marks identity resolution jobs uncertain on (0, 0) and clears beforeFriendCodes', async () => {
    const identityJob = makeIdentityJob('job-id-00', 'attempt-00');
    const { service, updateSets } = createZeroZeroHarness({
      job: identityJob,
      selectResults: [
        [identityJob],
        [{ cabinetUserId: 11544403, expectedFriendCode: '223692109830390' }],
        [
          {
            friends: [{ friendCode: '999999999999999' }],
            friendsSnapshotUpdatedAt: new Date(Date.now() - 10 * 60_000),
          },
        ],
      ],
    });

    const result = await service.prepare('job-id-00', {
      execution: { deliveryEpoch: 1, attemptsStarted: 1, workerId: 'w1' },
    });

    expect(result).toEqual({ status: 'uncertain' });
    expect(updateSets).toContainEqual({
      botUserFriendCode: '336560109012350',
      beforeFriendCodes: null,
    });
    expect(updateSets.at(-1)?.status).toBeUndefined();
    expect(updateSets.at(-1)?.errorCode).toBeUndefined();
  });

  it('skips addRival for cabinet_binding when expectedFriendCode is in fresh snapshot', async () => {
    const identityJob = makeIdentityJob('job-id-skip', 'attempt-skip');
    const { service, sdgb, updateSets } = createZeroZeroHarness({
      job: identityJob,
      selectResults: [
        [identityJob],
        [{ cabinetUserId: 11544403, expectedFriendCode: '223692109830390' }],
        [
          {
            friends: [{ friendCode: '223692109830390' }],
            friendsSnapshotUpdatedAt: new Date(Date.now() - 60_000),
          },
        ],
      ],
    });

    const result = await service.prepare('job-id-skip', {
      execution: { deliveryEpoch: 1, attemptsStarted: 1, workerId: 'w1' },
    });

    expect(result).toEqual({ status: 'ready' });
    expect(sdgb.enqueueAddRival).not.toHaveBeenCalled();
    expect(sdgb.waitForTerminal).not.toHaveBeenCalled();
    expect(updateSets).toContainEqual({
      botUserFriendCode: '336560109012350',
      beforeFriendCodes: null,
    });
  });

  it('marks update_score uncertain on (0, 0) when friendCode is in bot snapshot', async () => {
    const scoreJob = {
      ...makeIdentityJob('job-score-known', 'ignored'),
      friendCode: '223692109830390',
      jobType: 'update_score',
      context: null,
    };
    const { service, updateSets } = createZeroZeroHarness({
      job: scoreJob,
      selectResults: [
        [scoreJob],
        [
          {
            friends: [{ friendCode: '223692109830390' }],
            friendsSnapshotUpdatedAt: new Date(Date.now() - 10 * 60_000),
          },
        ],
      ],
    });

    const result = await service.prepare('job-score-known', {
      execution: { deliveryEpoch: 1, attemptsStarted: 1, workerId: 'w1' },
    });

    expect(result).toEqual({ status: 'uncertain' });
    expect(updateSets.at(-1)?.status).toBeUndefined();
    expect(updateSets.at(-1)?.errorCode).toBeUndefined();
  });
});

describe('DxnetCabinetPreparationService bad-connection force self-heal', () => {
  it('re-runs addRival with :heal key when force=true on a not_required pooled job', async () => {
    const pooledJob = {
      ...makeIdentityJob('job-heal-1', 'ignored'),
      friendCode: '483290534357810',
      jobType: 'update_score',
      context: null,
      cabinetFriendship: {
        status: 'not_required',
        botFriendCode: '336560109012350',
        sdgbJobId: null,
      },
    };
    const { service, sdgb } = createZeroZeroHarness({
      job: pooledJob,
      selectResults: [[pooledJob]],
      returnCode1: 2,
      returnCode2: 1,
    });

    const result = await service.prepare('job-heal-1', {
      execution: { deliveryEpoch: 1, attemptsStarted: 1, workerId: 'w1' },
      force: true,
    });

    expect(result).toEqual({ status: 'ready' });
    expect(sdgb.enqueueAddRival).toHaveBeenCalledWith(
      { botCabinetUserId: 12465070, targetCabinetUserId: 11544403 },
      expect.objectContaining({
        idempotencyKey:
          'dxnet:job-heal-1:delivery:1:bot:336560109012350:add-rival:heal',
      }),
    );
  });

  it('returns not_required on force=true when user has no cabinetUserId', async () => {
    const unboundJob = {
      ...makeIdentityJob('job-heal-unbound', 'ignored'),
      friendCode: '999999999999999',
      jobType: 'update_score',
      context: null,
      cabinetFriendship: {
        status: 'not_required',
        botFriendCode: '336560109012350',
        sdgbJobId: null,
      },
    };
    const selectBuilder = {
      from: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      limit: jest.fn().mockResolvedValue([unboundJob]),
    };
    const sdgb = { enqueueAddRival: jest.fn(), waitForTerminal: jest.fn() };
    const service = new DxnetCabinetPreparationService(
      { db: { select: jest.fn(() => selectBuilder) } } as never,
      { getTargetCabinetUserId: jest.fn().mockResolvedValue(null) } as never,
      {
        getByFriendCode: jest.fn().mockResolvedValue({
          cabinetUserId: 12465070,
          friendCount: 27,
        }),
      } as never,
      sdgb as never,
    );

    const result = await service.prepare('job-heal-unbound', {
      execution: { deliveryEpoch: 1, attemptsStarted: 1, workerId: 'w1' },
      force: true,
    });

    expect(result).toEqual({ status: 'not_required' });
    expect(sdgb.enqueueAddRival).not.toHaveBeenCalled();
  });
});
