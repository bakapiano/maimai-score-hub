import type { Logger } from '@nestjs/common';
import {
  buildB50RatingSummary,
  type SdgbWorkerMusicEntry,
} from '@maimai-score-hub/shared';
import type * as Shared from '@maimai-score-hub/shared';
import { getRating } from '../../../common/rating';
import type { ChartPayload } from '../../music/music.types';
import { musics } from '../../../common/pg/schema';
import {
  CabinetIdentityMatcherService,
  type CabinetIdentityScan,
} from './cabinet-identity-matcher.service';
import {
  QR_BINDING_WITH_REMOVED_SONGS,
  QR_LOGIN_RATING_MISMATCH,
  type CabinetRatingChart,
} from './fixtures/cabinet-rating-regressions';

jest.mock('@maimai-score-hub/shared', () => {
  const actual = jest.requireActual<typeof Shared>('@maimai-score-hub/shared');
  return {
    ...actual,
    buildB50RatingSummary: jest.fn(actual.buildB50RatingSummary),
  };
});

type CatalogRow = {
  id: string;
  type: string;
  isNew: boolean | null;
  charts: ChartPayload[];
};

function ratingHarness(chartRows: readonly CabinetRatingChart[]) {
  const catalog = new Map<string, CatalogRow>();
  const music = new Map<number, SdgbWorkerMusicEntry>();
  for (const [musicId, level, achievement, constant, isNew] of chartRows) {
    const entry = music.get(musicId) ?? {
      musicId,
      userRivalMusicDetailList: [],
    };
    entry.userRivalMusicDetailList.push({
      level,
      achievement,
      deluxscoreMax: 100,
    });
    music.set(musicId, entry);
    if (constant === null) {
      continue;
    }
    const item = catalog.get(String(musicId)) ?? {
      id: String(musicId),
      type: musicId >= 10000 ? 'dx' : 'standard',
      isNew,
      charts: [],
    };
    item.charts[level] = { detailLevel: constant };
    catalog.set(item.id, item);
  }
  const scan: CabinetIdentityScan = {
    cabinetUserId: 1,
    rivalName: 'ANONYMIZED',
    hash: 'test-hash',
    music: [...music.values()],
  };
  const snapshot = { get: jest.fn() };
  const insertValues = jest.fn().mockResolvedValue(undefined);
  const updateSet = jest.fn().mockReturnValue({
    where: jest.fn().mockResolvedValue(undefined),
  });
  const pg = {
    db: {
      select: jest.fn(() => ({
        from: jest.fn((table: unknown) => {
          if (table === musics) {
            return Promise.resolve([...catalog.values()]);
          }
          return {
            where: jest.fn().mockResolvedValue([]),
          };
        }),
      })),
      insert: jest.fn(() => ({
        values: insertValues,
      })),
      update: jest.fn(() => ({
        set: updateSet,
      })),
    },
  };
  const jobs = {
    createIdentityResolution: jest.fn((input: { jobId: string }) =>
      Promise.resolve({ jobId: input.jobId }),
    ),
  };
  const service = new CabinetIdentityMatcherService(
    {} as never,
    {} as never,
    snapshot as never,
    jobs as never,
    pg as never,
    {} as never,
  );
  return { service, catalog, scan, snapshot, insertValues, updateSet };
}

