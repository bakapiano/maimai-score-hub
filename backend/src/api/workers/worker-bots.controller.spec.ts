import { WorkerBotStatusController } from './worker-bots.controller';

describe('WorkerBotStatusController.reportBotStatus', () => {
  it('propagates user profiles with snapshot timestamps only from accepted snapshots', async () => {
    const botStatusService = {
      report: jest.fn().mockResolvedValue(undefined),
    };
    const botFriendSnapshotService = {
      report: jest
        .fn()
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false),
    };
    const usersService = {
      patchProfilesFromFriendList: jest
        .fn()
        .mockResolvedValue({ matched: 1, modified: 1 }),
    };
    const controller = new WorkerBotStatusController(
      botStatusService as never,
      botFriendSnapshotService as never,
      usersService as never,
    );

    await expect(
      controller.reportBotStatus({
        bots: [
          {
            friendCode: '200000000000000',
            available: true,
            friendsUpdatedAt: '2026-12-14T09:59:00.000Z',
            friends: [
              {
                friendCode: '999999999999999',
                userName: 'STALE',
                rating: 14_500,
              },
            ],
          },
          {
            friendCode: '100000000000000',
            available: true,
            friendsUpdatedAt: '2026-12-14T10:00:00.000Z',
            friends: [
              {
                friendCode: '111111111111111',
                userName: 'FRESH',
                rating: 15_000,
              },
            ],
          },
        ],
      } as never),
    ).resolves.toEqual({ ok: true });

    expect(botStatusService.report).toHaveBeenCalledTimes(1);
    const reportedBots = (
      botStatusService.report.mock.calls as unknown as Array<
        [Array<{ friendCode: string }>]
      >
    )[0][0];
    expect(reportedBots.map((b) => b.friendCode)).toEqual([
      '100000000000000',
      '200000000000000',
    ]);
    expect(botFriendSnapshotService.report).toHaveBeenCalledTimes(2);
    expect(usersService.patchProfilesFromFriendList).toHaveBeenCalledWith([
      {
        friendCode: '111111111111111',
        userName: 'FRESH',
        rating: 15_000,
        observedAt: new Date('2026-12-14T10:00:00.000Z'),
      },
    ]);
  });
});

describe('WorkerBotStatusController snapshot selection & stale gating', () => {
  it('retains the freshest full snapshot even when followed by an older snapshot or heartbeat-only entry', async () => {
    const botStatusService = {
      report: jest.fn().mockResolvedValue(undefined),
    };
    const botFriendSnapshotService = {
      report: jest.fn().mockResolvedValue(true),
    };
    const usersService = {
      patchProfilesFromFriendList: jest
        .fn()
        .mockResolvedValue({ matched: 1, modified: 1 }),
    };
    const controller = new WorkerBotStatusController(
      botStatusService as never,
      botFriendSnapshotService as never,
      usersService as never,
    );

    await controller.reportBotStatus({
      bots: [
        {
          friendCode: '100000000000000',
          available: true,
          friendCount: 12,
          friendsUpdatedAt: '2026-12-14T10:02:00.000Z',
          workerId: 'w-old',
          revision: 'rev-old',
          consumersReady: ['q1', 'q2', 'q3', 'q4', 'q5', 'q6'],
          friends: [
            {
              friendCode: '111111111111111',
              userName: 'NEWEST',
              rating: 15_500,
            },
          ],
        },
        {
          friendCode: '100000000000000',
          available: true,
          friendCount: 11,
          friendsUpdatedAt: '2026-12-14T10:01:00.000Z',
          friends: [
            {
              friendCode: '111111111111111',
              userName: 'OLDER',
              rating: 15_000,
            },
          ],
        },
        {
          friendCode: '100000000000000',
          available: true,
          workerId: 'w-latest',
        },
      ],
    } as never);

    expect(botStatusService.report).toHaveBeenCalledWith([
      {
        friendCode: '100000000000000',
        available: true,
        friendCount: 12,
        friendsUpdatedAt: '2026-12-14T10:02:00.000Z',
        workerId: 'w-latest',
      },
    ]);
    expect(botFriendSnapshotService.report).toHaveBeenCalledTimes(1);
    expect(botFriendSnapshotService.report).toHaveBeenCalledWith(
      '100000000000000',
      [
        {
          friendCode: '111111111111111',
          userName: 'NEWEST',
          rating: 15_500,
          awakeningCount: null,
        },
      ],
      new Date('2026-12-14T10:02:00.000Z'),
    );
    expect(usersService.patchProfilesFromFriendList).toHaveBeenCalledWith([
      {
        friendCode: '111111111111111',
        userName: 'NEWEST',
        rating: 15_500,
        observedAt: new Date('2026-12-14T10:02:00.000Z'),
      },
    ]);
  });
});

