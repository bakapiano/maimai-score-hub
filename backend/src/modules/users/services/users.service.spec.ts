import { UsersService } from './users.service';

describe('UsersService score-derived profile rating', () => {
  it('merges rating into profile behind the score-version fence', async () => {
    const query = jest
      .fn()
      .mockResolvedValue([{ friend_code: '634142510810999' }]);
    const service = new UsersService({ query } as never);

    await expect(
      service.updateProfileRatingFromScores({
        friendCode: '634142510810999',
        rating: 15_432,
        scoreVersion: 7,
      }),
    ).resolves.toBe(true);

    expect(query).toHaveBeenCalledTimes(1);
    const [sqlText, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sqlText).toContain('UPDATE users');
    expect(sqlText).toContain('profile_rating_score_version IS NULL');
    expect(sqlText).toContain('profile_rating_score_version <= $4');
    expect(sqlText).toContain(
      "jsonb_build_object('rating', $3::double precision)",
    );
    expect(params).toEqual([
      '634142510810999',
      JSON.stringify({
        avatarUrl: null,
        title: null,
        titleColor: null,
        username: null,
        rating: null,
        ratingBgUrl: null,
        courseRankUrl: null,
        classRankUrl: null,
        awakeningCount: null,
      }),
      15_432,
      7,
    ]);
  });

  it('returns false when fenced by a newer scoreVersion', async () => {
    const query = jest.fn().mockResolvedValue([]);
    const service = new UsersService({ query } as never);

    await expect(
      service.updateProfileRatingFromScores({
        friendCode: '634142510810999',
        rating: 15_000,
        scoreVersion: 5,
      }),
    ).resolves.toBe(false);
  });
});

describe('UsersService.findOrCreateByFriendCode', () => {
  it('returns the existing user cleanly when ON CONFLICT DO NOTHING resolves a concurrent create race', async () => {
    const existingRow = {
      id: '507f1f77bcf86cd799439011',
      friendCode: '634142510810999',
      username: null,
      passwordHash: null,
      passwordUpdatedAt: null,
      divingFishImportToken: null,
      lxnsImportToken: null,
      profile: null,
      profileRatingScoreVersion: null,
      lastActiveAt: null,
      cabinetUserId: null,
      autoUpdate: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const returning = jest.fn().mockResolvedValue([]);
    const onConflictDoNothing = jest.fn().mockReturnValue({ returning });
    const values = jest.fn().mockReturnValue({ onConflictDoNothing });
    const pg = {
      db: {
        insert: jest.fn().mockReturnValue({ values }),
        select: jest.fn().mockReturnValue({
          from: jest.fn().mockReturnValue({
            where: jest.fn().mockReturnValue({
              limit: jest.fn().mockResolvedValue([existingRow]),
            }),
          }),
        }),
      },
    };
    const service = new UsersService(pg as never);

    const result = await service.findOrCreateByFriendCode({
      friendCode: '634142510810999',
    });

    expect(onConflictDoNothing).toHaveBeenCalledTimes(1);
    expect(result.created).toBe(false);
    expect(result.user._id).toBe(existingRow.id);
    expect(result.user.friendCode).toBe('634142510810999');
  });
});

describe('UsersService.clearProberImportToken', () => {
  it('guards the update by expectedToken when supplied and reports whether a row was cleared', async () => {
    const returning = jest
      .fn()
      .mockResolvedValueOnce([{ id: '507f1f77bcf86cd799439011' }])
      .mockResolvedValueOnce([]);
    const where = jest.fn().mockReturnValue({ returning });
    const set = jest.fn().mockReturnValue({ where });
    const pg = {
      db: {
        update: jest.fn().mockReturnValue({ set }),
      },
    };
    const service = new UsersService(pg as never);

    await expect(
      service.clearProberImportToken('634142510810999', 'divingFish', 'tok-1'),
    ).resolves.toBe(true);
    await expect(
      service.clearProberImportToken('634142510810999', 'lxns', 'stale-tok'),
    ).resolves.toBe(false);

    expect(set).toHaveBeenNthCalledWith(1, { divingFishImportToken: null });
    expect(set).toHaveBeenNthCalledWith(2, { lxnsImportToken: null });
    expect(where).toHaveBeenCalledTimes(2);
  });
});

describe('UsersService.patchProfilesFromFriendList', () => {
  it('keeps only fields from the newest observation per player without promoting stale fields past the watermark', async () => {
    const query = jest
      .fn()
      .mockResolvedValue([{ friend_code: '111111111111111' }]);
    const service = new UsersService({ query } as never);

    const res = await service.patchProfilesFromFriendList([
      {
        friendCode: '111111111111111',
        userName: 'OLD_NAME',
        rating: 15_000,
        title: 'Stale Title From 10:01',
        observedAt: new Date('2026-12-14T10:01:00.000Z'),
      },
      {
        friendCode: '111111111111111',
        userName: 'NEW_NAME',
        rating: 15_500,
        title: null,
        observedAt: new Date('2026-12-14T10:03:00.000Z'),
      },
      {
        friendCode: '111111111111111',
        avatarUrl: 'https://example.test/avatar.png',
        observedAt: new Date('2026-12-14T10:03:00.000Z'),
      },
    ]);

    expect(res).toEqual({ matched: 1, modified: 1 });
    expect(query).toHaveBeenCalledTimes(1);
    const [sqlText, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sqlText).toContain('friend_profile_updated_at = GREATEST');
    expect(sqlText).toContain('v.observed_at >= u.friend_profile_updated_at');
    expect(params).toEqual([
      ['111111111111111'],
      [
        JSON.stringify({
          username: 'NEW_NAME',
          rating: 15_500,
          avatarUrl: 'https://example.test/avatar.png',
        }),
      ],
      ['2026-12-14T10:03:00.000Z'],
    ]);
  });
});