describe('CabinetIdentityMatcherService shared current-catalog B50', () => {
  beforeEach(() => jest.mocked(buildB50RatingSummary).mockClear());

  it('uses the shared utility to fill both buckets from active songs', async () => {
    const rows: CabinetRatingChart[] = [
      ...Array.from(
        { length: 16 },
        (_, i) => [i + 1, 3, 1005000, 10 + i / 10, true] as const,
      ),
      ...Array.from(
        { length: 36 },
        (_, i) => [i + 101, 3, 1005000, 10 + i / 10, false] as const,
      ),
      [9998, 3, 1005000, null, true],
      [9999, 3, 1005000, null, false],
    ];
    const { service, scan, catalog } = ratingHarness(rows);
    const before = structuredClone(scan);
    const identity = await service.prepareIdentity(scan);
    expect(buildB50RatingSummary).toHaveBeenCalledTimes(1);
    const summary = jest.mocked(buildB50RatingSummary).mock.results[0]
      .value as ReturnType<typeof buildB50RatingSummary>;
    expect(summary.newTop).toHaveLength(15);
    expect(summary.oldTop).toHaveLength(35);
    expect(summary.newTop.at(-1)?.musicId).toBe('2');
    expect(summary.oldTop.at(-1)?.musicId).toBe('102');
    const expectedNew = rows
      .slice(1, 16)
      .reduce((sum, row) => sum + getRating(row[3]!, 100.5), 0);
    const expectedOld = rows
      .slice(17, 52)
      .reduce((sum, row) => sum + getRating(row[3]!, 100.5), 0);
    expect(identity.rating).toBe(expectedNew + expectedOld);
    expect(scan).toEqual(before);
    catalog.delete('16');
    const afterRemoval = await service.prepareIdentity(scan);
    expect(afterRemoval.rating).toBe(
      identity.rating - getRating(11.5, 100.5) + getRating(10, 100.5),
    );
  });

  it('keeps standard/DX IDs distinct and filters utage and unknown version scores', async () => {
    const { service, catalog, scan } = ratingHarness([
      [1, 3, 1005000, null, true],
      [10001, 3, 1005000, 10, false],
      [100002, 0, 1005000, 15, true],
      [3, 10, 1005000, 15, true],
      [4, 3, 1005000, 15, null],
    ]);
    catalog.get('100002')!.type = 'utage';
    expect((await service.prepareIdentity(scan)).rating).toBe(
      getRating(10, 100.5),
    );
  });

  it('requires mappable cabinet scores before resolving identity', async () => {
    const { service, scan } = ratingHarness([[1, 3, 1005000, null, false]]);
    await expect(service.prepareIdentity(scan)).rejects.toThrow(
      '无法从机台成绩计算 rating',
    );
    await expect(
      service.prepareIdentity({ ...scan, music: [] }),
    ).rejects.toThrow('无法从机台成绩计算 rating');
  });

  it('grants AP+ (+1) rating bonus for 101.0000% (1010000) achievements in computeB50', async () => {
    const { service, scan } = ratingHarness([
      [1, 3, 1010000, 14.0, true],
      [2, 3, 1009999, 14.0, false],
    ]);
    const identity = await service.prepareIdentity(scan);
    const apPlusRating = getRating(14.0, 101.0, 'app');
    const nonApRating = getRating(14.0, 100.9999);
    expect(apPlusRating).toBe(nonApRating + 1);
    expect(identity.rating).toBe(apPlusRating + nonApRating);
  });
});

describe('CabinetIdentityMatcherService October 8 regression replays', () => {
  it.each([QR_LOGIN_RATING_MISMATCH, QR_BINDING_WITH_REMOVED_SONGS])(
    'preserves the recorded rating $recordedRating with the shared calculation',
    async (fixture) => {
      const { service, scan, catalog } = ratingHarness(fixture.charts);
      expect(
        scan.music.filter((entry) => !catalog.has(String(entry.musicId))),
      ).toHaveLength(fixture.removedSongCount);
      const identity = await service.prepareIdentity(scan);
      expect(identity.rating).toBe(fixture.recordedRating);
      const activeOnly = {
        ...scan,
        music: scan.music.filter((entry) => catalog.has(String(entry.musicId))),
      };
      expect(await service.prepareIdentity(activeOnly)).toEqual(identity);
    },
  );

  it('keeps a real rating mismatch fenced while matching a fresh exact snapshot', async () => {
    const { service, scan, snapshot } = ratingHarness(
      QR_LOGIN_RATING_MISMATCH.charts,
    );
    const identity = await service.prepareIdentity(scan);
    const freshAfter = new Date('2026-10-08T12:37:10Z');
    const attempt = {
      botUserFriendCode: '999999999999999',
      rivalName: scan.rivalName,
      computedRating: identity.rating,
    };
    snapshot.get.mockResolvedValue({
      updatedAt: freshAfter,
      friends: [
        {
          friendCode: '123456789012345',
          userName: scan.rivalName,
          rating: 11243,
        },
      ],
    });
    const mismatch = await service.resolveAttemptSnapshot(
      attempt as never,
      freshAfter,
    );
    expect(mismatch.kind).toBe('failed');
    snapshot.get.mockResolvedValue({
      updatedAt: freshAfter,
      friends: [
        {
          friendCode: '123456789012345',
          userName: scan.rivalName,
          rating: identity.rating,
        },
      ],
    });
    await expect(
      service.resolveAttemptSnapshot(attempt as never, freshAfter),
    ).resolves.toMatchObject({ kind: 'found', friendCode: '123456789012345' });
  });

  it.each(['login', 'cabinet_binding'] as const)(
    'enqueues %s with the shared rating',
    async (purpose) => {
      const { service, scan, insertValues } = ratingHarness(
        QR_BINDING_WITH_REMOVED_SONGS.charts,
      );
      await service.startClaimResolution(scan, { purpose });
      expect(insertValues).toHaveBeenCalledWith(
        expect.objectContaining({ purpose, computedRating: 9767 }),
      );
    },
  );
});

