import type { BotFriendshipRow } from '../../../common/pg/schema';
import {
  ADDING_GRACE_MS,
  BotFriendshipPoolService,
  CABINET_TEMP_IDLE_TTL_MS,
  MANUAL_IDLE_TTL_MS,
  selectPoolEvictions,
  type PoolUserActivity,
} from './bot-friendship-pool.service';

const NOW_MS = new Date('2027-01-01T00:00:00.000Z').getTime();
const NOW = new Date(NOW_MS);

function makeRow(
  userFriendCode: string,
  overrides: Partial<BotFriendshipRow> = {},
): BotFriendshipRow {
  return {
    botFriendCode: '336560109012350',
    userFriendCode,
    kind: 'cabinet_temp',
    state: 'active',
    cooldownUntil: new Date(NOW_MS + 60_000),
    lastUsedAt: new Date(NOW_MS - 30_000),
    lastConfirmedAt: new Date(NOW_MS - 30_000),
    evictingSince: null,
    createdAt: new Date(NOW_MS - 60_000),
    updatedAt: new Date(NOW_MS - 30_000),
    ...overrides,
  };
}

function makeBasePolicyFixture() {
  const observedFriends = [
    { friendCode: 'leased', userName: 'LeasedUser' },
    { friendCode: 'qr-protected', userName: 'ProtectedName' },
    { friendCode: 'fresh-adding', userName: 'AddingUser' },
    { friendCode: 'warm-cabinet', userName: 'WarmCab' },
    { friendCode: 'expired-cabinet', userName: 'ExpiredCab' },
    { friendCode: 'recent-manual', userName: 'RecentManual' },
    { friendCode: 'stale-manual', userName: 'StaleManual' },
    { friendCode: 'unknown-user', userName: 'Unknown' },
  ];
  const rowsByFriendCode = new Map<string, BotFriendshipRow>([
    ['leased', makeRow('leased', { cooldownUntil: new Date(NOW_MS - 60_000) })],
    [
      'qr-protected',
      makeRow('qr-protected', { cooldownUntil: new Date(NOW_MS - 60_000) }),
    ],
    [
      'fresh-adding',
      makeRow('fresh-adding', {
        state: 'adding',
        cooldownUntil: null,
        updatedAt: new Date(NOW_MS - ADDING_GRACE_MS + 10_000),
      }),
    ],
    [
      'warm-cabinet',
      makeRow('warm-cabinet', { cooldownUntil: new Date(NOW_MS + 120_000) }),
    ],
    [
      'expired-cabinet',
      makeRow('expired-cabinet', { cooldownUntil: new Date(NOW_MS - 1_000) }),
    ],
    [
      'recent-manual',
      makeRow('recent-manual', {
        kind: 'manual',
        cooldownUntil: new Date(NOW_MS + 3 * 24 * 60 * 60_000),
      }),
    ],
    [
      'stale-manual',
      makeRow('stale-manual', {
        kind: 'manual',
        cooldownUntil: new Date(NOW_MS - 1_000),
      }),
    ],
  ]);
  const userActivityMap = new Map<string, PoolUserActivity>([
    ['leased', { friendCode: 'leased', cabinetUserId: 1, lastActiveAt: NOW }],
    [
      'qr-protected',
      { friendCode: 'qr-protected', cabinetUserId: 2, lastActiveAt: NOW },
    ],
    [
      'fresh-adding',
      { friendCode: 'fresh-adding', cabinetUserId: 3, lastActiveAt: NOW },
    ],
    [
      'warm-cabinet',
      { friendCode: 'warm-cabinet', cabinetUserId: 4, lastActiveAt: NOW },
    ],
    [
      'expired-cabinet',
      { friendCode: 'expired-cabinet', cabinetUserId: 5, lastActiveAt: NOW },
    ],
    [
      'recent-manual',
      {
        friendCode: 'recent-manual',
        cabinetUserId: null,
        lastActiveAt: new Date(NOW_MS - 2 * 24 * 60 * 60_000),
      },
    ],
    [
      'stale-manual',
      {
        friendCode: 'stale-manual',
        cabinetUserId: null,
        lastActiveAt: new Date(NOW_MS - 8 * 24 * 60 * 60_000),
      },
    ],
  ]);
  return { observedFriends, rowsByFriendCode, userActivityMap };
}

