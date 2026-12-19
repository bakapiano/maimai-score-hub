import { buildB50RatingSummary, getRating, isApFc } from './rating';

describe('buildB50RatingSummary', () => {
  it('sums the best 15 new charts and best 35 old charts', () => {
    const newScores = Array.from({ length: 16 }, (_, index) => ({
      musicId: `new-${index}`,
      rating: 100 + index,
      isNew: true,
      type: 'dx',
    }));
    const oldScores = Array.from({ length: 36 }, (_, index) => ({
      musicId: `old-${index}`,
      rating: 200 + index,
      isNew: false,
      type: 'standard',
    }));

    const scores = [
      ...newScores,
      ...oldScores,
      { musicId: 'utage', rating: 999, isNew: true, type: 'utage' },
      { musicId: 'unknown', rating: 999, isNew: null, type: 'dx' },
      { musicId: 'unrated', rating: null, isNew: true, type: 'dx' },
      { musicId: 'invalid', rating: NaN, isNew: true, type: 'dx' },
    ];
    const summary = buildB50RatingSummary(
      scores,
      new Set(scores.map((score) => score.musicId)),
    );

    expect(summary.newTop).toHaveLength(15);
    expect(summary.oldTop).toHaveLength(35);
    expect(summary.newSum).toBe(1_620);
    expect(summary.oldSum).toBe(7_630);
    expect(summary.totalSum).toBe(9_250);
  });

  it('fills both buckets from active songs while preserving historical scores', () => {
    const active = [
      ...Array.from({ length: 16 }, (_, index) => ({
        musicId: `new-${index}`,
        rating: 200 + index,
        isNew: true,
      })),
      ...Array.from({ length: 36 }, (_, index) => ({
        musicId: `old-${index}`,
        rating: 100 + index,
        isNew: false,
      })),
    ];
    const deleted = [
      { musicId: 'deleted-new', rating: 999, isNew: true },
      { musicId: 'deleted-old', rating: 999, isNew: false },
    ];
    const scores = Object.freeze(
      [...deleted, ...active].map((score) => Object.freeze(score)),
    );
    const before = JSON.stringify(scores);
    const catalog = new Map(active.map((score) => [score.musicId, {}]));
    const summary = buildB50RatingSummary(scores, catalog);

    expect(summary.newTop).toHaveLength(15);
    expect(summary.oldTop).toHaveLength(35);
    expect(summary.newTop.at(-1)?.musicId).toBe('new-1');
    expect(summary.oldTop.at(-1)?.musicId).toBe('old-1');
    expect(summary.newSum).toBe(3120);
    expect(summary.oldSum).toBe(4130);
    expect(summary.totalSum).toBe(7250);
    expect(JSON.stringify(scores)).toBe(before);
  });

  it('returns empty buckets for an empty catalog or only deleted scores', () => {
    const scores = [{ musicId: 'deleted', rating: 999, isNew: false }];
    for (const catalog of [new Set<string>(), new Set(['active'])]) {
      expect(buildB50RatingSummary(scores, catalog)).toEqual({
        newTop: [],
        oldTop: [],
        newSum: 0,
        oldSum: 0,
        totalSum: 0,
      });
    }
  });

  it('re-evaluates the same scores against a changed catalog', () => {
    const scores = [
      { musicId: '1', rating: 300, isNew: true },
      { musicId: '10001', rating: 200, isNew: false },
    ];
    expect(
      buildB50RatingSummary(scores, new Set(['1', '10001'])).totalSum,
    ).toBe(500);
    expect(buildB50RatingSummary(scores, new Set(['10001'])).totalSum).toBe(
      200,
    );
  });
});

describe('getRating (2027 / CiRCLE AP +1 bonus)', () => {
  it('adds +1 rating for AP and AP+ at achievement >= 100%', () => {
    expect(getRating(13.4, 100.5)).toBe(301);
    expect(getRating(13.4, 100.5, null)).toBe(301);
    expect(getRating(13.4, 100.5, 'fc')).toBe(301);
    expect(getRating(13.4, 100.5, 'fcp')).toBe(301);
    expect(getRating(13.4, 100.5, 'ap')).toBe(302);
    expect(getRating(13.4, 100.5, 'app')).toBe(302);
    expect(getRating(13.4, 100.5, 'AP+')).toBe(302);

    // SSS / 100.0000% AP also receives +1
    expect(getRating(13.5, 100.0)).toBe(291);
    expect(getRating(13.5, 100.0, 'ap')).toBe(292);
    expect(getRating(13.5, 100.4999)).toBe(301);
    expect(getRating(13.5, 100.4999, 'ap')).toBe(302);
  });

  it('does not add AP bonus when achievement is below 100%', () => {
    expect(getRating(13.5, 99.9999, 'ap')).toBe(getRating(13.5, 99.9999));
    expect(getRating(13.5, 98.0, 'app')).toBe(getRating(13.5, 98.0));
  });

  it('recognizes AP / AP+ combo strings', () => {
    expect(isApFc('ap')).toBe(true);
    expect(isApFc('app')).toBe(true);
    expect(isApFc('ap+')).toBe(true);
    expect(isApFc('applus')).toBe(true);
    expect(isApFc('fc')).toBe(false);
    expect(isApFc('fcp')).toBe(false);
    expect(isApFc(null)).toBe(false);
  });
});
