/* eslint-disable max-lines, max-lines-per-function, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access */
import { PgDialect } from 'drizzle-orm/pg-core';

import { providerDefault } from '../prober-export.types';
import {
  classifyProberExportError,
  isValidProberImportToken,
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
  const withTransaction = jest.fn(
    async <T>(fn: (tx: typeof db) => Promise<T>): Promise<T> => fn(db),
  );
  const pg = { db, withTransaction };

  const users = {
    findByFriendCode: jest.fn().mockResolvedValue(null),
    listUsersWithProberTokens: jest.fn().mockResolvedValue([]),
    clearProberImportToken: jest.fn().mockResolvedValue(true),
  };
  const syncs = {
    getExportVersions: jest.fn().mockResolvedValue([]),
    getCurrentExportSnapshot: jest.fn(),
    exportSnapshotToDivingFish: jest.fn(),
    exportSnapshotToLxns: jest.fn(),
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
    withTransaction,
    selectQueue,
    insertQueue,
    updateQueue,
    insertBuilders,
    updateBuilders,
    users,
    syncs,
    leases,
    redis,
    observability,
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
          msgID: expect.stringMatching(/^auto-export-[0-9a-f]+-v5$/),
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

    it('commits publishStateResult and completeAttempt in one transaction and emits timeline after commit (C7)', async () => {
      const {
        service,
        db,
        withTransaction,
        users,
        syncs,
        selectQueue,
        updateQueue,
        updateBuilders,
        observability,
      } = createHarness();
      const state = makeState({
        friendCode: 'fc-tx',
        divingFishEnabled: true,
        divingFishLastSuccessVersion: 4,
      });
      users.findByFriendCode.mockResolvedValue({
        id: '507f1f77bcf86cd799439011',
        divingFishImportToken: 'df-tok',
        lxnsImportToken: null,
      });
      syncs.getCurrentExportSnapshot.mockResolvedValue({
        syncId: 'sync-1',
        friendCode: 'fc-tx',
        scoreVersion: 5,
        scores: [],
      });
      syncs.exportSnapshotToDivingFish.mockResolvedValue({
        status: 200,
        exported: 10,
      });
      // 1. claim state, 2. claimManualJob, 3. markProvidersProcessing,
      // 4. publishStateResult (in tx), 5. completeAttempt (in tx), 6. releaseClaim
      updateQueue.push(
        [state],
        [
          {
            id: 'manual-tx-1',
            kind: 'manual',
            trigger: 'manual',
            targets: ['divingFish'],
            createdAt: new Date(),
          },
        ],
        [{ friendCode: 'fc-tx', providers: state.providers }],
        [{ friendCode: 'fc-tx', providers: state.providers }],
        [
          {
            id: 'manual-tx-1',
            kind: 'manual',
            trigger: 'manual',
            status: 'completed',
            targets: ['divingFish'],
            error: null,
            completedAt: new Date(),
            createdAt: new Date(),
          },
        ],
        [],
      );
      db.select.mockImplementationOnce(() =>
        makeSelectBuilder([
          {
            claimToken: updateBuilders[0].set.mock.calls[0][0].claimToken,
            providers: state.providers,
          },
        ]),
      );
      void selectQueue;

      let timelineCountDuringTx = -1;
      withTransaction.mockImplementationOnce(
        async <T>(fn: (tx: typeof db) => Promise<T>): Promise<T> => {
          const res = await fn((service as any).pg.db);
          timelineCountDuringTx =
            observability.recordJobTimelineEvent.mock.calls.length;
          return res;
        },
      );

      const lease = {
        signal: new AbortController().signal,
        assertActive: jest.fn(),
      };
      await expect(
        (service as any).processUnderLease(
          { kind: 'manual', jobId: 'manual-tx-1', friendCode: 'fc-tx' },
          lease,
        ),
      ).resolves.toBe('done');

      expect(withTransaction).toHaveBeenCalledTimes(1);
      // Only claimManualJob emitted before tx commit; terminal timeline emitted AFTER tx commit
      expect(timelineCountDuringTx).toBe(1);
      expect(observability.recordJobTimelineEvent).toHaveBeenCalledTimes(2);
      expect(observability.recordJobTimelineEvent).toHaveBeenLastCalledWith(
        expect.objectContaining({
          jobId: 'manual-tx-1',
          toStatus: 'completed',
        }),
      );
    });

    it('rolls back when completeAttempt affects 0 rows inside the transaction (C7)', async () => {
      const {
        service,
        db,
        users,
        syncs,
        updateQueue,
        updateBuilders,
        observability,
      } = createHarness();
      const state = makeState({
        friendCode: 'fc-tx-fail',
        divingFishEnabled: true,
        divingFishLastSuccessVersion: 4,
      });
      users.findByFriendCode.mockResolvedValue({
        id: '507f1f77bcf86cd799439011',
        divingFishImportToken: 'df-tok',
        lxnsImportToken: null,
      });
      syncs.getCurrentExportSnapshot.mockResolvedValue({
        syncId: 'sync-1',
        friendCode: 'fc-tx-fail',
        scoreVersion: 5,
        scores: [],
      });
      syncs.exportSnapshotToDivingFish.mockResolvedValue({
        status: 200,
        exported: 10,
      });
      updateQueue.push(
        [state],
        [
          {
            id: 'manual-tx-2',
            kind: 'manual',
            trigger: 'manual',
            targets: ['divingFish'],
            createdAt: new Date(),
          },
        ],
        [{ friendCode: 'fc-tx-fail', providers: state.providers }],
        [{ friendCode: 'fc-tx-fail', providers: state.providers }],
        [], // completeAttempt affects 0 rows -> throws & rolls back
        [], // catch markProvidersFailed
        [], // catch completeAttempt
        [], // finally releaseClaim
      );
      db.select.mockImplementationOnce(() =>
        makeSelectBuilder([
          {
            claimToken: updateBuilders[0].set.mock.calls[0][0].claimToken,
            providers: state.providers,
          },
        ]),
      );

      const lease = {
        signal: new AbortController().signal,
        assertActive: jest.fn(),
      };
      await expect(
        (service as any).processUnderLease(
          { kind: 'manual', jobId: 'manual-tx-2', friendCode: 'fc-tx-fail' },
          lease,
        ),
      ).rejects.toThrow('export attempt claim lost');

      expect(observability.recordJobTimelineEvent).toHaveBeenCalledTimes(1);
    });

    it('passes failed token to clearProberImportToken and guards superseded config revisions (C9)', async () => {
      const {
        service,
        db,
        users,
        syncs,
        updateQueue,
        updateBuilders,
        publish,
      } = createHarness();
      const state = makeState({
        friendCode: 'fc-c9',
        divingFishEnabled: true,
        divingFishLastSuccessVersion: 4,
      });
      state.providers.divingFish.configRevision = 2;

      users.findByFriendCode.mockResolvedValue({
        id: '507f1f77bcf86cd799439011',
        divingFishImportToken: 'old-df-tok',
        lxnsImportToken: null,
      });
      // Token was already replaced by user in `users`, so clearProberImportToken returns false.
      users.clearProberImportToken.mockResolvedValue(false);
      syncs.getCurrentExportSnapshot.mockResolvedValue({
        syncId: 'sync-1',
        friendCode: 'fc-c9',
        scoreVersion: 5,
        scores: [],
      });
      syncs.exportSnapshotToDivingFish.mockRejectedValue(
        new Error('Diving-fish responded 400 invalid token'),
      );

      const supersededProviders = {
        ...state.providers,
        divingFish: {
          ...state.providers.divingFish,
          enabled: true,
          configRevision: 3,
          lastSuccessVersion: null,
        },
      };
      updateQueue.push(
        [state],
        [
          {
            id: 'manual-c9',
            kind: 'manual',
            trigger: 'manual',
            targets: ['divingFish'],
            createdAt: new Date(),
          },
        ],
        [{ friendCode: 'fc-c9', providers: state.providers }],
        [{ friendCode: 'fc-c9', providers: supersededProviders }],
        [
          {
            id: 'manual-c9',
            kind: 'manual',
            trigger: 'manual',
            status: 'skipped',
            targets: ['divingFish'],
            error: 'provider configuration superseded during export',
            completedAt: new Date(),
            createdAt: new Date(),
          },
        ],
        [],
      );
      // 1. pre-outbound verifyTargetStillActive sees matching rev 2 (user changes token mid-HTTP)
      // 2. ensureAutoExportWake after supersede -> select existing matching state
      const selectExisting = {
        ...state,
        ownerUserId: '507f1f77bcf86cd799439011',
        providers: supersededProviders,
      };
      db.select
        .mockImplementationOnce(() =>
          makeSelectBuilder([
            {
              claimToken: updateBuilders[0].set.mock.calls[0][0].claimToken,
              providers: state.providers,
            },
          ]),
        )
        .mockReturnValueOnce(makeSelectBuilder([selectExisting]));

      const lease = {
        signal: new AbortController().signal,
        assertActive: jest.fn(),
      };
      await expect(
        (service as any).processUnderLease(
          { kind: 'manual', jobId: 'manual-c9', friendCode: 'fc-c9' },
          lease,
        ),
      ).resolves.toBe('done');

      expect(users.clearProberImportToken).toHaveBeenCalledWith(
        'fc-c9',
        'divingFish',
        'old-df-tok',
      );
      // completeAttempt recorded skipped status for superseded target
      expect(updateBuilders[4].set).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'skipped',
          error: 'provider configuration superseded during export',
        }),
      );
      // Rescheduled auto-export wake for the new config
      expect(publish).toHaveBeenCalledTimes(1);
    });

    it('skips outbound HTTP export when a target config is removed or rotated mid-attempt (C-R2-05)', async () => {
      const {
        service,
        db,
        users,
        syncs,
        insertQueue,
        updateQueue,
        updateBuilders,
        publish,
      } = createHarness();
      const state = makeState({
        friendCode: 'fc-r2-05',
        divingFishEnabled: true,
        lxnsEnabled: true,
        divingFishLastSuccessVersion: 4,
        lxnsLastSuccessVersion: 4,
      });
      state.providers.divingFish.configRevision = 1;
      state.providers.lxns.configRevision = 1;

      const initialUser = {
        id: '507f1f77bcf86cd799439011',
        divingFishImportToken: 'df-tok',
        lxnsImportToken: 'lx-tok',
      };
      const userAfterLxnsRemoved = {
        ...initialUser,
        lxnsImportToken: null,
      };
      users.findByFriendCode
        .mockResolvedValueOnce(initialUser) // initial load
        .mockResolvedValueOnce(initialUser) // pre-check before divingFish
        .mockResolvedValueOnce(userAfterLxnsRemoved) // pre-check before lxns (removed!)
        .mockResolvedValueOnce(userAfterLxnsRemoved); // ensureAutoExportWake after supersede

      syncs.getCurrentExportSnapshot.mockResolvedValue({
        syncId: 'sync-1',
        friendCode: 'fc-r2-05',
        scoreVersion: 5,
        scores: [],
      });
      syncs.exportSnapshotToDivingFish.mockResolvedValue({
        status: 200,
        exported: 10,
      });

      const providersAfterLxnsDisabled = {
        ...state.providers,
        lxns: {
          ...state.providers.lxns,
          enabled: false,
          configRevision: 2,
        },
      };
      insertQueue.push([
        {
          id: 'auto-attempt-1',
          kind: 'auto',
          trigger: 'auto_latest',
          targets: ['divingFish', 'lxns'],
          createdAt: new Date(),
        },
      ]);
      updateQueue.push(
        [state], // claim state
        [{ friendCode: 'fc-r2-05', providers: state.providers }], // markProvidersProcessing
        [{ friendCode: 'fc-r2-05', providers: providersAfterLxnsDisabled }], // publishStateResult
        [
          {
            id: 'auto-attempt-1',
            kind: 'auto',
            trigger: 'auto_latest',
            status: 'completed',
            targets: ['divingFish', 'lxns'],
            error: null,
            completedAt: new Date(),
            createdAt: new Date(),
          },
        ], // completeAttempt
        [], // releaseClaim
      );
      db.select
        .mockImplementationOnce(() =>
          makeSelectBuilder([
            {
              claimToken: updateBuilders[0].set.mock.calls[0][0].claimToken,
              providers: state.providers,
            },
          ]),
        )
        .mockImplementationOnce(() =>
          makeSelectBuilder([
            {
              claimToken: updateBuilders[0].set.mock.calls[0][0].claimToken,
              providers: providersAfterLxnsDisabled,
            },
          ]),
        )
        .mockReturnValueOnce(
          makeSelectBuilder([
            {
              ...state,
              ownerUserId: initialUser.id,
              providers: providersAfterLxnsDisabled,
            },
          ]),
        );

      const lease = {
        signal: new AbortController().signal,
        assertActive: jest.fn(),
      };
      await expect(
        (service as any).processUnderLease(
          { kind: 'auto', friendCode: 'fc-r2-05' },
          lease,
        ),
      ).resolves.toBe('done');

      expect(syncs.exportSnapshotToDivingFish).toHaveBeenCalledTimes(1);
      expect(syncs.exportSnapshotToLxns).not.toHaveBeenCalled();
      expect(publish).toHaveBeenCalledTimes(1);
    });

    it('re-checks configRevision/token via beforeRequest on HTTP retry, skipping superseded target while sibling succeeds (C-R3-02)', async () => {
      const {
        service,
        db,
        users,
        syncs,
        insertQueue,
        updateQueue,
        updateBuilders,
        publish,
      } = createHarness();
      const state = makeState({
        friendCode: 'fc-r3-02',
        divingFishEnabled: true,
        lxnsEnabled: true,
        divingFishLastSuccessVersion: 4,
        lxnsLastSuccessVersion: 4,
      });
      state.providers.divingFish.configRevision = 1;
      state.providers.lxns.configRevision = 1;

      const initialUser = {
        id: '507f1f77bcf86cd799439011',
        divingFishImportToken: 'df-old-tok',
        lxnsImportToken: 'lx-tok',
      };
      const userAfterDfRotated = {
        ...initialUser,
        divingFishImportToken: 'df-new-tok',
      };
      const providersAfterDfRotated = {
        ...state.providers,
        divingFish: {
          ...state.providers.divingFish,
          enabled: true,
          configRevision: 2,
        },
      };
      users.findByFriendCode
        .mockResolvedValueOnce(initialUser) // initial load
        .mockResolvedValueOnce(initialUser) // pre-check before divingFish
        .mockResolvedValueOnce(userAfterDfRotated) // beforeRequest retry re-check inside divingFish
        .mockResolvedValueOnce(userAfterDfRotated) // pre-check before lxns
        .mockResolvedValueOnce(userAfterDfRotated) // beforeRequest inside lxns
        .mockResolvedValueOnce(userAfterDfRotated); // ensureAutoExportWake

      syncs.getCurrentExportSnapshot.mockResolvedValue({
        syncId: 'sync-1',
        friendCode: 'fc-r3-02',
        scoreVersion: 5,
        scores: [],
      });
      syncs.exportSnapshotToDivingFish.mockImplementationOnce(
        async (
          _snapshot: unknown,
          _token: unknown,
          _signal: unknown,
          options?: { beforeRequest?: () => Promise<void> },
        ) => {
          // Simulate retry invoking beforeRequest after user rotated token
          await options?.beforeRequest?.();
          return { status: 200, exported: 10 };
        },
      );
      syncs.exportSnapshotToLxns.mockImplementationOnce(
        async (
          _snapshot: unknown,
          _token: unknown,
          _signal: unknown,
          options?: { beforeRequest?: () => Promise<void> },
        ) => {
          await options?.beforeRequest?.();
          return { status: 200, exported: 10 };
        },
      );

      insertQueue.push([
        {
          id: 'auto-r3-02',
          kind: 'auto',
          trigger: 'auto_latest',
          targets: ['divingFish', 'lxns'],
          createdAt: new Date(),
        },
      ]);
      updateQueue.push(
        [state], // claim state
        [{ friendCode: 'fc-r3-02', providers: state.providers }], // markProvidersProcessing
        [{ friendCode: 'fc-r3-02', providers: providersAfterDfRotated }], // publishStateResult
        [
          {
            id: 'auto-r3-02',
            kind: 'auto',
            trigger: 'auto_latest',
            status: 'completed',
            targets: ['divingFish', 'lxns'],
            error: null,
            completedAt: new Date(),
            createdAt: new Date(),
          },
        ], // completeAttempt
        [], // releaseClaim
      );
      db.select
        .mockImplementationOnce(() =>
          makeSelectBuilder([
            {
              claimToken: updateBuilders[0].set.mock.calls[0][0].claimToken,
              providers: state.providers,
            },
          ]),
        )
        .mockImplementationOnce(() =>
          makeSelectBuilder([
            {
              claimToken: updateBuilders[0].set.mock.calls[0][0].claimToken,
              providers: providersAfterDfRotated,
            },
          ]),
        )
        .mockImplementationOnce(() =>
          makeSelectBuilder([
            {
              claimToken: updateBuilders[0].set.mock.calls[0][0].claimToken,
              providers: providersAfterDfRotated,
            },
          ]),
        )
        .mockImplementationOnce(() =>
          makeSelectBuilder([
            {
              claimToken: updateBuilders[0].set.mock.calls[0][0].claimToken,
              providers: providersAfterDfRotated,
            },
          ]),
        )
        .mockReturnValueOnce(
          makeSelectBuilder([
            {
              ...state,
              ownerUserId: initialUser.id,
              providers: providersAfterDfRotated,
            },
          ]),
        );

      const lease = {
        signal: new AbortController().signal,
        assertActive: jest.fn(),
      };
      await expect(
        (service as any).processUnderLease(
          { kind: 'auto', friendCode: 'fc-r3-02' },
          lease,
        ),
      ).resolves.toBe('done');

      expect(users.clearProberImportToken).not.toHaveBeenCalled();
      expect(syncs.exportSnapshotToLxns).toHaveBeenCalledTimes(1);
      // completeAttempt marks divingFish skipped and lxns success -> overall completed
      expect(updateBuilders[3].set).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'completed',
          result: expect.objectContaining({
            divingFish: expect.objectContaining({ status: 'skipped' }),
            lxns: expect.objectContaining({ status: 'success' }),
          }),
        }),
      );
      expect(publish).toHaveBeenCalledTimes(1);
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

  describe('PR 1 dedup, self-recheck, 404 backoff, and token validation', () => {
    it('generates distinct JetStream msgIDs across scoreVersion updates', async () => {
      const { service, selectQueue, users, publish } = createHarness();
      users.findByFriendCode.mockResolvedValue({
        id: 'u-1',
        divingFishImportToken: 'df-tok',
        lxnsImportToken: null,
      });
      selectQueue.push(
        [
          makeState({
            friendCode: 'fc-ver',
            ownerUserId: 'u-1',
            divingFishEnabled: true,
          }),
        ],
        [
          makeState({
            friendCode: 'fc-ver',
            ownerUserId: 'u-1',
            divingFishEnabled: true,
          }),
        ],
      );

      await service.ensureAutoExportWake('fc-ver', 554);
      await service.ensureAutoExportWake('fc-ver', 555);

      expect(publish).toHaveBeenCalledTimes(2);
      const id1 = publish.mock.calls[0][2].msgID as string;
      const id2 = publish.mock.calls[1][2].msgID as string;
      expect(id1).toMatch(/^auto-export-[0-9a-f]+-v554$/);
      expect(id2).toMatch(/^auto-export-[0-9a-f]+-v555$/);
      expect(id1).not.toBe(id2);
    });

    it('re-wakes auto-export in self-recheck when a newer scoreVersion arrived during export', async () => {
      const {
        service,
        db,
        selectQueue,
        insertQueue,
        updateQueue,
        users,
        syncs,
        publish,
      } = createHarness();
      const state = makeState({
        friendCode: 'fc-recheck',
        ownerUserId: 'u-1',
        divingFishEnabled: true,
        divingFishLastSuccessVersion: 1,
      });
      users.findByFriendCode.mockResolvedValue({
        id: 'u-1',
        divingFishImportToken: 'df-tok',
        lxnsImportToken: null,
      });
      syncs.getCurrentExportSnapshot.mockResolvedValue({
        syncId: 's-1',
        friendCode: 'fc-recheck',
        scoreVersion: 2,
        scores: [],
      });
      syncs.exportSnapshotToDivingFish.mockResolvedValue({
        status: 200,
        exported: 1,
      });
      syncs.getExportVersions.mockResolvedValue([
        { friendCode: 'fc-recheck', syncId: 's-2', scoreVersion: 3 },
      ]);
      insertQueue.push([
        {
          id: 'job-recheck',
          kind: 'auto',
          trigger: 'auto_latest',
          friendCode: 'fc-recheck',
          syncId: 's-1',
          targets: ['divingFish'],
          status: 'processing',
          attempts: 1,
          result: null,
          error: null,
          completedAt: null,
          createdAt: new Date(),
        },
      ]);
      const claimTokenCapture: { value: string | null } = { value: null };
      db.update.mockImplementationOnce(() => {
        const b = makeUpdateBuilder([state]);
        b.set.mockImplementation((val: { claimToken?: string }) => {
          claimTokenCapture.value = val.claimToken ?? null;
          return b;
        });
        return b;
      });
      // verifyTargetStillActive (before loop) + ensureStateFromUser (mocked upload skips beforeRequest)
      selectQueue.length = 0;
      db.select
        .mockImplementationOnce(() =>
          makeSelectBuilder([
            { claimToken: claimTokenCapture.value, providers: state.providers },
          ]),
        )
        .mockImplementationOnce(() => makeSelectBuilder([{ ...state }]));
      // updateQueue:
      // 1: markProvidersProcessing
      // 2: publishStateResult
      // 3: completeAttempt
      // 4: releaseClaim
      updateQueue.push(
        [state],
        [{ friendCode: 'fc-recheck', providers: state.providers }],
        [
          {
            id: 'job-recheck',
            kind: 'auto',
            trigger: 'auto_latest',
            friendCode: 'fc-recheck',
            syncId: 's-1',
            targets: ['divingFish'],
            status: 'completed',
            attempts: 1,
            result: {},
            error: null,
            completedAt: new Date(),
            createdAt: new Date(),
          },
        ],
        [],
      );
      const lease = {
        signal: new AbortController().signal,
        assertActive: jest.fn(),
      };
      await (service as any).processUnderLease(
        { kind: 'auto', friendCode: 'fc-recheck' },
        lease,
      );

      expect(publish).toHaveBeenCalledTimes(1);
      expect(publish.mock.calls[0][2].msgID).toMatch(
        /^auto-export-[0-9a-f]+-v3$/,
      );
    });

    it('backs off LXNS 404 failures for ~24h instead of 1m', async () => {
      const { service, updateBuilders, updateQueue } = createHarness();
      const state = makeState({
        friendCode: 'fc-404',
        lxnsEnabled: true,
        divingFishEnabled: false,
      });
      updateQueue.push([{ friendCode: 'fc-404', providers: state.providers }]);
      const beforeMs = Date.now();
      await (service as any).publishStateResult({
        friendCode: 'fc-404',
        claimToken: 'tok',
        scoreVersion: 10,
        executions: new Map([
          [
            'lxns',
            {
              invalidToken: false,
              result: {
                status: 'failed',
                message: 'LXNS responded 404: player not found',
              },
            },
          ],
        ]),
        providersBefore: state.providers,
        capturedRevisions: { divingFish: 0, lxns: 0 },
      });
      const setArg = updateBuilders[0].set.mock.calls[0][0];
      const dialect = new PgDialect();
      const sqlText = dialect.sqlToQuery(setArg.providers).sql;
      const match = dialect
        .sqlToQuery(setArg.providers)
        .params.find(
          (p): p is string =>
            typeof p === 'string' && p.includes('nextAttemptAt'),
        );
      expect(sqlText).toContain('jsonb_set');
      expect(match).toBeDefined();
      const parsed = JSON.parse(match!) as { nextAttemptAt: string };
      const deltaMs = Date.parse(parsed.nextAttemptAt) - beforeMs;
      expect(deltaMs).toBeGreaterThan(23 * 60 * 60_000);
      expect(deltaMs).toBeLessThan(25 * 60 * 60_000);
    });

    it('rejects non-ASCII prober import tokens and clears them safely', async () => {
      expect(isValidProberImportToken('abc-123_XYZ.99')).toBe(true);
      expect(isValidProberImportToken('提示文字abc')).toBe(false);
      expect(isValidProberImportToken('abc def')).toBe(false);

      const { service, users, syncs } = createHarness();
      const res = await (service as any).exportTarget(
        {
          syncId: 's-1',
          friendCode: '450340159843061',
          scoreVersion: 1,
          scores: [],
        },
        'lxns',
        {
          id: 'u-bad',
          lxnsImportToken: '请填写 Token',
        },
        new AbortController().signal,
      );

      expect(syncs.exportSnapshotToLxns).not.toHaveBeenCalled();
      expect(users.clearProberImportToken).toHaveBeenCalledWith(
        '450340159843061',
        'lxns',
        '请填写 Token',
      );
      expect(res.invalidToken).toBe(true);
      expect(res.result.status).toBe('failed');
    });
  });
});
