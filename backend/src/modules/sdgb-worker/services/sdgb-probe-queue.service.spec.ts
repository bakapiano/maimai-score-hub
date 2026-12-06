import { create } from '@bufbuild/protobuf';
import { sdgbProtoV1 } from '@maimai-score-hub/shared';

import {
  encodeMusicEntryListZstd,
  encodeUserMapEntryListZstd,
} from './sdgb-nats-codec';
import {
  SDGB_PROBE_CLAIM_LUA,
  SDGB_PROBE_DISPATCHER_QUEUE,
  SDGB_PROBE_META_HASH_KEY,
  SDGB_PROBE_NORMAL_ZSET_KEY,
  SDGB_PROBE_PLAYING_ZSET_KEY,
  SDGB_PROBE_PULL_SUBJECT,
  SDGB_PROBE_REPORT_SUBJECT,
  SdgbProbeQueueService,
  type DecodedProbeChangeEvent,
} from './sdgb-probe-queue.service';

function makeProbeService(natsEnabled = true) {
  const metaStore = new Map<string, string>();
  const redis = {
    evalScript: jest.fn(),
    zAdd: jest.fn().mockResolvedValue(1),
    zRem: jest.fn().mockResolvedValue(1),
    zCard: jest.fn().mockResolvedValue(0),
    hSet: jest.fn().mockImplementation((_k: string, f: string, v: string) => {
      metaStore.set(f, v);
      return Promise.resolve(1);
    }),
    hGet: jest.fn().mockImplementation((_k: string, f: string) => {
      return Promise.resolve(metaStore.get(f) ?? null);
    }),
    hmGet: jest.fn().mockImplementation((_k: string, fields: string[]) => {
      return Promise.resolve(fields.map((f) => metaStore.get(f) ?? null));
    }),
    hDel: jest.fn().mockResolvedValue(1),
  };
  const nats = {
    isNatsEnabled: jest.fn().mockReturnValue(natsEnabled),
    queueSubscribe: jest.fn().mockReturnValue(null),
  };
  const config = {
    get: jest.fn((_key: string, fallback?: unknown) => fallback),
  };
  const service = new SdgbProbeQueueService(
    redis as never,
    nats as never,
    config as never,
  );
  return { service, redis, nats, metaStore };
}

describe('SdgbProbeQueueService subscriptions & pull leasing', () => {
  it('subscribes to sdgb.probe.pull and sdgb.probe.report in queue group sdgb-dispatcher when NATS enabled', () => {
    const { service, nats } = makeProbeService(true);
    service.onModuleInit();
    expect(nats.queueSubscribe).toHaveBeenCalledWith(
      SDGB_PROBE_PULL_SUBJECT,
      SDGB_PROBE_DISPATCHER_QUEUE,
      expect.any(Function),
    );
    expect(nats.queueSubscribe).toHaveBeenCalledWith(
      SDGB_PROBE_REPORT_SUBJECT,
      SDGB_PROBE_DISPATCHER_QUEUE,
      expect.any(Function),
    );
  });

  it('skips subscriptions in legacy mode', () => {
    const { service, nats } = makeProbeService(false);
    service.onModuleInit();
    expect(nats.queueSubscribe).not.toHaveBeenCalled();
  });

  it('claims due items via Lua script prioritizing playing ZSET and hydrating prevHash', async () => {
    const { service, redis } = makeProbeService();
    await service.enqueueTarget({
      kind: 'rival_hash',
      cabinetUserId: 1001,
      prevHash: 'hash-old',
      priority: 'playing',
      dueAtMs: 1_000,
    });

    redis.evalScript.mockResolvedValueOnce([
      'rival_hash:1001',
      'playing',
      'user_map:2002',
      'normal',
    ]);

    const resp = await service.handlePull(
      create(sdgbProtoV1.ProbePullReqSchema, {
        workerId: '101-recoverable',
        workerClass: 'recoverable',
        limit: 5,
      }),
      2_000,
    );

    expect(redis.evalScript).toHaveBeenCalledWith(
      SDGB_PROBE_CLAIM_LUA,
      [SDGB_PROBE_PLAYING_ZSET_KEY, SDGB_PROBE_NORMAL_ZSET_KEY],
      ['2000', '5', '60000'],
    );
    expect(resp.pollAfterMs).toBe(0);
    expect(resp.targets).toHaveLength(2);
    expect(resp.targets[0]).toMatchObject({
      kind: 'rival_hash',
      cabinetUserId: 1001n,
      prevHash: 'hash-old',
      targetId: 'rival_hash:1001',
    });
    expect(resp.targets[1]).toMatchObject({
      kind: 'user_map',
      cabinetUserId: 2002n,
      prevHash: '',
      targetId: 'user_map:2002',
    });
  });

  it('returns pollAfterMs hint when no probe targets are due', async () => {
    const { service, redis } = makeProbeService();
    redis.evalScript.mockResolvedValueOnce([]);
    const resp = await service.handlePull(
      create(sdgbProtoV1.ProbePullReqSchema, {
        workerId: '101',
        workerClass: 'recoverable',
        limit: 10,
      }),
      5_000,
    );
    expect(resp.targets).toEqual([]);
    expect(resp.pollAfterMs).toBeGreaterThan(0);
  });
});

