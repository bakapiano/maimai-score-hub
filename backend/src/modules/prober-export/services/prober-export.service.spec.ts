/* eslint-disable max-lines-per-function, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access */
import { PgDialect } from 'drizzle-orm/pg-core';

import { providerDefault } from '../prober-export.types';
import {
  classifyProberExportError,
  ProberExportService,
} from './prober-export.service';

function makeSelectBuilder(rows: unknown[]) {
  const builder: Record<string, jest.Mock> & PromiseLike<unknown[]> = {
    from: jest.fn(() => builder),
    where: jest.fn(() => builder),
    orderBy: jest.fn(() => builder),
    limit: jest.fn(() => builder),
    then: (onfulfilled, onrejected) =>
      Promise.resolve(rows).then(onfulfilled, onrejected),
  } as never;
  return builder;
}

function makeInsertBuilder(returned: unknown[] = []) {
  const builder: Record<string, jest.Mock> & PromiseLike<unknown[]> = {
    values: jest.fn(() => builder),
    onConflictDoNothing: jest.fn(() => builder),
    returning: jest.fn().mockResolvedValue(returned),
    then: (onfulfilled, onrejected) =>
      Promise.resolve(returned).then(onfulfilled, onrejected),
  } as never;
  return builder;
}

function makeUpdateBuilder(returned: unknown[] = []) {
  const builder: Record<string, jest.Mock> & PromiseLike<unknown[]> = {
    set: jest.fn(() => builder),
    where: jest.fn(() => builder),
    returning: jest.fn().mockResolvedValue(returned),
    then: (onfulfilled, onrejected) =>
      Promise.resolve(returned).then(onfulfilled, onrejected),
  } as never;
  return builder;
}

function createHarness() {
  const selectQueue: unknown[][] = [];
  const insertQueue: unknown[][] = [];
  const updateQueue: unknown[][] = [];
  const insertBuilders: ReturnType<typeof makeInsertBuilder>[] = [];
  const updateBuilders: ReturnType<typeof makeUpdateBuilder>[] = [];

  const db = {
    select: jest.fn(() => makeSelectBuilder(selectQueue.shift() ?? [])),
    insert: jest.fn(() => {
      const b = makeInsertBuilder(insertQueue.shift() ?? []);
      insertBuilders.push(b);
      return b;
    }),
    update: jest.fn(() => {
      const b = makeUpdateBuilder(updateQueue.shift() ?? []);
      updateBuilders.push(b);
      return b;
    }),
  };
  const pg = { db };

  const users = {
    findByFriendCode: jest.fn().mockResolvedValue(null),
    listUsersWithProberTokens: jest.fn().mockResolvedValue([]),
    clearProberImportToken: jest.fn().mockResolvedValue(undefined),
  };
  const syncs = {
    getExportVersions: jest.fn().mockResolvedValue([]),
    getCurrentExportSnapshot: jest.fn(),
  };
  const leases = {
    run: jest.fn(
      async (_options: unknown, task: (ctx: any) => Promise<any>) => {
        const controller = new AbortController();
        return {
          acquired: true,
          value: await task({
            signal: controller.signal,
            assertActive: () => undefined,
          }),
        };
      },
    ),
  };
  const redis = {
    key: jest.fn((name: string) => `test:${name}`),
    getJson: jest.fn().mockResolvedValue(null),
    setJson: jest.fn().mockResolvedValue(undefined),
    del: jest.fn().mockResolvedValue(1),
    setNx: jest.fn().mockResolvedValue(true),
  };
  const observability = {
    recordJobTimelineEvent: jest.fn(),
  };
  const publish = jest.fn().mockResolvedValue({ seq: 1, duplicate: false });
  const streams = {
    info: jest
      .fn()
      .mockResolvedValue({ config: { name: 'PROBER_EXPORT_JOBS' } }),
    add: jest.fn().mockResolvedValue({}),
  };
  const natsClient = {
    getConnection: jest.fn().mockResolvedValue({
      jetstream: jest.fn(() => ({ publish })),
      jetstreamManager: jest.fn().mockResolvedValue({ streams }),
    }),
  };
  const config = {
    get: jest.fn((_key: string, fallback?: unknown) => fallback),
  };

  const service = new ProberExportService(
    pg as never,
    users as never,
    syncs as never,
    leases as never,
    redis as never,
    observability as never,
    natsClient as never,
    config as never,
  );

  return {
    service,
    pg,
    db,
    selectQueue,
    insertQueue,
    updateQueue,
    insertBuilders,
    updateBuilders,
    users,
    syncs,
    leases,
    redis,
    publish,
  };
}

