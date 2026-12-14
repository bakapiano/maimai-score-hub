import { PgDialect } from 'drizzle-orm/pg-core';

import { JobQueueService } from './job-queue.service';

function redisMock(cursor: unknown = null) {
  const store = new Map<string, unknown>();
  return {
    key: jest.fn((key: string) => key),
    getJson: jest.fn((key: string) => {
      if (key === 'dxnet:queue-repair-cursor') {
        return Promise.resolve(cursor);
      }
      return Promise.resolve(store.get(key) ?? null);
    }),
    setJson: jest.fn((key: string, value: unknown) => {
      store.set(key, value);
      return Promise.resolve(undefined);
    }),
    del: jest.fn((key: string) => {
      store.delete(key);
      return Promise.resolve(1);
    }),
    store,
  };
}

function natsMock() {
  const publish = jest.fn().mockResolvedValue({ seq: 42, duplicate: false });
  const streams = {
    info: jest.fn().mockResolvedValue({ config: { name: 'DXNET_JOBS' } }),
    add: jest.fn().mockResolvedValue({}),
    getMessage: jest.fn().mockRejectedValue(new Error('404 no message found')),
    deleteMessage: jest.fn().mockResolvedValue(true),
  };
  const nc = {
    jetstream: jest.fn(() => ({ publish })),
    jetstreamManager: jest.fn().mockResolvedValue({ streams }),
  };
  return {
    getConnection: jest.fn().mockResolvedValue(nc),
    publish,
    streams,
  };
}

describe('JobQueueService JetStream enqueue & wake', () => {
  it('publishes shared and pinned deliveries with msgID and tracks stream seq', async () => {
    const redis = redisMock();
    const nats = natsMock();
    const service = new JobQueueService(
      {} as never,
      {} as never,
      redis as never,
      nats as never,
      {
        get: jest
          .fn()
          .mockImplementation((_key: string, fallback?: unknown) => fallback),
      } as never,
    );

    await service.enqueueWorkerJob({
      id: 'job-shared',
      status: 'queued',
      botUserFriendCode: null,
      routing: {
        version: 2,
        deliveryEpoch: 1,
        lane: 'user_sync',
        assignmentMode: 'claim',
        deliveryMode: 'shared',
      },
    } as never);

    expect(nats.publish).toHaveBeenCalledWith(
      'dxnet.v2.shared.user_sync',
      expect.any(Uint8Array),
      { msgID: 'job-shared-e1' },
    );
    expect(redis.setJson).toHaveBeenCalledWith(
      'dxnet:js-delivery:job-shared-e1',
      { seq: 42, subject: 'dxnet.v2.shared.user_sync' },
      { ttlSeconds: 86_400 },
    );

    await service.promoteOrEnqueueWorkerJob({
      id: 'job-shared',
      status: 'queued',
      botUserFriendCode: null,
      routing: {
        version: 2,
        deliveryEpoch: 1,
        lane: 'user_sync',
        assignmentMode: 'claim',
        deliveryMode: 'shared',
      },
    } as never);

    expect(nats.streams.deleteMessage).toHaveBeenCalledWith('DXNET_JOBS', 42);
    expect(nats.publish).toHaveBeenLastCalledWith(
      'dxnet.v2.shared.user_sync',
      expect.any(Uint8Array),
      { msgID: expect.stringMatching(/^job-shared-e1-w\d+$/) as unknown },
    );
  });
});

