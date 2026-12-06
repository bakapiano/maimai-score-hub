import { SdgbJobDispatcher, SdgbJobFailedError } from './sdgb-job.dispatcher';
import { SdgbNatsRpcError } from './sdgb-nats-rpc.service';

describe('SdgbJobDispatcher (SDGB_TRANSPORT=nats)', () => {
  function setup() {
    const jobs = {
      enqueue: jest.fn(),
      waitForTerminal: jest.fn(),
    };
    const natsRpc = {
      isEnabled: jest.fn().mockReturnValue(true),
      scanQr: jest.fn(),
      getRivalHash: jest.fn(),
      getUserMap: jest.fn(),
      addRival: jest.fn(),
    };
    const dispatcher = new SdgbJobDispatcher(jobs as never, natsRpc as never);
    return { jobs, natsRpc, dispatcher };
  }

  it('executes interactive RPCs directly over NATS with zero MongoDB enqueue/polling', async () => {
    const { jobs, natsRpc, dispatcher } = setup();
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
      dispatcher.getRivalHash({ cabinetUserId: 1001 }, { prevHash: 'h1' }),
    ).resolves.toMatchObject({ unchanged: true, hash: 'h1' });
    await expect(
      dispatcher.getUserMap(
        { cabinetUserId: 1001 },
        { prevFingerprint: 'fp1' },
      ),
    ).resolves.toMatchObject({ unchanged: true, fingerprint: 'fp1' });
    await expect(
      dispatcher.addRival({ botCabinetUserId: 1, targetCabinetUserId: 1001 }),
    ).resolves.toMatchObject({ returnCode1: 1, returnCode2: 0 });

    expect(jobs.enqueue).not.toHaveBeenCalled();
    expect(jobs.waitForTerminal).not.toHaveBeenCalled();
  });

  it('deduplicates enqueueAddRival by idempotencyKey and resolves waitForTerminal without DB writes', async () => {
    const { jobs, natsRpc, dispatcher } = setup();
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
    expect(jobs.enqueue).not.toHaveBeenCalled();
    expect(jobs.waitForTerminal).not.toHaveBeenCalled();
  });

  it('maps SdgbNatsRpcError to SdgbJobFailedError preserving outcomeUnknown and failureClass', async () => {
    const { natsRpc, dispatcher } = setup();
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
