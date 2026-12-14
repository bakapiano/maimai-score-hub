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

function createSharedRedis() {
  const store = new Map<string, string>();
  return {
    key: jest.fn((k: string) => `test:${k}`),
    setNx: jest.fn((k: string, val: string) => {
      if (store.has(k)) {
        return Promise.resolve(false);
      }
      store.set(k, val);
      return Promise.resolve(true);
    }),
    setJson: jest.fn((k: string, val: unknown) => {
      store.set(k, JSON.stringify(val));
      return Promise.resolve(undefined);
    }),
    getJson: jest.fn((k: string) => {
      const raw = store.get(k);
      return Promise.resolve(raw ? (JSON.parse(raw) as unknown) : null);
    }),
    compareAndSetJson: jest.fn(
      (k: string, expected: unknown, value: unknown) => {
        if (store.get(k) === JSON.stringify(expected)) {
          store.set(k, JSON.stringify(value));
          return Promise.resolve(true);
        }
        return Promise.resolve(false);
      },
    ),
    store,
  };
}

describe('SdgbJobDispatcher shared Redis add_rival recovery (C6)', () => {
  it('resolves terminal add_rival outcome across replicas via shared Redis state', async () => {
    const redis = createSharedRedis();
    const natsRpcA = {
      addRival: jest.fn().mockResolvedValue({
        returnCode1: 1,
        returnCode2: 0,
      }),
    };
    const natsRpcB = {
      addRival: jest.fn(),
    };
    const replicaA = new SdgbJobDispatcher(natsRpcA as never, redis as never);
    const replicaB = new SdgbJobDispatcher(natsRpcB as never, redis as never);

    const enqueued = await replicaA.enqueueAddRival(
      { botCabinetUserId: 10, targetCabinetUserId: 20 },
      { idempotencyKey: 'dxnet:job-c6:delivery:1:bot:bot-a:add-rival' },
    );
    // Let Replica A's promise settle into Redis
    await replicaA.waitForTerminal(enqueued.id);

    // Replica B has an empty local map and resolves the shared Redis record by jobId
    const terminalOnB = await replicaB.waitForTerminal(enqueued.id, {
      idempotencyKey: 'dxnet:job-c6:delivery:1:bot:bot-a:add-rival',
    });
    expect(terminalOnB).toMatchObject({
      id: enqueued.id,
      status: 'completed',
      result: { returnCode1: 1, returnCode2: 0 },
    });
    expect(natsRpcB.addRival).not.toHaveBeenCalled();
  });

  it('returns explicit outcomeUnknown view when an abandoned owner expires instead of throwing', async () => {
    const redis = createSharedRedis();
    const idemKey = 'dxnet:job-expired:delivery:1:bot:bot-a:add-rival';
    const jobId = 'nats:dead-replica-a';
    redis.store.set(
      `test:sdgb:add-rival:job:${jobId}`,
      JSON.stringify({ idempotencyKey: idemKey }),
    );
    redis.store.set(
      `test:sdgb:add-rival:idem:${idemKey}`,
      JSON.stringify({
        status: 'running',
        jobId,
        idempotencyKey: idemKey,
        startedAtMs: Date.now() - 200_000,
        expiresAtMs: Date.now() - 1_000,
        payload: { botCabinetUserId: 10, targetCabinetUserId: 20 },
        requesterTag: null,
        priority: 0,
      }),
    );

    const replicaB = new SdgbJobDispatcher(
      { addRival: jest.fn() } as never,
      redis as never,
    );
    const terminal = await replicaB.waitForTerminal(jobId, {
      idempotencyKey: idemKey,
    });

    expect(terminal).toMatchObject({
      id: jobId,
      status: 'failed',
      outcomeUnknown: true,
      failureClass: 'outcome_unknown',
      errorCode: 'ADD_RIVAL_OWNER_EXPIRED',
    });
  });
});

