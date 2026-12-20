/* eslint-disable max-lines-per-function */
import {
  classifyRivalScoreChanges,
  computeChartWeight,
  dxnetDiffForChange,
  type MusicNotesLike,
  type RivalScoreChangeLike,
} from './auto-update-fc-probability';

describe('computeChartWeight', () => {
  it('computes weight for 4-element standard charts [T, H, S, B]', () => {
    // 100 + 2*50 + 3*40 + 5*10 = 100 + 100 + 120 + 50 = 370
    expect(computeChartWeight([100, 50, 40, 10])).toBe(370);
  });

  it('computes weight for 5-element DX charts [T, H, S, U, B]', () => {
    // 200 + 2*30 + 3*20 + 80 + 5*12 = 200 + 60 + 60 + 80 + 60 = 460
    expect(computeChartWeight([200, 30, 20, 80, 12])).toBe(460);
  });

  it('unwraps { notes: [...] } wrapper objects', () => {
    expect(computeChartWeight({ notes: [100, 0, 0, 0] })).toBe(100);
    expect(computeChartWeight({ notes: [100, 10, 10, 20, 5] })).toBe(195);
  });

  it('returns null for empty, malformed, or zero-weight notes', () => {
    expect(computeChartWeight(null)).toBeNull();
    expect(computeChartWeight(undefined)).toBeNull();
    expect(computeChartWeight([])).toBeNull();
    expect(computeChartWeight([1, 2, 3])).toBeNull();
    expect(computeChartWeight([1, 2, 3, 4, 5, 6])).toBeNull();
    expect(computeChartWeight([0, 0, 0, 0])).toBeNull();
    expect(computeChartWeight([10, -1, 0, 0])).toBeNull();
    expect(computeChartWeight([10, Number.NaN, 0, 0])).toBeNull();
    expect(computeChartWeight({ notes: 'invalid' })).toBeNull();
  });
});

describe('dxnetDiffForChange', () => {
  it('maps utage to diff 10 and normal charts to chartIndex', () => {
    expect(dxnetDiffForChange({ type: 'utage', chartIndex: 0 })).toBe(10);
    expect(dxnetDiffForChange({ type: 'utage', chartIndex: 10 })).toBe(10);
    expect(dxnetDiffForChange({ type: 'dx', chartIndex: 3 })).toBe(3);
    expect(dxnetDiffForChange({ type: 'standard', chartIndex: 4 })).toBe(4);
  });
});

