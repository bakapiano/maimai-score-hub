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
