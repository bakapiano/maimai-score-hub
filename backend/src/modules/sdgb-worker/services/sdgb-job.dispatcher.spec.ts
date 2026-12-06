import { SdgbJobDispatcher, SdgbJobFailedError } from './sdgb-job.dispatcher';
import { SdgbNatsRpcError } from './sdgb-nats-rpc.service';

describe('SdgbJobDispatcher', () => {
  function setup() {
    const natsRpc = {
      scanQr: jest.fn(),
      getRivalHash: jest.fn(),
      getUserMap: jest.fn(),
      addRival: jest.fn(),
    };
    const dispatcher = new SdgbJobDispatcher(natsRpc as never);
    return { natsRpc, dispatcher };
  }

  it('executes interactive and probe RPCs directly over NATS Core', async () => {
    const { natsRpc, dispatcher } = setup();
    natsRpc.scanQr.mockResolvedValue({
      cabinetUserId: 1001,
      hash: 'h1',
      music: [],
      musicCount: 0,
    });
    natsRpc.getRivalHash.mockResolvedValue({
      unchanged: true,
      hash: 'h1',
      music: [],
      musicCount: 5,
    });
    natsRpc.getUserMap.mockResolvedValue({
      unchanged: true,
      fingerprint: 'fp1',
      distanceSum: 100,
      maps: [],
      mapCount: 2,
    });
    natsRpc.addRival.mockResolvedValue({ returnCode1: 1, returnCode2: 0 });

    await expect(dispatcher.scanQr({ qrCode: 'qr' })).resolves.toMatchObject({
      cabinetUserId: 1001,
    });
    await expect(
      dispatcher.getRivalHash(
        { cabinetUserId: 1001 },
        { prevHash: 'h1', timeoutMs: 1000 },
      ),
    ).resolves.toMatchObject({ unchanged: true, hash: 'h1', musicCount: 5 });
    expect(natsRpc.getRivalHash).toHaveBeenCalledWith(
      { cabinetUserId: 1001, prevHash: 'h1' },
      { timeoutMs: 1000, idempotencyKey: undefined },
    );

    await expect(
      dispatcher.getUserMap(
        { cabinetUserId: 1001 },
        { prevFingerprint: 'fp1' },
      ),
    ).resolves.toMatchObject({ unchanged: true, fingerprint: 'fp1' });
    await expect(
      dispatcher.addRival({ botCabinetUserId: 1, targetCabinetUserId: 1001 }),
    ).resolves.toMatchObject({ returnCode1: 1, returnCode2: 0 });
  });

  it('deduplicates enqueueAddRival by idempotencyKey and resolves waitForTerminal directly', async () => {
    const { natsRpc, dispatcher } = setup();
    natsRpc.addRival.mockResolvedValue({
      returnCode1: 1,
      returnCode2: 0,
      workerMeta: {
        workerId: 'azure-1',
        workerClass: 'stable',
        networkEpoch: 1,
        publicIp: '',
      },
    });

    const first = await dispatcher.enqueueAddRival(
      { botCabinetUserId: 1, targetCabinetUserId: 2 },
      { idempotencyKey: 'idem-add-1' },
    );
    const second = await dispatcher.enqueueAddRival(
      { botCabinetUserId: 1, targetCabinetUserId: 2 },
      { idempotencyKey: 'idem-add-1' },
    );
    expect(first.id).toBe(second.id);
    expect(first.id).toMatch(/^nats:/);

    const terminal = await dispatcher.waitForTerminal(first.id);
    expect(terminal.status).toBe('completed');
    expect(terminal.result).toEqual({ returnCode1: 1, returnCode2: 0 });
    expect(natsRpc.addRival).toHaveBeenCalledTimes(1);
  });

  it('returns failed terminal view on addRivalTerminal error preserving outcomeUnknown', async () => {
    const { natsRpc, dispatcher } = setup();
    natsRpc.addRival.mockRejectedValue(
      new SdgbNatsRpcError({
        code: 'ADD_RIVAL_TIMEOUT',
        message: 'timed out',
        failureClass: 'outcome_unknown',
        outcomeUnknown: true,
      }),
    );

    const terminal = await dispatcher.addRivalTerminal(
      { botCabinetUserId: 1, targetCabinetUserId: 2 },
      { idempotencyKey: 'idem-timeout' },
    );
    expect(terminal).toMatchObject({
      status: 'failed',
      errorCode: 'ADD_RIVAL_TIMEOUT',
      outcomeUnknown: true,
      failureClass: 'outcome_unknown',
    });
  });
});

describe('SdgbJobDispatcher error mapping', () => {
  it('maps SdgbNatsRpcError to SdgbJobFailedError preserving outcomeUnknown and failureClass', async () => {
    const natsRpc = { addRival: jest.fn() };
    const dispatcher = new SdgbJobDispatcher(natsRpc as never);
    natsRpc.addRival.mockRejectedValue(
      new SdgbNatsRpcError({
        code: 'ADD_RIVAL_TIMEOUT',
        message: 'timed out',
        failureClass: 'outcome_unknown',
        outcomeUnknown: true,
      }),
    );

    await expect(
      dispatcher.addRival({ botCabinetUserId: 1, targetCabinetUserId: 2 }),
    ).rejects.toMatchObject({
      name: SdgbJobFailedError.name,
      outcomeUnknown: true,
      failureClass: 'outcome_unknown',
    });
  });
});
