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
