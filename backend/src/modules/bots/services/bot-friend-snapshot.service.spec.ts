import { botStatuses } from '../../../common/pg/schema';
import { BotFriendSnapshotService } from './bot-friend-snapshot.service';

describe('BotFriendSnapshotService', () => {
  it('guards upsert on friendsSnapshotUpdatedAt and returns true when applied / false when stale', async () => {
    const returning = jest
      .fn()
      .mockResolvedValueOnce([{ friendCode: '848172199864100' }])
      .mockResolvedValueOnce([]);
    const onConflictDoUpdate = jest.fn().mockReturnValue({ returning });
    const values = jest.fn().mockReturnValue({ onConflictDoUpdate });
    const pg = {
      db: {
        insert: jest.fn().mockReturnValue({ values }),
      },
    };
    const service = new BotFriendSnapshotService(pg as never);
    const updatedAt = new Date('2026-12-14T10:00:00.000Z');
    const friends = [
      { friendCode: '123456789012345', userName: 'PLAYER', rating: 15_000 },
    ];

    await expect(
      service.report('848172199864100', friends, updatedAt),
    ).resolves.toBe(true);
    await expect(
      service.report('848172199864100', friends, updatedAt),
    ).resolves.toBe(false);

    const insertedRow = (
      values.mock.calls as unknown as Array<[Record<string, unknown>]>
    )[0][0];
    expect(insertedRow).toMatchObject({
      friendCode: '848172199864100',
      friendCount: 1,
      friendsUpdatedAt: updatedAt,
      friendsSnapshotUpdatedAt: updatedAt,
    });
    const conflictArg = (
      onConflictDoUpdate.mock.calls as unknown as Array<
        [{ setWhere?: unknown; set: Record<string, unknown> }]
      >
    )[0][0];
    expect(conflictArg.set.friendsSnapshotUpdatedAt).toEqual(updatedAt);
    expect(conflictArg.set.friendsUpdatedAt).toBeDefined();
    expect(typeof conflictArg.set.friendCount).toBe('object');
    expect(conflictArg.setWhere).toBeDefined();
  });

  it('reads friendsSnapshotUpdatedAt from get() rather than heartbeat friendsUpdatedAt', async () => {
    const snapTs = new Date('2026-12-14T09:50:00.000Z');
    const select = jest.fn().mockReturnValue({
      from: jest.fn().mockReturnValue({
        where: jest.fn().mockReturnValue({
          limit: jest.fn().mockResolvedValue([
            {
              friendCode: '848172199864100',
              friends: [{ friendCode: '111', userName: 'A', rating: 15_000 }],
              friendsSnapshotUpdatedAt: snapTs,
            },
          ]),
        }),
      }),
    });
    const service = new BotFriendSnapshotService({ db: { select } } as never);

    await expect(service.get('848172199864100')).resolves.toEqual({
      botFriendCode: '848172199864100',
      friends: [{ friendCode: '111', userName: 'A', rating: 15_000 }],
      updatedAt: snapTs,
    });
    const selectedColumns = (
      select.mock.calls as unknown as Array<[Record<string, unknown>]>
    )[0][0];
    expect(selectedColumns.friendsSnapshotUpdatedAt).toBe(
      botStatuses.friendsSnapshotUpdatedAt,
    );
  });
});