function makeSoftLimitFixture() {
  const observedFriends = [
    { friendCode: 'manual-old', userName: 'ManualOld' },
    { friendCode: 'manual-new', userName: 'ManualNew' },
    { friendCode: 'cab-old', userName: 'CabOld' },
    { friendCode: 'cab-new', userName: 'CabNew' },
  ];
  const rowsByFriendCode = new Map<string, BotFriendshipRow>([
    [
      'manual-old',
      makeRow('manual-old', {
        kind: 'manual',
        cooldownUntil: new Date(NOW_MS + MANUAL_IDLE_TTL_MS),
        lastUsedAt: new Date(NOW_MS - 5 * 24 * 60 * 60_000),
      }),
    ],
    [
      'manual-new',
      makeRow('manual-new', {
        kind: 'manual',
        cooldownUntil: new Date(NOW_MS + MANUAL_IDLE_TTL_MS),
        lastUsedAt: new Date(NOW_MS - 1 * 24 * 60 * 60_000),
      }),
    ],
    [
      'cab-old',
      makeRow('cab-old', {
        kind: 'cabinet_temp',
        cooldownUntil: new Date(NOW_MS + CABINET_TEMP_IDLE_TTL_MS),
        lastUsedAt: new Date(NOW_MS - 120_000),
      }),
    ],
    [
      'cab-new',
      makeRow('cab-new', {
        kind: 'cabinet_temp',
        cooldownUntil: new Date(NOW_MS + CABINET_TEMP_IDLE_TTL_MS),
        lastUsedAt: new Date(NOW_MS - 10_000),
      }),
    ],
  ]);
  const userActivityMap = new Map<string, PoolUserActivity>([
    [
      'manual-old',
      { friendCode: 'manual-old', cabinetUserId: null, lastActiveAt: NOW },
    ],
    [
      'manual-new',
      { friendCode: 'manual-new', cabinetUserId: null, lastActiveAt: NOW },
    ],
    [
      'cab-old',
      { friendCode: 'cab-old', cabinetUserId: 10, lastActiveAt: NOW },
    ],
    [
      'cab-new',
      { friendCode: 'cab-new', cabinetUserId: 11, lastActiveAt: NOW },
    ],
  ]);
  return { observedFriends, rowsByFriendCode, userActivityMap };
}

describe('selectPoolEvictions pure Friendship Lease Pool policy', () => {
  it('protects leased, QR-protected, fresh adding, warm cabinet_temp, and recent manual friends', () => {
    const fixture = makeBasePolicyFixture();
    expect(
      selectPoolEvictions({
        ...fixture,
        leasedFriendCodes: new Set(['leased']),
        protectedRivalNames: new Set(['ProtectedName']),
        softLimit: 35,
        nowMs: NOW_MS,
      }),
    ).toEqual(['expired-cabinet', 'stale-manual', 'unknown-user']);
  });

  it('evicts warm cabinet_temp before manual LRU when exceeding softLimit', () => {
    const fixture = makeSoftLimitFixture();
    expect(
      selectPoolEvictions({
        ...fixture,
        leasedFriendCodes: new Set(),
        protectedRivalNames: new Set(),
        softLimit: 2,
        nowMs: NOW_MS,
      }),
    ).toEqual(['cab-old', 'cab-new']);
  });
});

describe('BotFriendshipPoolService lease borrow & release', () => {
  it('borrows an active pooled bot in candidate priority order and records a lease', async () => {
    const insertValues = jest.fn().mockReturnValue({
      onConflictDoUpdate: jest.fn().mockResolvedValue(undefined),
    });
    const tx = {
      select: jest.fn(() => ({
        from: jest.fn(() => ({
          where: jest.fn(() => ({
            for: jest
              .fn()
              .mockResolvedValue([
                makeRow('483290534357810', { botFriendCode: 'bot-b' }),
                makeRow('483290534357810', { botFriendCode: 'bot-a' }),
              ]),
          })),
        })),
      })),
      insert: jest.fn(() => ({ values: insertValues })),
      update: jest.fn(() => ({
        set: jest
          .fn()
          .mockReturnValue({ where: jest.fn().mockResolvedValue(undefined) }),
      })),
    };
    const service = new BotFriendshipPoolService({
      db: {
        transaction: jest.fn((fn: (t: typeof tx) => Promise<unknown>) =>
          fn(tx),
        ),
      },
    } as never);

    const leased = await service.tryAcquireActiveBot({
      jobId: 'job-borrow-1',
      userFriendCode: '483290534357810',
      candidateBotFriendCodes: ['bot-a', 'bot-b'],
      now: NOW,
    });

    expect(leased).toEqual({ botFriendCode: 'bot-a', kind: 'cabinet_temp' });
    expect(insertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: 'job-borrow-1',
        botFriendCode: 'bot-a',
        userFriendCode: '483290534357810',
      }),
    );
  });

  it('releaseLease extends cabinet_temp cooldown by 4 minutes without removing the friendship', async () => {
    const updateSets: Record<string, unknown>[] = [];
    const tx = {
      delete: jest.fn(() => ({
        where: jest.fn(() => ({
          returning: jest.fn().mockResolvedValue([
            {
              botFriendCode: '336560109012350',
              userFriendCode: '483290534357810',
            },
          ]),
        })),
      })),
      select: jest.fn(() => ({
        from: jest.fn(() => ({
          where: jest.fn(() => ({
            limit: jest
              .fn()
              .mockResolvedValue([
                makeRow('483290534357810', { kind: 'cabinet_temp' }),
              ]),
          })),
        })),
      })),
      update: jest.fn(() => ({
        set: jest.fn((vals: Record<string, unknown>) => {
          updateSets.push(vals);
          return { where: jest.fn().mockResolvedValue(undefined) };
        }),
      })),
    };
    const service = new BotFriendshipPoolService({
      db: {
        transaction: jest.fn((fn: (t: typeof tx) => Promise<unknown>) =>
          fn(tx),
        ),
      },
    } as never);

    await service.releaseLease('job-release-1', {
      markConfirmed: true,
      now: NOW,
    });

    expect(updateSets).toHaveLength(1);
    expect(updateSets[0]).toMatchObject({
      state: 'active',
      lastUsedAt: NOW,
      lastConfirmedAt: NOW,
      cooldownUntil: new Date(NOW_MS + CABINET_TEMP_IDLE_TTL_MS),
    });
  });
});

