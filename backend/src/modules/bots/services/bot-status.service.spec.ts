import { getDxnetWorkerQueueNames } from '@maimai-score-hub/shared';
import { BotStatusService } from './bot-status.service';

describe('BotStatusService routing registration', () => {
  it('clears a stale worker registration when heartbeat metadata is absent', async () => {
    const onConflictDoUpdate = jest.fn().mockResolvedValue(undefined);
    const values = jest.fn().mockReturnValue({ onConflictDoUpdate });
    const pg = {
      db: {
        select: jest.fn().mockReturnValue({
          from: jest.fn().mockReturnValue({
            where: jest.fn().mockResolvedValue([
              {
                friendCode: '123',
                workerId: 'stale-worker',
                revision: 'stale-revision',
                consumersReady: ['one'],
                friendCount: 1,
                friendsUpdatedAt: null,
              },
            ]),
          }),
        }),
        insert: jest.fn().mockReturnValue({ values }),
      },
    };
    const service = new BotStatusService(pg as never, {} as never);
    try {
      await service.report([{ friendCode: '123', available: true }]);
      const calls = values.mock.calls as unknown as Array<
        [Array<Record<string, unknown>>]
      >;
      const insertedRows = calls[0][0];
      expect(insertedRows[0]).toMatchObject({
        friendCode: '123',
        available: true,
        friendCount: null,
        friendsUpdatedAt: null,
        workerId: null,
        revision: null,
        consumersReady: [],
      });
      expect(onConflictDoUpdate).toHaveBeenCalledTimes(1);
      const conflictConfig = (
        onConflictDoUpdate.mock.calls as unknown as Array<
          [{ set: Record<string, unknown> }]
        >
      )[0][0];
      expect(conflictConfig.set.friendCount).toBeDefined();
      expect(conflictConfig.set.friendsUpdatedAt).toBeDefined();
    } finally {
      service.onModuleDestroy();
    }
  });
});

describe('BotStatusService deduplication & consumer validation', () => {
  it('deduplicates (last wins) and sorts duplicate friendCode entries before upsert', async () => {
    const onConflictDoUpdate = jest.fn().mockResolvedValue(undefined);
    const values = jest.fn().mockReturnValue({ onConflictDoUpdate });
    const pg = {
      db: {
        select: jest.fn().mockReturnValue({
          from: jest.fn().mockReturnValue({
            where: jest.fn().mockResolvedValue([]),
          }),
        }),
        insert: jest.fn().mockReturnValue({ values }),
      },
    };
    const setDxnetBotStatus = jest.fn();
    const service = new BotStatusService(
      pg as never,
      {} as never,
      { setDxnetBotStatus } as never,
    );
    try {
      await service.report([
        {
          friendCode: '200',
          available: false,
          workerId: 'w-old',
          revision: 'rev-old',
          consumersReady: getDxnetWorkerQueueNames('200'),
          friendCount: 12,
          friendsUpdatedAt: '2026-12-14T10:02:00.000Z',
        },
        { friendCode: '100', available: true, workerId: 'w-1' },
        { friendCode: '200', available: true, workerId: 'w-new' },
      ]);
      const calls = values.mock.calls as unknown as Array<
        [Array<Record<string, unknown>>]
      >;
      expect(calls[0][0]).toHaveLength(2);
      expect(calls[0][0].map((r) => r.friendCode)).toEqual(['100', '200']);
      expect(calls[0][0][1]).toMatchObject({
        friendCode: '200',
        available: true,
        workerId: 'w-new',
        revision: null,
        consumersReady: [],
        friendCount: 12,
        friendsUpdatedAt: new Date('2026-12-14T10:02:00.000Z'),
      });
      expect(setDxnetBotStatus).toHaveBeenCalledTimes(2);
    } finally {
      service.onModuleDestroy();
    }
  });
});

describe('BotStatusService count/timestamp pairing & consumers', () => {
  it('tracks (friendCount, friendsUpdatedAt) as an inseparable pair for [10:03 ts-only, 10:01 count=12, 10:02 count=80]', async () => {
    const onConflictDoUpdate = jest.fn().mockResolvedValue(undefined);
    const values = jest.fn().mockReturnValue({ onConflictDoUpdate });
    const pg = {
      db: {
        select: jest.fn().mockReturnValue({
          from: jest.fn().mockReturnValue({
            where: jest.fn().mockResolvedValue([]),
          }),
        }),
        insert: jest.fn().mockReturnValue({ values }),
      },
    };
    const service = new BotStatusService(pg as never, {} as never);
    try {
      await service.report([
        {
          friendCode: '200',
          available: true,
          friendsUpdatedAt: '2026-12-14T10:03:00.000Z',
        },
        {
          friendCode: '200',
          available: true,
          friendCount: 12,
          friendsUpdatedAt: '2026-12-14T10:01:00.000Z',
        },
        {
          friendCode: '200',
          available: true,
          friendCount: 80,
          friendsUpdatedAt: '2026-12-14T10:02:00.000Z',
          workerId: 'w-final',
        },
      ]);
      const calls = values.mock.calls as unknown as Array<
        [Array<Record<string, unknown>>]
      >;
      expect(calls[0][0]).toHaveLength(1);
      expect(calls[0][0][0]).toMatchObject({
        friendCode: '200',
        friendCount: 80,
        friendsUpdatedAt: new Date('2026-12-14T10:02:00.000Z'),
        workerId: 'w-final',
      });
    } finally {
      service.onModuleDestroy();
    }
  });

  it('requires the exact shared and per-Bot pinned consumer set', () => {
    const service = new BotStatusService({} as never, {} as never);
    const friendCode = '123';
    const consumersReady = getDxnetWorkerQueueNames(friendCode);
    try {
      expect(service.hasExpectedConsumers({ friendCode, consumersReady })).toBe(
        true,
      );
      expect(
        service.hasExpectedConsumers({
          friendCode,
          consumersReady: ['1', '2', '3', '4', '5', '6'],
        }),
      ).toBe(false);
      expect(
        service.hasExpectedConsumers({
          friendCode,
          consumersReady: [...consumersReady.slice(0, 5), consumersReady[0]],
        }),
      ).toBe(false);
    } finally {
      service.onModuleDestroy();
    }
  });

  it('treats friendsUpdatedAt within 10m as fresh (covering 5m refresh + 60s heartbeat) and rejects >10m', () => {
    const service = new BotStatusService({} as never, {} as never);
    const subject = service as unknown as {
      hasFreshFriendCapacity(bot: {
        friendCount: number | null;
        friendsUpdatedAt: string | null;
      }): boolean;
    };
    try {
      const sixMinutesAgo = new Date(Date.now() - 6 * 60_000).toISOString();
      const elevenMinutesAgo = new Date(Date.now() - 11 * 60_000).toISOString();
      expect(
        subject.hasFreshFriendCapacity({
          friendCount: 24,
          friendsUpdatedAt: sixMinutesAgo,
        }),
      ).toBe(true);
      expect(
        subject.hasFreshFriendCapacity({
          friendCount: 24,
          friendsUpdatedAt: elevenMinutesAgo,
        }),
      ).toBe(false);
    } finally {
      service.onModuleDestroy();
    }
  });
});