describe('JobQueueService wake generation promotion (C3)', () => {
  it('publishes under new deliveryEpoch before deleting superseded delivery on wake (C3)', async () => {
    const redis = redisMock();
    redis.store.set('dxnet:js-delivery:job-wake-e1', {
      seq: 77,
      subject: 'dxnet.v2.shared.interactive',
    });
    const nats = natsMock();
    const callOrder: string[] = [];
    nats.publish.mockImplementation(() => {
      callOrder.push('publish');
      return Promise.resolve({ seq: 88, duplicate: false });
    });
    nats.streams.deleteMessage.mockImplementation(() => {
      callOrder.push('delete');
      return Promise.resolve(true);
    });

    const service = new JobQueueService(
      {} as never,
      {} as never,
      redis as never,
      nats as never,
      {
        get: jest
          .fn()
          .mockImplementation((_key: string, fallback?: unknown) => fallback),
      } as never,
    );

    const previous = {
      id: 'job-wake',
      status: 'processing',
      botUserFriendCode: null,
      routing: {
        version: 2,
        deliveryEpoch: 1,
        lane: 'interactive',
        assignmentMode: 'claim',
        deliveryMode: 'shared',
      },
    };
    const updated = {
      ...previous,
      status: 'queued',
      routing: { ...previous.routing, deliveryEpoch: 2 },
    };

    await service.promoteOrEnqueueWorkerJob(
      updated as never,
      previous as never,
    );

    expect(callOrder).toEqual(['publish', 'delete']);
    expect(nats.publish).toHaveBeenCalledWith(
      'dxnet.v2.shared.interactive',
      expect.any(Uint8Array),
      { msgID: 'job-wake-e2' },
    );
    expect(nats.streams.deleteMessage).toHaveBeenCalledWith('DXNET_JOBS', 77);
  });

  it('ignores JetStream "sequence N not found" errors when removing already-acked deliveries', async () => {
    const redis = redisMock();
    redis.store.set('dxnet:js-delivery:job-done-e1', {
      seq: 65,
      subject: 'dxnet.v2.shared.interactive',
    });
    const nats = natsMock();
    nats.streams.deleteMessage.mockRejectedValueOnce(
      new Error('sequence 65 not found'),
    );
    const service = new JobQueueService(
      {} as never,
      {} as never,
      redis as never,
      nats as never,
      {
        get: jest
          .fn()
          .mockImplementation((_key: string, fallback?: unknown) => fallback),
      } as never,
    );

    await expect(
      service.removeCurrentDelivery({
        id: 'job-done',
        status: 'failed',
        botUserFriendCode: null,
        routing: {
          version: 2,
          deliveryEpoch: 1,
          lane: 'interactive',
          assignmentMode: 'claim',
          deliveryMode: 'shared',
        },
      } as never),
    ).resolves.toBeUndefined();
    expect(redis.del).toHaveBeenCalledWith('dxnet:js-delivery:job-done-e1');
  });
});

describe('JobQueueService claim repair', () => {
  it('clears the complete claim assignment before rebuilding a shared delivery', async () => {
    const snapshot = {
      id: 'job-1',
      status: 'queued',
      botUserFriendCode: 'bot-a',
      routing: {
        version: 2,
        deliveryEpoch: 3,
        lane: 'user_sync',
        assignmentMode: 'claim',
        deliveryMode: 'shared',
      },
      execution: {
        deliveryEpoch: 3,
        attemptsStarted: 2,
        workerId: 'worker-a',
      },
      cabinetFriendship: {
        status: 'running',
        botFriendCode: 'bot-a',
        deliveryEpoch: 3,
        attemptsStarted: 2,
        sdgbJobId: 'sdgb-1',
        lastError: 'old error',
      },
      createdAt: new Date('2026-08-09T00:00:00.000Z'),
    };
    const selectBuilder = {
      from: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockResolvedValue([snapshot]),
    };
    let capturedSet: Record<string, unknown> | null = null;
    const updateBuilder: {
      set: jest.Mock;
      where: jest.Mock;
      returning: jest.Mock;
    } = {
      set: jest.fn((patch: Record<string, unknown>) => {
        capturedSet = patch;
        return updateBuilder;
      }),
      where: jest.fn().mockReturnThis(),
      returning: jest.fn().mockResolvedValue([
        {
          ...snapshot,
          botUserFriendCode: null,
          routing: { ...snapshot.routing, deliveryEpoch: 4 },
          execution: null,
          cabinetFriendship: {
            status: 'pending',
            botFriendCode: null,
            deliveryEpoch: null,
            attemptsStarted: null,
            sdgbJobId: null,
            lastError: null,
          },
        },
      ]),
    };
    const pg = {
      db: {
        select: jest.fn(() => selectBuilder),
        update: jest.fn(() => updateBuilder),
      },
    };
    const service = new JobQueueService(
      pg as never,
      {} as never,
      redisMock() as never,
      natsMock() as never,
      {
        get: jest
          .fn()
          .mockImplementation((_key: string, fallback?: unknown) => fallback),
      } as never,
    );
    const enqueueWorkerJob = jest.fn().mockResolvedValue(undefined);
    Object.assign(service, { enqueueWorkerJob });
    const subject = service as unknown as {
      repairMissingQueuedJobs(): Promise<void>;
    };

    await subject.repairMissingQueuedJobs();

    expect(pg.db.update).toHaveBeenCalledTimes(1);
    expect(capturedSet).toMatchObject({
      botUserFriendCode: null,
      execution: null,
      routing: expect.objectContaining({ deliveryEpoch: 4 }) as unknown,
      cabinetFriendship: {
        status: 'pending',
        botFriendCode: null,
        deliveryEpoch: null,
        attemptsStarted: null,
        sdgbJobId: null,
        lastError: null,
      },
    });
    expect(enqueueWorkerJob).toHaveBeenCalledTimes(1);
  });
});

