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
});
