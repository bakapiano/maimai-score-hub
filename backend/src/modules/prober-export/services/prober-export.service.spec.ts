/* eslint-disable max-lines-per-function, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access */
import { Types } from 'mongoose';

import { providerDefault } from '../schemas/prober-export-state.schema';
import {
  classifyProberExportError,
  ProberExportService,
} from './prober-export.service';

function leanQuery<T>(value: T) {
  const query: Record<string, jest.Mock> = {};
  query.select = jest.fn(() => query);
  query.sort = jest.fn(() => query);
  query.limit = jest.fn(() => query);
  query.lean = jest.fn().mockResolvedValue(value);
  return query;
}

function createHarness() {
  const jobModel = {
    find: jest.fn(() => leanQuery([])),
    findOne: jest.fn(() => leanQuery(null)),
    findOneAndUpdate: jest.fn().mockResolvedValue(null),
  };
  const stateModel = {
    find: jest.fn(() => leanQuery([])),
    findOne: jest.fn(() => leanQuery(null)),
    findOneAndUpdate: jest.fn((..._args: any[]) => {
      void _args;
      return {
        lean: jest.fn().mockResolvedValue(null),
      };
    }),
    updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
    bulkWrite: jest.fn().mockResolvedValue({}),
    exists: jest.fn().mockResolvedValue(null),
  };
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
    jobModel as never,
    stateModel as never,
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
    jobModel,
    stateModel,
    users,
    syncs,
    leases,
    redis,
    publish,
  };
}