describe('classifyRivalScoreChanges', () => {
  // W = 1000 => lossInTaps = (101 - ach) * 10
  const musicById = new Map<string, MusicNotesLike>([
    [
      '100',
      {
        id: '100',
        type: 'dx',
        charts: [
          { notes: [1000, 0, 0, 0, 0] },
          { notes: [1000, 0, 0, 0, 0] },
          { notes: [1000, 0, 0, 0, 0] },
          { notes: [1000, 0, 0, 0, 0] },
          { notes: [1000, 0, 0, 0, 0] },
        ],
      },
    ],
    [
      '200',
      {
        id: '200',
        type: 'utage',
        charts: [{ notes: [500, 0, 0, 0] }],
      },
    ],
  ]);

  const makeChange = (
    overrides: Partial<RivalScoreChangeLike>,
  ): RivalScoreChangeLike => ({
    musicId: '100',
    chartIndex: 3,
    type: 'dx',
    before: {},
    after: { score: '100.0000%' },
    ...overrides,
  });

  it('skips 101.0000% (already inferred app) and existing app/ap+ from fast and settled lanes', () => {
    const result = classifyRivalScoreChanges(
      [
        makeChange({ chartIndex: 2, after: { score: '101.0000%' } }),
        makeChange({
          chartIndex: 3,
          before: { fc: 'app' },
          after: { score: '100.9000%' },
        }),
        makeChange({
          chartIndex: 4,
          before: { fc: 'ap+' },
          after: { score: '100.8000%' },
        }),
      ],
      musicById,
    );

    expect(result).toEqual({
      fastDiffs: [],
      fastApDiffs: [],
      settledOnlyDiffs: [],
      allChangedDiffs: [2, 3, 4],
    });
  });

  it('classifies potential AP (100.5 <= ach < 101.0 and !isAp) into fastApDiffs and fastDiffs', () => {
    const result = classifyRivalScoreChanges(
      [
        makeChange({
          chartIndex: 3,
          before: { fc: null },
          after: { score: '100.5000%' },
        }),
        makeChange({
          chartIndex: 4,
          before: { fc: 'fcp' },
          after: { score: '100.9500%' },
        }),
        makeChange({
          chartIndex: 2,
          before: { fc: 'ap' },
          after: { score: '100.9500%' },
        }),
      ],
      musicById,
    );

    expect(result).toEqual({
      fastDiffs: [3, 4],
      fastApDiffs: [3, 4],
      settledOnlyDiffs: [2],
      allChangedDiffs: [2, 3, 4],
    });
  });

  it('applies lossInTaps thresholds for none (<8), fc (<5), and fcp (<100.5 -> settled)', () => {
    // W = 1000 => ach 100.21 => lossInTaps = 7.9 (< 8 -> fast)
    //             ach 100.20 => lossInTaps = 8.0 (>= 8 -> settled)
    //             ach 100.51 for fc -> potential AP (fastAp + fast)
    //             ach 100.49 for fc => lossInTaps = 5.1 (>= 5 -> settled)
    //             ach 100.51? let's test W=500 on utage (music 200): ach 100.1 => lossInTaps = 4.5 (< 5 -> fast)
    const result = classifyRivalScoreChanges(
      [
        makeChange({
          chartIndex: 0,
          before: { fc: null },
          after: { score: '100.2100%' },
        }),
        makeChange({
          chartIndex: 1,
          before: { fc: null },
          after: { score: '100.2000%' },
        }),
        makeChange({
          chartIndex: 2,
          before: { fc: 'fc' },
          after: { score: '100.4900%' },
        }),
        makeChange({
          musicId: '200',
          chartIndex: 10,
          type: 'utage',
          before: { fc: 'fc' },
          after: { score: '100.1000%' },
        }),
        makeChange({
          chartIndex: 4,
          before: { fc: 'fcp' },
          after: { score: '100.4500%' },
        }),
      ],
      musicById,
    );

    expect(result).toEqual({
      fastDiffs: [0, 10],
      fastApDiffs: [],
      settledOnlyDiffs: [1, 2, 4],
      allChangedDiffs: [0, 1, 2, 4, 10],
    });
  });

  it('conservatively classifies into fastDiffs when chart notes weight is missing', () => {
    const result = classifyRivalScoreChanges(
      [
        makeChange({
          musicId: 'missing-song',
          chartIndex: 3,
          before: { fc: null },
          after: { score: '95.0000%' },
        }),
        makeChange({
          musicId: 'missing-song',
          chartIndex: 2,
          before: { fc: 'fc' },
          after: { score: '95.0000%' },
        }),
      ],
      musicById,
    );

    expect(result).toEqual({
      fastDiffs: [2, 3],
      fastApDiffs: [],
      settledOnlyDiffs: [],
      allChangedDiffs: [2, 3],
    });
  });

  it('excludes fastDiffs from settledOnlyDiffs when both high and low prob changes share a diff', () => {
    const result = classifyRivalScoreChanges(
      [
        makeChange({
          chartIndex: 3,
          before: { fc: null },
          after: { score: '97.0000%' },
        }),
        makeChange({
          chartIndex: 3,
          before: { fc: null },
          after: { score: '100.8000%' },
        }),
      ],
      musicById,
    );

    expect(result).toEqual({
      fastDiffs: [3],
      fastApDiffs: [3],
      settledOnlyDiffs: [],
      allChangedDiffs: [3],
    });
  });
});