describe('SdgbJobDispatcher CAS & claim safety (C-R2-08, C-R2-09)', () => {
  it('retries setNx when key vanishes after failed setNx and never grants ownership without holding the key (C-R2-08)', async () => {
    const redis = createSharedRedis();
    redis.setNx.mockResolvedValueOnce(false);
    const natsRpc = {
      addRival: jest.fn().mockResolvedValue({ returnCode1: 1, returnCode2: 0 }),
    };
    const dispatcher = new SdgbJobDispatcher(natsRpc as never, redis as never);

    const view = await dispatcher.enqueueAddRival(
      { botCabinetUserId: 10, targetCabinetUserId: 20 },
      { idempotencyKey: 'idem-retry-setnx' },
    );
    await dispatcher.waitForTerminal(view.id);

    expect(redis.setNx).toHaveBeenCalledTimes(2);
    expect(natsRpc.addRival).toHaveBeenCalledTimes(1);
  });

  it('prevents expiry observer from overwriting completed result via CAS and rejects jobId mismatch (C-R2-09)', async () => {
    const redis = createSharedRedis();
    const idemKey = 'dxnet:job-cas:delivery:1:bot:bot-a:add-rival';
    const jobId = 'nats:owner-a';
    const running = {
      status: 'running',
      jobId,
      idempotencyKey: idemKey,
      startedAtMs: Date.now() - 200_000,
      expiresAtMs: Date.now() - 1_000,
      payload: { botCabinetUserId: 10, targetCabinetUserId: 20 },
      requesterTag: null,
      priority: 0,
    };
    const completed = {
      status: 'completed',
      jobId,
      idempotencyKey: idemKey,
      view: {
        id: jobId,
        jobType: 'add_rival',
        status: 'completed',
        result: { returnCode1: 1, returnCode2: 0 },
      },
      completedAtMs: Date.now(),
    };
    redis.store.set(
      `test:sdgb:add-rival:job:${jobId}`,
      JSON.stringify({ idempotencyKey: idemKey }),
    );
    redis.store.set(
      `test:sdgb:add-rival:idem:${idemKey}`,
      JSON.stringify(running),
    );

    // Simulate Replica A completing between observer's read and observer's CAS
    redis.compareAndSetJson.mockImplementationOnce(() => {
      redis.store.set(
        `test:sdgb:add-rival:idem:${idemKey}`,
        JSON.stringify(completed),
      );
      return Promise.resolve(false);
    });

    const observer = new SdgbJobDispatcher(
      { addRival: jest.fn() } as never,
      redis as never,
    );
    const resolved = await observer.waitForTerminal(jobId, {
      idempotencyKey: idemKey,
    });
    expect(resolved).toMatchObject({
      id: jobId,
      status: 'completed',
      result: { returnCode1: 1, returnCode2: 0 },
    });

    // Requesting with a mismatched jobId must NOT consume another job's terminal record
    const mismatch = await observer.waitForTerminal('nats:wrong-job-id', {
      idempotencyKey: idemKey,
    });
    expect(mismatch).toMatchObject({
      id: 'nats:wrong-job-id',
      status: 'failed',
      outcomeUnknown: true,
      errorCode: 'ADD_RIVAL_JOB_MISMATCH',
    });
  });
});