function makeState(overrides?: {
  _id?: Types.ObjectId;
  friendCode?: string;
  ownerUserId?: Types.ObjectId | null;
  divingFishEnabled?: boolean;
  lxnsEnabled?: boolean;
  divingFishLastSuccessVersion?: number | null;
  lxnsLastSuccessVersion?: number | null;
}) {
  return {
    _id: overrides?._id ?? new Types.ObjectId(),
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

    it('performs zero stateModel writes during reconcileOnce and wakes only stale users', async () => {
      const { service, stateModel, syncs, publish, redis } = createHarness();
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
      stateModel.find.mockReturnValueOnce(leanQuery([upToDate, behind]));
      syncs.getExportVersions.mockResolvedValue([
        { friendCode: 'fc-ok', syncId: 's1', scoreVersion: 5 },
        { friendCode: 'fc-behind', syncId: 's2', scoreVersion: 5 },
      ]);

      await service.reconcile();

      expect(stateModel.updateOne).not.toHaveBeenCalled();
      expect(stateModel.findOneAndUpdate).not.toHaveBeenCalled();
      expect(stateModel.bulkWrite).not.toHaveBeenCalled();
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

    it('advances Redis _id cursor on full batch and resets cursor on tail batch', async () => {
      const { service, stateModel, syncs, redis } = createHarness();
      (service as any).bootstrapComplete = true;
      const fullBatch = Array.from({ length: 1000 }, (_, i) =>
        makeState({ friendCode: `fc-${i}` }),
      );
      const lastId = fullBatch[999]._id;
      stateModel.find.mockReturnValueOnce(leanQuery(fullBatch));
      syncs.getExportVersions.mockResolvedValue([]);

      await service.reconcile();

      expect(redis.setJson).toHaveBeenCalledWith(
        'test:prober-export:reconcile:after-id',
        lastId.toHexString(),
        { ttlSeconds: 3600 },
      );

      redis.getJson.mockResolvedValueOnce(lastId.toHexString());
      stateModel.find.mockReturnValueOnce(leanQuery([]));

      await service.reconcile();

      expect(stateModel.find).toHaveBeenLastCalledWith(
        expect.objectContaining({
          _id: { $gt: new Types.ObjectId(lastId.toHexString()) },
        }),
      );
      expect(redis.del).toHaveBeenCalledWith(
        'test:prober-export:reconcile:after-id',
      );
    });
  });

  describe('ensureStateFromUser', () => {
    it('performs zero writes when existing state matches ownerUserId and enabled flags', async () => {
      const { service, users, stateModel } = createHarness();
      const ownerId = new Types.ObjectId();
      const existing = makeState({
        friendCode: 'fc-1',
        ownerUserId: new Types.ObjectId(ownerId.toHexString()),
        divingFishEnabled: true,
        lxnsEnabled: false,
      });
      users.findByFriendCode.mockResolvedValue({
        _id: new Types.ObjectId(ownerId.toHexString()),
        divingFishImportToken: 'df-token',
        lxnsImportToken: null,
      });
      stateModel.findOne.mockReturnValueOnce(leanQuery(existing));

      const result = await (service as any).ensureStateFromUser('fc-1');

      expect(result).toBe(existing);
      expect(stateModel.updateOne).not.toHaveBeenCalled();
      expect(stateModel.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('still writes and resets provider cursor when resetProviders is non-empty even if enabled stays true', async () => {
      const { service, users, stateModel } = createHarness();
      const ownerId = new Types.ObjectId();
      const existing = makeState({
        friendCode: 'fc-1',
        ownerUserId: ownerId,
        divingFishEnabled: true,
        lxnsEnabled: false,
        divingFishLastSuccessVersion: 12,
      });
      users.findByFriendCode.mockResolvedValue({
        _id: ownerId,
        divingFishImportToken: 'new-df-token',
        lxnsImportToken: null,
      });
      stateModel.findOne.mockReturnValueOnce(leanQuery(existing));
      stateModel.findOneAndUpdate.mockReturnValueOnce({
        lean: jest.fn().mockResolvedValue(existing),
      });

      await (service as any).ensureStateFromUser('fc-1', null, ['divingFish']);

      expect(stateModel.findOneAndUpdate).toHaveBeenCalledTimes(1);
      const [filter, update, options] =
        stateModel.findOneAndUpdate.mock.calls[0];
      expect(filter).toEqual({ friendCode: 'fc-1' });
      expect(options).toEqual({ new: true });
      expect(update.$set).toMatchObject({
        'providers.divingFish.enabled': true,
        'providers.divingFish.lastSuccessVersion': null,
        'providers.divingFish.lastAttemptVersion': null,
        'providers.divingFish.status': 'idle',
        'providers.divingFish.failureCount': 0,
        'providers.divingFish.error': null,
        'providers.divingFish.result': null,
        'providers.divingFish.nextAttemptAt': null,
      });
      expect(update.$set).not.toHaveProperty('claimToken');
      expect(update.$set).not.toHaveProperty('claimUntil');
      expect(update.$set).not.toHaveProperty('claimedBy');
      expect(update.$set).not.toHaveProperty('heartbeatAt');
    });

    it('uses a single conflict-free upsert for new users and retries without upsert on E11000', async () => {
      const { service, users, stateModel } = createHarness();
      const ownerId = new Types.ObjectId();
      const created = makeState({
        friendCode: 'fc-new',
        ownerUserId: ownerId,
        divingFishEnabled: true,
        lxnsEnabled: false,
      });
      users.findByFriendCode.mockResolvedValue({
        _id: ownerId,
        divingFishImportToken: 'df-token',
        lxnsImportToken: null,
      });
      stateModel.findOne.mockReturnValueOnce(leanQuery(null));
      stateModel.findOneAndUpdate
        .mockReturnValueOnce({
          lean: jest
            .fn()
            .mockRejectedValue(
              Object.assign(new Error('E11000 duplicate key'), { code: 11000 }),
            ),
        })
        .mockReturnValueOnce({
          lean: jest.fn().mockResolvedValue(created),
        });

      const result = await (service as any).ensureStateFromUser('fc-new');

      expect(result).toBe(created);
      expect(stateModel.findOneAndUpdate).toHaveBeenCalledTimes(2);
      const firstUpdate = stateModel.findOneAndUpdate.mock.calls[0][1];
      expect(firstUpdate.$setOnInsert).toBeDefined();
      expect(firstUpdate.$set).toBeUndefined();
      expect(stateModel.findOneAndUpdate.mock.calls[1][2]).toEqual({
        new: true,
      });
    });
  });

  describe('bootstrapEnabledStates', () => {
    it('batch-diffs existing states with zero N+1 user reads and writes only missing or mismatched rows', async () => {
      const { service, users, stateModel } = createHarness();
      const id1 = new Types.ObjectId();
      const id2 = new Types.ObjectId();
      const id3 = new Types.ObjectId();
      users.listUsersWithProberTokens.mockResolvedValue([
        {
          _id: id1,
          friendCode: 'fc-same',
          divingFishImportToken: 'tok1',
          lxnsImportToken: null,
        },
        {
          _id: id2,
          friendCode: 'fc-changed',
          divingFishImportToken: 'tok2',
          lxnsImportToken: 'lx2',
        },
        {
          _id: id3,
          friendCode: 'fc-missing',
          divingFishImportToken: null,
          lxnsImportToken: 'lx3',
        },
      ]);
      stateModel.find.mockReturnValueOnce(
        leanQuery([
          makeState({
            friendCode: 'fc-same',
            ownerUserId: new Types.ObjectId(id1.toHexString()),
            divingFishEnabled: true,
            lxnsEnabled: false,
          }),
          makeState({
            friendCode: 'fc-changed',
            ownerUserId: id2,
            divingFishEnabled: true,
            lxnsEnabled: false,
          }),
        ]),
      );

      await (service as any).bootstrapEnabledStates(
        new AbortController().signal,
      );

      expect(users.findByFriendCode).not.toHaveBeenCalled();
      expect(stateModel.bulkWrite).toHaveBeenCalledTimes(1);
      const [ops] = stateModel.bulkWrite.mock.calls[0];
      expect(ops).toHaveLength(2);
      expect(ops[0].updateOne).toEqual({
        filter: { friendCode: 'fc-changed' },
        update: {
          $set: {
            ownerUserId: id2,
            'providers.divingFish.enabled': true,
            'providers.lxns.enabled': true,
          },
        },
      });
      expect(ops[1].updateOne.filter).toEqual({ friendCode: 'fc-missing' });
      expect(ops[1].updateOne.upsert).toBe(true);
      expect(ops[1].updateOne.update.$set).toBeUndefined();
      expect(ops[1].updateOne.update.$setOnInsert.providers.lxns.enabled).toBe(
        true,
      );
    });

    it('performs zero bulkWrite when all bootstrapped users already match', async () => {
      const { service, users, stateModel } = createHarness();
      const id1 = new Types.ObjectId();
      users.listUsersWithProberTokens.mockResolvedValue([
        {
          _id: id1,
          friendCode: 'fc-same',
          divingFishImportToken: 'tok1',
          lxnsImportToken: null,
        },
      ]);
      stateModel.find.mockReturnValueOnce(
        leanQuery([
          makeState({
            friendCode: 'fc-same',
            ownerUserId: id1,
            divingFishEnabled: true,
            lxnsEnabled: false,
          }),
        ]),
      );

      await (service as any).bootstrapEnabledStates(
        new AbortController().signal,
      );

      expect(stateModel.bulkWrite).not.toHaveBeenCalled();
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