describe('CabinetIdentityMatcherService claim snapshot fencing', () => {
  function serviceWithSnapshot(updatedAt: Date) {
    return new CabinetIdentityMatcherService(
      {} as never,
      {} as never,
      {
        get: jest.fn().mockResolvedValue({
          updatedAt,
          friends: [
            {
              friendCode: '123456789012345',
              userName: 'TARGET',
              rating: 15_000,
            },
          ],
        }),
      } as never,
      {} as never,
      {} as never,
      {} as never,
    );
  }

  const attempt = {
    id: 'attempt',
    status: 'waiting_snapshot',
    purpose: 'login',
    cabinetUserId: 1,
    rivalName: 'TARGET',
    computedRating: 15_000,
    botUserFriendCode: '999999999999999',
    createdAt: new Date('2026-08-09T00:00:00.000Z'),
    updatedAt: new Date('2026-08-09T00:00:00.000Z'),
  } as const;

  it('ignores the capacity-refresh snapshot taken before addRival', async () => {
    const service = serviceWithSnapshot(new Date('2026-08-09T00:00:01.000Z'));
    await expect(
      service.resolveAttemptSnapshot(
        attempt as never,
        new Date('2026-08-09T00:00:02.000Z'),
      ),
    ).resolves.toEqual({ kind: 'waiting' });
  });

  it('matches only after the post-addRival refresh timestamp', async () => {
    const refreshedAt = new Date('2026-08-09T00:00:02.000Z');
    const service = serviceWithSnapshot(refreshedAt);
    await expect(
      service.resolveAttemptSnapshot(attempt as never, refreshedAt),
    ).resolves.toEqual({
      kind: 'found',
      friendCode: '123456789012345',
      botFriendCode: '999999999999999',
    });
  });

  it('matches rivalName trimmed of leading/trailing full-width spaces (\\u3000)', async () => {
    const refreshedAt = new Date('2026-08-09T00:00:02.000Z');
    const service = new CabinetIdentityMatcherService(
      {} as never,
      {} as never,
      {
        get: jest.fn().mockResolvedValue({
          updatedAt: refreshedAt,
          friends: [
            {
              friendCode: '644441758417004',
              userName: 'Ｕｔｏｐｉａ',
              rating: 15_242,
            },
          ],
        }),
      } as never,
      {} as never,
      {} as never,
      {} as never,
    );
    await expect(
      service.resolveAttemptSnapshot(
        {
          ...attempt,
          rivalName: '\u3000Ｕｔｏｐｉａ\u3000',
          computedRating: 15_242,
        } as never,
        refreshedAt,
      ),
    ).resolves.toEqual({
      kind: 'found',
      friendCode: '644441758417004',
      botFriendCode: '999999999999999',
    });
  });
});

const TOLERANCE_REFRESHED_AT = new Date('2026-12-20T00:00:00.000Z');