describe('JobQueueService repair scan fairness', () => {
  it('scans past healthy deliveries to find a later missing delivery', async () => {
    const snapshots = ['healthy', 'missing'].map((id) => ({
      id,
      status: 'queued',
      botUserFriendCode: null,
      routing: {
        version: 2,
        deliveryEpoch: 1,
        lane: 'background',
        assignmentMode: 'claim',
        deliveryMode: 'shared',
      },
      cabinetFriendship: { status: 'pending' },
      createdAt: new Date('2026-08-09T00:00:00.000Z'),
    }));
    const limitMock = jest.fn((value: number) =>
      Promise.resolve(snapshots.slice(0, value)),
    );
    const selectBuilder = {
      from: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      limit: limitMock,
    };
    const updateBuilder = {
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      returning: jest.fn().mockResolvedValue([
        {
          ...snapshots[1],
          routing: { ...snapshots[1].routing, deliveryEpoch: 2 },
        },
      ]),
    };
    const pg = {
      db: {
        select: jest.fn(() => selectBuilder),
        update: jest.fn(() => updateBuilder),
      },
    };
    const redis = redisMock();
    redis.store.set('dxnet:js-delivery:healthy-e1', {
      seq: 101,
      subject: 'dxnet.v2.shared.background',
    });
    const nats = natsMock();
    nats.streams.getMessage.mockImplementation(
      (_stream: string, opts: { seq: number }) =>
        opts.seq === 101
          ? Promise.resolve({ seq: 101 })
          : Promise.reject(new Error('404 no message found')),
    );
    const service = new JobQueueService(
      pg as never,
      {} as never,
      redis as never,
      nats as never,
      {
        get: jest
          .fn()
          .mockImplementation((key: string, fallback?: unknown) =>
            key === 'DXNET_QUEUE_REPAIR_BATCH_SIZE' ? 1 : fallback,
          ),
      } as never,
    );
    const enqueueWorkerJob = jest.fn().mockResolvedValue(undefined);
    Object.assign(service, { enqueueWorkerJob });

    await (
      service as unknown as { repairMissingQueuedJobs(): Promise<void> }
    ).repairMissingQueuedJobs();

    expect(limitMock).toHaveBeenCalledWith(1_000);
    expect(pg.db.update).toHaveBeenCalledTimes(1);
    expect(enqueueWorkerJob).toHaveBeenCalledTimes(1);
  });
});

describe('JobQueueService deadline fencing', () => {
  it('rechecks the deadline and completion intent in the terminal CAS', async () => {
    const deadlineAt = new Date('2026-08-09T00:00:00.000Z');
    const job = {
      id: 'deadline-job',
      status: 'processing',
      completionPending: false,
      deadlineAt,
      routing: {
        version: 2,
        deliveryEpoch: 4,
        lane: 'user_sync',
        assignmentMode: 'claim',
        deliveryMode: 'shared',
      },
    };
    let capturedSelectWhere: unknown = null;
    const selectBuilder: {
      from: jest.Mock;
      where: jest.Mock;
      limit: jest.Mock;
    } = {
      from: jest.fn(() => selectBuilder),
      where: jest.fn((pred: unknown) => {
        capturedSelectWhere = pred;
        return selectBuilder;
      }),
      limit: jest.fn().mockResolvedValue([job]),
    };
    let capturedSet: Record<string, unknown> | null = null;
    let capturedUpdateWhere: unknown = null;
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
        capturedUpdateWhere = pred;
        return updateBuilder;
      }),
      returning: jest.fn().mockResolvedValue([]),
    };
    const pg = {
      db: {
        select: jest.fn(() => selectBuilder),
        update: jest.fn(() => updateBuilder),
      },
    };
    const service = new JobQueueService(
      pg as never,
      {} as never,
      redisMock() as never,
      natsMock() as never,
      {
        get: jest
          .fn()
          .mockImplementation((_key: string, fallback?: unknown) => fallback),
      } as never,
    );

    await (
      service as unknown as { sweepDeadlines(): Promise<void> }
    ).sweepDeadlines();

    expect(pg.db.select).toHaveBeenCalledTimes(1);
    expect(pg.db.update).toHaveBeenCalledTimes(1);
    expect(capturedSet).toMatchObject({
      status: 'failed',
      errorCode: 'job_deadline_exceeded',
      completionPending: false,
      runAt: null,
    });
    const dialect = new PgDialect();
    const selectQuery = dialect.sqlToQuery(capturedSelectWhere as never);
    expect(selectQuery.sql).toContain('"jobs"."completion_pending" =');
    expect(selectQuery.params).toContain(false);
    const updateQuery = dialect.sqlToQuery(capturedUpdateWhere as never);
    expect(updateQuery.sql).toContain('"jobs"."completion_pending" =');
    expect(updateQuery.params).toContain(false);
  });
});
