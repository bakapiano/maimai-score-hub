import {
  buildB50RatingSummary,
  type SdgbWorkerMusicEntry,
} from '@maimai-score-hub/shared';
import type * as Shared from '@maimai-score-hub/shared';
import { getRating } from '../../../common/rating';
import type { ChartPayload } from '../../music/music.types';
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
        from: jest.fn(() => Promise.resolve([...catalog.values()])),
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