function makeMatcherWithFriends(
  friends: Array<{
    friendCode: string;
    userName: string | null;
    rating: number | null;
  }>,
) {
  const service = new CabinetIdentityMatcherService(
    {} as never,
    {} as never,
    {
      get: jest.fn().mockResolvedValue({
        updatedAt: TOLERANCE_REFRESHED_AT,
        friends,
      }),
    } as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const logger = (service as unknown as { logger: Logger }).logger;
  const logSpy = jest.spyOn(logger, 'log').mockImplementation(() => undefined);
  const warnSpy = jest
    .spyOn(logger, 'warn')
    .mockImplementation(() => undefined);
  return { service, logSpy, warnSpy };
}

function makeToleranceAttempt(rivalName: string, computedRating: number) {
  return {
    id: 'attempt-tol',
    status: 'waiting_snapshot',
    purpose: 'login',
    cabinetUserId: 1001,
    rivalName,
    computedRating,
    botUserFriendCode: '999999999999999',
    createdAt: TOLERANCE_REFRESHED_AT,
    updatedAt: TOLERANCE_REFRESHED_AT,
  } as const;
}

describe('CabinetIdentityMatcherService two-tier rating tolerance matches', () => {
  it('prefers exact match over tolerant match when both exist', async () => {
    const { service, logSpy, warnSpy } = makeMatcherWithFriends([
      { friendCode: '111111111111111', userName: 'PLAYER', rating: 15_415 },
      { friendCode: '222222222222222', userName: 'PLAYER', rating: 15_414 },
    ]);

    await expect(
      service.resolveAttemptSnapshot(
        makeToleranceAttempt('PLAYER', 15_414) as never,
        TOLERANCE_REFRESHED_AT,
      ),
    ).resolves.toEqual({
      kind: 'found',
      friendCode: '222222222222222',
      botFriendCode: '999999999999999',
    });
    expect(logSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it.each([
    { diff: +1, matchedRating: 15_415, expectedDiffText: 'diff=+1' },
    { diff: +50, matchedRating: 15_464, expectedDiffText: 'diff=+50' },
    { diff: -50, matchedRating: 15_364, expectedDiffText: 'diff=-50' },
  ])(
    'matches uniquely within tolerance for diff=$diff and logs info',
    async ({ matchedRating, expectedDiffText }) => {
      const { service, logSpy, warnSpy } = makeMatcherWithFriends([
        {
          friendCode: '333333333333333',
          userName: 'PLAYER',
          rating: matchedRating,
        },
      ]);

      await expect(
        service.resolveAttemptSnapshot(
          makeToleranceAttempt('PLAYER', 15_414) as never,
          TOLERANCE_REFRESHED_AT,
        ),
      ).resolves.toEqual({
        kind: 'found',
        friendCode: '333333333333333',
        botFriendCode: '999999999999999',
      });
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringContaining('name=PLAYER'),
      );
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringContaining('computedRating=15414'),
      );
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringContaining(`matchedRating=${matchedRating}`),
      );
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringContaining(expectedDiffText),
      );
      expect(warnSpy).not.toHaveBeenCalled();
    },
  );
});

describe('CabinetIdentityMatcherService two-tier tolerance rejections', () => {
  it('rejects ambiguous exact matches and logs reason=ambiguous_exact_match', async () => {
    const { service, warnSpy } = makeMatcherWithFriends([
      { friendCode: '111111111111111', userName: 'PLAYER', rating: 15_414 },
      { friendCode: '222222222222222', userName: 'PLAYER', rating: 15_414 },
    ]);

    const result = await service.resolveAttemptSnapshot(
      makeToleranceAttempt('PLAYER', 15_414) as never,
      TOLERANCE_REFRESHED_AT,
    );
    expect(result.kind).toBe('failed');
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('reason=ambiguous_exact_match'),
    );
  });

  it.each([
    { diff: +51, candidateRating: 15_465 },
    { diff: -51, candidateRating: 15_363 },
  ])(
    'rejects diff=$diff outside ±50 tolerance and logs reason=rating_mismatch',
    async ({ candidateRating }) => {
      const { service, warnSpy } = makeMatcherWithFriends([
        {
          friendCode: '444444444444444',
          userName: 'PLAYER',
          rating: candidateRating,
        },
      ]);

      const result = await service.resolveAttemptSnapshot(
        makeToleranceAttempt('PLAYER', 15_414) as never,
        TOLERANCE_REFRESHED_AT,
      );
      expect(result.kind).toBe('failed');
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('reason=rating_mismatch'),
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('name=PLAYER'),
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('computedRating=15414'),
      );
    },
  );

  it('rejects ambiguous tolerant matches (>1 candidate within ±50) and logs reason=ambiguous_tolerant_match', async () => {
    const { service, warnSpy } = makeMatcherWithFriends([
      { friendCode: '555555555555555', userName: 'PLAYER', rating: 15_415 },
      { friendCode: '666666666666666', userName: 'PLAYER', rating: 15_420 },
    ]);

    const result = await service.resolveAttemptSnapshot(
      makeToleranceAttempt('PLAYER', 15_414) as never,
      TOLERANCE_REFRESHED_AT,
    );
    expect(result.kind).toBe('failed');
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('reason=ambiguous_tolerant_match'),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('555555555555555'),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('666666666666666'),
    );
  });

  it('logs reason=name_not_found when no candidate matches rivalName', async () => {
    const { service, warnSpy } = makeMatcherWithFriends([
      { friendCode: '777777777777777', userName: 'OTHER', rating: 15_414 },
    ]);

    const result = await service.resolveAttemptSnapshot(
      makeToleranceAttempt('PLAYER', 15_414) as never,
      TOLERANCE_REFRESHED_AT,
    );
    expect(result.kind).toBe('failed');
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('reason=name_not_found'),
    );
  });

  it('ignores candidates with null rating in tolerant tier', async () => {
    const { service, warnSpy } = makeMatcherWithFriends([
      { friendCode: '888888888888888', userName: 'PLAYER', rating: null },
    ]);

    const result = await service.resolveAttemptSnapshot(
      makeToleranceAttempt('PLAYER', 15_414) as never,
      TOLERANCE_REFRESHED_AT,
    );
    expect(result.kind).toBe('failed');
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });
});