describe('SdgbJobDispatcher terminal CAS reconciliation (C-R3-10)', () => {
  it('reconciles committed terminal record after CAS error and throws when Redis remains indeterminate', async () => {
    const redis = createSharedRedis();
    const idemKey = 'dxnet:job-cas-err:delivery:1:bot:bot-a:add-rival';
    const jobId = 'nats:owner-err';
    const running = {
      status: 'running',
      jobId,
      idempotencyKey: idemKey,
      startedAtMs: Date.now() - 200_000,
      expiresAtMs: Date.now() - 1_000,
      payload: { botCabinetUserId: 10, targetCabinetUserId: 20 },
      requesterTag: null,
      priority: 0,
    };
    const completed = {
      status: 'completed',
      jobId,
      idempotencyKey: idemKey,
      view: {
        id: jobId,
        jobType: 'add_rival',
        status: 'completed',
        result: { returnCode1: 1, returnCode2: 0 },
      },
      completedAtMs: Date.now(),
    };
    redis.store.set(
      `test:sdgb:add-rival:job:${jobId}`,
      JSON.stringify({ idempotencyKey: idemKey }),
    );
    redis.store.set(
      `test:sdgb:add-rival:idem:${idemKey}`,
      JSON.stringify(running),
    );

    // Case 1: CAS throws transient Redis error, but owner actually committed `completed`.
    redis.compareAndSetJson.mockImplementationOnce(() => {
      redis.store.set(
        `test:sdgb:add-rival:idem:${idemKey}`,
        JSON.stringify(completed),
      );
      return Promise.reject(new Error('redis timeout'));
    });

    const observer = new SdgbJobDispatcher(
      { addRival: jest.fn() } as never,
      redis as never,
    );
    await expect(
      observer.waitForTerminal(jobId, { idempotencyKey: idemKey }),
    ).resolves.toMatchObject({
      id: jobId,
      status: 'completed',
      result: { returnCode1: 1, returnCode2: 0 },
    });

    // Case 2: CAS throws and all reconciliation reads also fail -> MUST throw, never fabricate candidateView.
    redis.store.set(
      `test:sdgb:add-rival:idem:${idemKey}`,
      JSON.stringify(running),
    );
    redis.compareAndSetJson
      .mockRejectedValueOnce(new Error('redis down'))
      .mockRejectedValueOnce(new Error('redis down'))
      .mockRejectedValueOnce(new Error('redis down'));
    redis.getJson
      .mockResolvedValueOnce({ idempotencyKey: idemKey })
      .mockResolvedValueOnce(running)
      .mockRejectedValueOnce(new Error('redis down'))
      .mockRejectedValueOnce(new Error('redis down'))
      .mockRejectedValueOnce(new Error('redis down'));

    await expect(
      observer.waitForTerminal(jobId, { idempotencyKey: idemKey }),
    ).rejects.toThrow('indeterminate');
  });

  it('fails owner promise instead of returning unconfirmed local view when terminal CAS cannot be confirmed', async () => {
    const redis = createSharedRedis();
    redis.compareAndSetJson.mockRejectedValue(new Error('redis down'));
    const natsRpc = {
      addRival: jest.fn().mockResolvedValue({ returnCode1: 1, returnCode2: 0 }),
    };
    const owner = new SdgbJobDispatcher(natsRpc as never, redis as never);

    const enqueued = await owner.enqueueAddRival(
      { botCabinetUserId: 10, targetCabinetUserId: 20 },
      { idempotencyKey: 'idem-owner-cas-fail' },
    );

    await expect(owner.waitForTerminal(enqueued.id)).rejects.toThrow(
      /indeterminate|not confirmed/,
    );
  });
});

describe('SdgbJobDispatcher tracking eviction on indeterminate CAS (C-R4-05)', () => {
  it('evicts poisoned local tracking entry on indeterminate CAS so subsequent waitForTerminal recovers via Redis (C-R4-05)', async () => {
    const redis = createSharedRedis();
    const idemKey = 'idem-evict-recover';
    // Simulate Redis committing the completed record while the client sees transient errors
    let firstWrite = true;
    redis.compareAndSetJson.mockImplementation(
      (key: string, _expected: unknown, value: unknown) => {
        if (firstWrite) {
          firstWrite = false;
          redis.store.set(key, JSON.stringify(value));
        }
        return Promise.reject(new Error('redis response dropped'));
      },
    );
    redis.getJson
      .mockRejectedValueOnce(new Error('redis down 1'))
      .mockRejectedValueOnce(new Error('redis down 2'))
      .mockRejectedValueOnce(new Error('redis down 3'));

    const natsRpc = {
      addRival: jest.fn().mockResolvedValue({ returnCode1: 1, returnCode2: 0 }),
    };
    const owner = new SdgbJobDispatcher(natsRpc as never, redis as never);

    const enqueued = await owner.enqueueAddRival(
      { botCabinetUserId: 10, targetCabinetUserId: 20 },
      { idempotencyKey: idemKey },
    );

    await expect(
      owner.waitForTerminal(enqueued.id, { idempotencyKey: idemKey }),
    ).rejects.toThrow('indeterminate');

    // Redis is now healthy again; retrying waitForTerminal on the SAME dispatcher resolves cleanly.
    const recovered = await owner.waitForTerminal(enqueued.id, {
      idempotencyKey: idemKey,
    });
    expect(recovered).toMatchObject({
      id: enqueued.id,
      status: 'completed',
      result: { returnCode1: 1, returnCode2: 0 },
    });
  });
});