describe('SdgbProbeQueueService report handling', () => {
  it('handles unchanged=true report with zero changed-handler calls and only bumps Redis ZSET', async () => {
    const { service, redis } = makeProbeService();
    const onChanged = jest.fn();
    service.registerChangedHandler(onChanged);

    await service.enqueueTarget({
      kind: 'rival_hash',
      cabinetUserId: 1001,
      prevHash: 'h1',
      priority: 'normal',
      dueAtMs: 1_000,
    });
    redis.zAdd.mockClear();
    redis.hSet.mockClear();

    const ack = await service.handleReport(
      create(sdgbProtoV1.ProbeReportReqSchema, {
        workerId: '101',
        workerClass: 'recoverable',
        items: [
          create(sdgbProtoV1.ProbeItemResultSchema, {
            kind: 'rival_hash',
            cabinetUserId: 1001n,
            targetId: 'rival_hash:1001',
            unchanged: true,
            newHash: 'h1',
            durationMs: 120,
          }),
        ],
      }),
      10_000,
    );

    expect(ack.ok).toBe(true);
    expect(ack.acceptedCount).toBe(1);
    expect(onChanged).not.toHaveBeenCalled();
    expect(redis.zAdd).toHaveBeenCalledWith(SDGB_PROBE_NORMAL_ZSET_KEY, [
      { score: 10_000 + 15 * 60 * 1000, value: 'rival_hash:1001' },
    ]);
    expect(redis.hSet).not.toHaveBeenCalled();
  });

  it('decompresses payload_zstd on unchanged=false, promotes to playing ZSET, and invokes handler', async () => {
    const { service, redis, metaStore } = makeProbeService();
    const received: DecodedProbeChangeEvent[] = [];
    service.registerChangedHandler((ev) => {
      received.push(ev);
    });

    const music = [
      {
        musicId: 834,
        userRivalMusicDetailList: [
          { level: 3, achievement: 1009999, deluxscoreMax: 2500 },
        ],
      },
    ];
    const maps = [{ mapId: 10, distance: 9000 }];

    const ack = await service.handleReport(
      create(sdgbProtoV1.ProbeReportReqSchema, {
        workerId: '101',
        workerClass: 'recoverable',
        items: [
          create(sdgbProtoV1.ProbeItemResultSchema, {
            kind: 'rival_hash',
            cabinetUserId: 1001n,
            targetId: 'rival_hash:1001',
            unchanged: false,
            newHash: 'h2',
            payloadZstd: encodeMusicEntryListZstd(music),
            itemCount: 1,
            durationMs: 220,
          }),
          create(sdgbProtoV1.ProbeItemResultSchema, {
            kind: 'user_map',
            cabinetUserId: 2002n,
            targetId: 'user_map:2002',
            unchanged: false,
            newHash: 'fp2',
            payloadZstd: encodeUserMapEntryListZstd(maps),
            itemCount: 1,
            distanceSum: 9000n,
            durationMs: 180,
          }),
        ],
      }),
      20_000,
    );

    expect(ack.ok).toBe(true);
    expect(ack.acceptedCount).toBe(2);
    expect(received).toHaveLength(2);
    expect(received[0]).toMatchObject({
      kind: 'rival_hash',
      cabinetUserId: 1001,
      newHash: 'h2',
      music,
    });
    expect(received[1]).toMatchObject({
      kind: 'user_map',
      cabinetUserId: 2002,
      newHash: 'fp2',
      distanceSum: 9000,
      maps,
    });
    expect(redis.zAdd).toHaveBeenCalledWith(SDGB_PROBE_PLAYING_ZSET_KEY, [
      { score: 20_000 + 3 * 60 * 1000, value: 'rival_hash:1001' },
    ]);
    expect(JSON.parse(metaStore.get('rival_hash:1001') ?? '{}')).toMatchObject({
      prevHash: 'h2',
      priority: 'playing',
      errorCount: 0,
    });
  });
});

describe('SdgbProbeQueueService report error backoff', () => {
  it('applies exponential backoff on probe report error', async () => {
    const { service, redis, metaStore } = makeProbeService();
    const ack = await service.handleReport(
      create(sdgbProtoV1.ProbeReportReqSchema, {
        workerId: '101',
        workerClass: 'recoverable',
        items: [
          create(sdgbProtoV1.ProbeItemResultSchema, {
            kind: 'rival_hash',
            cabinetUserId: 3003n,
            targetId: 'rival_hash:3003',
            err: create(sdgbProtoV1.RpcErrorSchema, {
              code: 'RETRY_EXHAUSTED',
              failureClass: 'network_error',
              message: 'upstream timeout',
            }),
          }),
        ],
      }),
      50_000,
    );

    expect(ack.ok).toBe(true);
    expect(ack.acceptedCount).toBe(1);
    expect(redis.zAdd).toHaveBeenCalledWith(SDGB_PROBE_NORMAL_ZSET_KEY, [
      { score: 50_000 + 60_000, value: 'rival_hash:3003' },
    ]);
    expect(JSON.parse(metaStore.get('rival_hash:3003') ?? '{}')).toMatchObject({
      errorCount: 1,
    });
    expect(redis.hSet).toHaveBeenCalledWith(
      SDGB_PROBE_META_HASH_KEY,
      'rival_hash:3003',
      expect.any(String),
    );
  });
});