describe('CabinetIdentityMatcherService resolveFriendCode failure logging', () => {
  it('logs structured warning when resolveFriendCode fails', async () => {
    const service = new CabinetIdentityMatcherService(
      {
        addRival: jest.fn().mockRejectedValue(new Error('sdgb timeout')),
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const logger = (service as unknown as { logger: Logger }).logger;
    const warnSpy = jest
      .spyOn(logger, 'warn')
      .mockImplementation(() => undefined);

    await expect(
      service.resolveFriendCode(
        {
          cabinetUserId: 123456,
          rivalName: 'PLAYER',
          rating: 15_414,
          totalAwake: null,
          ratingSource: 'computed_b50',
          bot: { friendCode: '999999999999999', cabinetUserId: 999 },
        },
        {
          tagPrefix: 'qr-login',
          context: 'QR-login attemptId=test-1',
          source: 'qr_login',
        },
      ),
    ).rejects.toThrow('sdgb timeout');

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('purpose=qr_login'),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('cabinetUserId=123456'),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('rivalName=PLAYER'),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('computedRating=15414'),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('error=sdgb timeout'),
    );
  });
});

function makeResolveZeroZeroHarness(
  friends: Array<{
    friendCode: string;
    userName: string;
    rating: number;
    awakeningCount: number;
  }>,
) {
  const preUpdatedAt = new Date(Date.now() - 60_000);
  const postUpdatedAt = new Date(Date.now() + 60_000);
  const snapshot = {
    get: jest
      .fn()
      .mockResolvedValueOnce({ updatedAt: preUpdatedAt, friends })
      .mockResolvedValueOnce({ updatedAt: postUpdatedAt, friends }),
  };
  const jobs = {
    create: jest.fn().mockResolvedValue({ jobId: 'refresh-job-1' }),
  };
  const pg = {
    db: {
      select: jest.fn(() => ({
        from: jest.fn(() => ({
          where: jest.fn().mockResolvedValue([]),
        })),
      })),
    },
  };
  const service = new CabinetIdentityMatcherService(
    {
      addRival: jest.fn().mockResolvedValue({ returnCode1: 0, returnCode2: 0 }),
    } as never,
    {} as never,
    snapshot as never,
    jobs as never,
    pg as never,
    {} as never,
  );
  return { service, jobs };
}

describe('CabinetIdentityMatcherService resolveFriendCode (0, 0) handling', () => {
  it('continues to friend-list refresh on addRival (0, 0) and matches already-friend user', async () => {
    const { service, jobs } = makeResolveZeroZeroHarness([
      {
        friendCode: '223692109830390',
        userName: 'EXISTING',
        rating: 15_414,
        awakeningCount: 100,
      },
    ]);

    const resolved = await service.resolveFriendCode(
      {
        cabinetUserId: 123456,
        rivalName: 'EXISTING',
        rating: 15_414,
        totalAwake: 100,
        ratingSource: 'preview',
        bot: { friendCode: '336560109012350', cabinetUserId: 999 },
      },
      {
        tagPrefix: 'qr-login',
        context: 'QR-login attemptId=test-already-friend',
        source: 'qr_login',
      },
    );

    expect(resolved).toBe('223692109830390');
    expect(jobs.create).toHaveBeenCalledTimes(1);
  });

  it('throws 100-friend-limit error on addRival (0, 0) when user is absent from refreshed friend list', async () => {
    const { service } = makeResolveZeroZeroHarness([
      {
        friendCode: '999999999999999',
        userName: 'OTHER',
        rating: 14_000,
        awakeningCount: 50,
      },
    ]);

    await expect(
      service.resolveFriendCode(
        {
          cabinetUserId: 123456,
          rivalName: 'FULL_USER',
          rating: 15_414,
          totalAwake: 100,
          ratingSource: 'preview',
          bot: { friendCode: '336560109012350', cabinetUserId: 999 },
        },
        {
          tagPrefix: 'qr-login',
          context: 'QR-login attemptId=test-full-friends',
          source: 'qr_login',
        },
      ),
    ).rejects.toThrow('你的舞萌好友可能已满 100 人，请删除 1 位好友后重新扫码');
  });
});