function makeState(overrides?: {
  friendCode?: string;
  ownerUserId?: string | null;
  divingFishEnabled?: boolean;
  lxnsEnabled?: boolean;
  divingFishLastSuccessVersion?: number | null;
  lxnsLastSuccessVersion?: number | null;
}) {
  return {
    friendCode: overrides?.friendCode ?? '100001',
    ownerUserId: overrides?.ownerUserId ?? null,
    providers: {
      divingFish: {
        ...providerDefault(),
        enabled: overrides?.divingFishEnabled ?? true,
        lastSuccessVersion: overrides?.divingFishLastSuccessVersion ?? 5,
      },
      lxns: {
        ...providerDefault(),
        enabled: overrides?.lxnsEnabled ?? false,
        lastSuccessVersion: overrides?.lxnsLastSuccessVersion ?? null,
      },
    },
    claimToken: null,
    claimUntil: null,
    claimedBy: null,
    heartbeatAt: null,
    nextReconcileAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

describe('ProberExportService', () => {
  describe('reconcileScheduled and reconcile', () => {
    it('skips scheduled tick when another replica already won the Redis tick fence', async () => {
      const { service, redis, leases } = createHarness();
      redis.setNx.mockResolvedValue(false);

      await service.reconcileScheduled();

      expect(redis.setNx).toHaveBeenCalledWith(
        'test:prober-export:reconcile:tick',
        expect.any(String),
        expect.any(Number),
      );
      expect(leases.run).not.toHaveBeenCalled();
    });

    it('runs direct reconcile() without checking the scheduled tick fence', async () => {
      const { service, redis, leases } = createHarness();
      redis.setNx.mockResolvedValue(false);

      await service.reconcile();

      expect(redis.setNx).not.toHaveBeenCalled();
      expect(leases.run).toHaveBeenCalledTimes(1);
    });

    it('performs zero state writes during reconcileOnce and wakes only stale users', async () => {
      const { service, db, selectQueue, syncs, publish, redis } =
        createHarness();
      (service as any).bootstrapComplete = true;
      const upToDate = makeState({
        friendCode: 'fc-ok',
        divingFishEnabled: true,
        divingFishLastSuccessVersion: 5,
      });
      const behind = makeState({
        friendCode: 'fc-behind',
        divingFishEnabled: true,
        divingFishLastSuccessVersion: 4,
      });
      selectQueue.push([upToDate, behind], [], []);
      syncs.getExportVersions.mockResolvedValue([
        { friendCode: 'fc-ok', syncId: 's1', scoreVersion: 5 },
        { friendCode: 'fc-behind', syncId: 's2', scoreVersion: 5 },
      ]);

      await service.reconcile();

      expect(db.update).not.toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
      expect(publish).toHaveBeenCalledTimes(1);
      expect(publish).toHaveBeenCalledWith(
        'prober.export.v1.auto',
        expect.any(Uint8Array),
        expect.objectContaining({
          msgID: expect.stringMatching(/^auto-export-[0-9a-f]+$/),
        }),
      );
      expect(
        JSON.parse(
          Buffer.from(publish.mock.calls[0][1] as Uint8Array).toString('utf8'),
        ),
      ).toEqual({ kind: 'auto', friendCode: 'fc-behind' });
      expect(redis.setJson).not.toHaveBeenCalled();
    });

    it('advances Redis friendCode cursor on full batch and resets cursor on tail batch', async () => {
      const { service, selectQueue, syncs, redis } = createHarness();
      (service as any).bootstrapComplete = true;
      const fullBatch = Array.from({ length: 1000 }, (_, i) =>
        makeState({ friendCode: `fc-${String(i).padStart(4, '0')}` }),
      );
      const lastFc = fullBatch[999].friendCode;
      selectQueue.push(fullBatch, [], []);
      syncs.getExportVersions.mockResolvedValue([]);

      await service.reconcile();

      expect(redis.setJson).toHaveBeenCalledWith(
        'test:prober-export:reconcile:after-fc',
        lastFc,
        { ttlSeconds: 3600 },
      );

      redis.getJson.mockResolvedValueOnce(lastFc);
      selectQueue.push([], [], []);

      await service.reconcile();

      expect(redis.del).toHaveBeenCalledWith(
        'test:prober-export:reconcile:after-fc',
      );
    });
  });

  describe('ensureStateFromUser', () => {
    it('performs zero writes when existing state matches ownerUserId and enabled flags', async () => {
      const { service, users, db, selectQueue } = createHarness();
      const ownerId = '507f1f77bcf86cd799439011';
      const existing = makeState({
        friendCode: 'fc-1',
        ownerUserId: ownerId,
        divingFishEnabled: true,
        lxnsEnabled: false,
      });
      users.findByFriendCode.mockResolvedValue({
        id: ownerId,
        divingFishImportToken: 'df-token',
        lxnsImportToken: null,
      });
      selectQueue.push([existing]);

      const result = await (service as any).ensureStateFromUser('fc-1');

      expect(result).toBe(existing);
      expect(db.update).not.toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('still writes and resets provider cursor when resetProviders is non-empty even if enabled stays true', async () => {
      const { service, users, db, selectQueue, updateQueue, updateBuilders } =
        createHarness();
      const ownerId = '507f1f77bcf86cd799439011';
      const existing = makeState({
        friendCode: 'fc-1',
        ownerUserId: ownerId,
        divingFishEnabled: true,
        lxnsEnabled: false,
        divingFishLastSuccessVersion: 12,
      });
      users.findByFriendCode.mockResolvedValue({
        id: ownerId,
        divingFishImportToken: 'new-df-token',
        lxnsImportToken: null,
      });
      selectQueue.push([existing]);
      updateQueue.push([existing]);

      await (service as any).ensureStateFromUser('fc-1', null, ['divingFish']);

      expect(db.update).toHaveBeenCalledTimes(1);
      const setArg = updateBuilders[0].set.mock.calls[0][0];
      expect(setArg).toHaveProperty('ownerUserId', ownerId);
      expect(setArg).toHaveProperty('providers');
      expect(setArg).not.toHaveProperty('claimToken');
      expect(setArg).not.toHaveProperty('claimUntil');
      expect(setArg).not.toHaveProperty('claimedBy');
      expect(setArg).not.toHaveProperty('heartbeatAt');
    });

    it('inserts new user with ON CONFLICT DO NOTHING and falls back to update on race', async () => {
      const { service, users, db, selectQueue, insertQueue, updateQueue } =
        createHarness();
      const ownerId = '507f1f77bcf86cd799439011';
      const created = makeState({
        friendCode: 'fc-new',
        ownerUserId: ownerId,
        divingFishEnabled: true,
        lxnsEnabled: false,
      });
      users.findByFriendCode.mockResolvedValue({
        id: ownerId,
        divingFishImportToken: 'df-token',
        lxnsImportToken: null,
      });
      selectQueue.push([]);
      // Concurrent insert won -> ON CONFLICT DO NOTHING returns []
      insertQueue.push([]);
      updateQueue.push([created]);

      const result = await (service as any).ensureStateFromUser('fc-new');

      expect(result).toBe(created);
      expect(db.insert).toHaveBeenCalledTimes(1);
      expect(db.update).toHaveBeenCalledTimes(1);
    });
  });

  describe('bootstrapEnabledStates', () => {
    it('batch-diffs existing states with zero N+1 user reads and writes only missing or mismatched rows', async () => {
      const { service, users, db, selectQueue, insertBuilders } =
        createHarness();
      const id1 = '507f1f77bcf86cd799439011';
      const id2 = '507f1f77bcf86cd799439012';
      const id3 = '507f1f77bcf86cd799439013';
      users.listUsersWithProberTokens.mockResolvedValue([
        {
          id: id1,
          friendCode: 'fc-same',
          divingFishImportToken: 'tok1',
          lxnsImportToken: null,
        },
        {
          id: id2,
          friendCode: 'fc-changed',
          divingFishImportToken: 'tok2',
          lxnsImportToken: 'lx2',
        },
        {
          id: id3,
          friendCode: 'fc-missing',
          divingFishImportToken: null,
          lxnsImportToken: 'lx3',
        },
      ]);
      selectQueue.push([
        makeState({
          friendCode: 'fc-same',
          ownerUserId: id1,
          divingFishEnabled: true,
          lxnsEnabled: false,
        }),
        makeState({
          friendCode: 'fc-changed',
          ownerUserId: id2,
          divingFishEnabled: true,
          lxnsEnabled: false,
        }),
      ]);

      await (service as any).bootstrapEnabledStates(
        new AbortController().signal,
      );

      expect(users.findByFriendCode).not.toHaveBeenCalled();
      expect(db.insert).toHaveBeenCalledTimes(1);
      const insertedRows = insertBuilders[0].values.mock.calls[0][0];
      expect(insertedRows).toHaveLength(1);
      expect(insertedRows[0].friendCode).toBe('fc-missing');
      expect(insertedRows[0].providers.lxns.enabled).toBe(true);
      expect(db.update).toHaveBeenCalledTimes(1);
    });

    it('performs zero writes when all bootstrapped users already match', async () => {
      const { service, users, db, selectQueue } = createHarness();
      const id1 = '507f1f77bcf86cd799439011';
      users.listUsersWithProberTokens.mockResolvedValue([
        {
          id: id1,
          friendCode: 'fc-same',
          divingFishImportToken: 'tok1',
          lxnsImportToken: null,
        },
      ]);
      selectQueue.push([
        makeState({
          friendCode: 'fc-same',
          ownerUserId: id1,
          divingFishEnabled: true,
          lxnsEnabled: false,
        }),
      ]);

      await (service as any).bootstrapEnabledStates(
        new AbortController().signal,
      );

      expect(db.insert).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
    });
  });

  describe('processUnderLease failure recovery', () => {
    it('resets in-flight provider status from processing to failed before releasing claim on abort', async () => {
      const { service, users, syncs, updateQueue, updateBuilders } =
        createHarness();
      const state = makeState({
        friendCode: 'fc-manual',
        divingFishEnabled: true,
        divingFishLastSuccessVersion: 5,
      });
      users.findByFriendCode.mockResolvedValue({
        id: '507f1f77bcf86cd799439011',
        divingFishImportToken: 'df-token',
        lxnsImportToken: null,
      });
      syncs.getCurrentExportSnapshot.mockResolvedValue({
        syncId: 'sync-1',
        friendCode: 'fc-manual',
        scoreVersion: 5,
        scores: [],
      });
      // 1. claim state, 2. claimManualJob, 3. markProvidersProcessing,
      // 4. markProvidersFailed, 5. completeAttempt, 6. releaseClaim
      updateQueue.push(
        [state],
        [
          {
            id: 'manual-job-1',
            targets: ['divingFish'],
            createdAt: new Date(),
          },
        ],
        [{ friendCode: 'fc-manual' }],
        [],
        [],
        [],
      );

      const leaseAbort = new AbortController();
      leaseAbort.abort(new Error('lease lost mid-export'));
      const lease = {
        signal: leaseAbort.signal,
        assertActive: jest
          .fn()
          .mockImplementationOnce(() => undefined)
          .mockImplementationOnce(() => {
            throw new Error('lease lost mid-export');
          }),
      };

      await expect(
        (service as any).processUnderLease(
          { kind: 'manual', jobId: 'manual-job-1', friendCode: 'fc-manual' },
          lease,
        ),
      ).rejects.toThrow('lease lost mid-export');

      // Update #3 is markProvidersProcessing, #4 is markProvidersFailed,
      // #5 is completeAttempt, #6 is releaseClaim.
      expect(updateBuilders).toHaveLength(6);
      const failPatch = updateBuilders[3].set.mock.calls[0][0];
      const failSql = new PgDialect().sqlToQuery(failPatch.providers).sql;
      expect(failSql).toContain(`= 'processing'`);
      expect(failSql).toContain(`jsonb_set`);
      expect(updateBuilders[5].set).toHaveBeenCalledWith({
        claimToken: null,
        claimUntil: null,
        claimedBy: null,
        heartbeatAt: null,
      });
    });
  });

  describe('classifyProberExportError', () => {
    it.each([
      [true, 'LXNS responded 401', 'invalid_token'],
      [false, 'LXNS responded 404: player not found', 'not_found_404'],
      [false, 'HTTP 404 玩家不存在', 'not_found_404'],
      [false, 'request timed out after 30s', 'timeout'],
      [false, 'HTTP 429 rate limit exceeded', 'rate_limited'],
      [false, 'Diving-fish responded 502 Bad Gateway', 'upstream_5xx'],
      [false, 'fetch failed: ECONNRESET', 'network_error'],
      [false, 'unexpected parse failure', 'other'],
    ])(
      'classifies invalidToken=%s message="%s" as %s',
      (invalidToken, message, expected) => {
        expect(classifyProberExportError(invalidToken, message)).toBe(expected);
      },
    );
  });
});