describe('WorkerBotStatusController stale snapshot gating', () => {
  it('skips patchProfilesFromFriendList when every snapshot is rejected as stale', async () => {
    const botStatusService = {
      report: jest.fn().mockResolvedValue(undefined),
    };
    const botFriendSnapshotService = {
      report: jest.fn().mockResolvedValue(false),
    };
    const usersService = {
      patchProfilesFromFriendList: jest.fn(),
    };
    const controller = new WorkerBotStatusController(
      botStatusService as never,
      botFriendSnapshotService as never,
      usersService as never,
    );

    await controller.reportBotStatus({
      bots: [
        {
          friendCode: '100000000000000',
          available: true,
          friendsUpdatedAt: '2026-12-14T09:00:00.000Z',
          friends: [
            {
              friendCode: '111111111111111',
              userName: 'STALE',
              rating: 14_000,
            },
          ],
        },
      ],
    } as never);

    expect(usersService.patchProfilesFromFriendList).not.toHaveBeenCalled();
  });
});

describe('WorkerBotStatusController awakeningCount persistence', () => {
  it('persists awakeningCount onto bot friend snapshot rows when reported by worker', async () => {
    const botStatusService = {
      report: jest.fn().mockResolvedValue(undefined),
    };
    const botFriendSnapshotService = {
      report: jest.fn().mockResolvedValue(true),
    };
    const usersService = {
      patchProfilesFromFriendList: jest
        .fn()
        .mockResolvedValue({ matched: 1, modified: 1 }),
    };
    const controller = new WorkerBotStatusController(
      botStatusService as never,
      botFriendSnapshotService as never,
      usersService as never,
    );

    await controller.reportBotStatus({
      bots: [
        {
          friendCode: '100000000000000',
          available: true,
          friendsUpdatedAt: '2026-12-21T01:00:00.000Z',
          friends: [
            {
              friendCode: '111111111111111',
              userName: 'ｍａｉｍａｉ',
              rating: 16_322,
              awakeningCount: 893,
            },
            {
              friendCode: '222222222222222',
              userName: 'NEWBIE',
              rating: 0,
              awakeningCount: 0,
            },
          ],
        },
      ],
    } as never);

    expect(botFriendSnapshotService.report).toHaveBeenCalledWith(
      '100000000000000',
      [
        {
          friendCode: '111111111111111',
          userName: 'ｍａｉｍａｉ',
          rating: 16_322,
          awakeningCount: 893,
        },
        {
          friendCode: '222222222222222',
          userName: 'NEWBIE',
          rating: 0,
          awakeningCount: 0,
        },
      ],
      new Date('2026-12-21T01:00:00.000Z'),
    );
  });
});

describe('WorkerBotStatusController count/timestamp pairing', () => {
  it('tracks (friendCount, friendsUpdatedAt) as an inseparable pair for [10:03 ts-only, 10:01 count=12, 10:02 count=80]', async () => {
    const botStatusService = {
      report: jest.fn().mockResolvedValue(undefined),
    };
    const botFriendSnapshotService = {
      report: jest.fn().mockResolvedValue(true),
    };
    const usersService = {
      patchProfilesFromFriendList: jest.fn(),
    };
    const controller = new WorkerBotStatusController(
      botStatusService as never,
      botFriendSnapshotService as never,
      usersService as never,
    );

    await controller.reportBotStatus({
      bots: [
        {
          friendCode: '100000000000000',
          available: true,
          friendsUpdatedAt: '2026-12-14T10:03:00.000Z',
          workerId: 'w-first',
        },
        {
          friendCode: '100000000000000',
          available: true,
          friendCount: 12,
          friendsUpdatedAt: '2026-12-14T10:01:00.000Z',
        },
        {
          friendCode: '100000000000000',
          available: true,
          friendCount: 80,
          friendsUpdatedAt: '2026-12-14T10:02:00.000Z',
          workerId: 'w-final',
        },
      ],
    } as never);

    expect(botStatusService.report).toHaveBeenCalledWith([
      {
        friendCode: '100000000000000',
        available: true,
        friendCount: 80,
        friendsUpdatedAt: '2026-12-14T10:02:00.000Z',
        workerId: 'w-final',
      },
    ]);
  });
});