describe('BotFriendshipPoolService eviction completion', () => {
  it('completeEviction marks absent on success and rolls back to active on failure', async () => {
    const updateSets: Record<string, unknown>[] = [];
    const service = new BotFriendshipPoolService({
      db: {
        update: jest.fn(() => ({
          set: jest.fn((vals: Record<string, unknown>) => {
            updateSets.push(vals);
            return { where: jest.fn().mockResolvedValue(undefined) };
          }),
        })),
      },
    } as never);

    await service.completeEviction({
      botFriendCode: '336560109012350',
      userFriendCode: '111',
      succeeded: true,
      now: NOW,
    });
    await service.completeEviction({
      botFriendCode: '336560109012350',
      userFriendCode: '222',
      succeeded: false,
      now: NOW,
    });

    expect(updateSets[0]).toMatchObject({
      state: 'absent',
      evictingSince: null,
    });
    expect(updateSets[1]).toMatchObject({
      state: 'active',
      evictingSince: null,
    });
  });

  it('keeps in_session cabinet_temp friends warm for 20m and evicts idle temp before in_session before manual', () => {
    const idleTemp = 'fc-idle-temp';
    const inSessionTemp = 'fc-in-session';
    const manualUser = 'fc-manual';
    const tenMinAgo = new Date(NOW_MS - 10 * 60_000);
    const expiredCooldown = new Date(NOW_MS - 60_000);

    const rows = new Map([
      [
        idleTemp,
        makeRow(idleTemp, {
          kind: 'cabinet_temp',
          lastUsedAt: new Date(NOW_MS - 2 * 60_000),
          cooldownUntil: new Date(NOW_MS + 2 * 60_000),
        }),
      ],
      [
        inSessionTemp,
        makeRow(inSessionTemp, {
          kind: 'cabinet_temp',
          lastUsedAt: tenMinAgo,
          cooldownUntil: expiredCooldown,
        }),
      ],
      [
        manualUser,
        makeRow(manualUser, {
          kind: 'manual',
          lastUsedAt: tenMinAgo,
          cooldownUntil: new Date(NOW_MS + 86_400_000),
        }),
      ],
    ]);

    const activity = new Map([
      [
        idleTemp,
        { friendCode: idleTemp, cabinetUserId: 1, lastActiveAt: NOW },
      ],
      [
        inSessionTemp,
        { friendCode: inSessionTemp, cabinetUserId: 2, lastActiveAt: NOW },
      ],
      [
        manualUser,
        { friendCode: manualUser, cabinetUserId: null, lastActiveAt: NOW },
      ],
    ]);

    // Without overflow, in_session temp stays warm past 4m (up to 20m)
    const noOverflow = selectPoolEvictions({
      observedFriends: [
        { friendCode: idleTemp },
        { friendCode: inSessionTemp },
        { friendCode: manualUser },
      ],
      rowsByFriendCode: rows,
      leasedFriendCodes: new Set(),
      protectedRivalNames: new Set(),
      userActivityMap: activity,
      inSessionFriendCodes: new Set([inSessionTemp]),
      softLimit: 45,
      nowMs: NOW_MS,
    });
    expect(noOverflow).toEqual([]);

    // Under softLimit=2 overflow, idle temp is evicted before in_session temp
    const overflow1 = selectPoolEvictions({
      observedFriends: [
        { friendCode: idleTemp },
        { friendCode: inSessionTemp },
        { friendCode: manualUser },
      ],
      rowsByFriendCode: rows,
      leasedFriendCodes: new Set(),
      protectedRivalNames: new Set(),
      userActivityMap: activity,
      inSessionFriendCodes: new Set([inSessionTemp]),
      softLimit: 2,
      nowMs: NOW_MS,
    });
    expect(overflow1).toEqual([idleTemp]);
  });
});
