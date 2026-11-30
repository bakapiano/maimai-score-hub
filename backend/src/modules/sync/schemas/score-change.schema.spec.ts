import { ScoreChangeSchema } from './score-change.schema';

describe('ScoreChangeSchema indexes', () => {
  it('keeps every non-redundant index and uses compound prefixes for timeline reads', () => {
    const indexes = ScoreChangeSchema.indexes();
    expect(indexes.map(([keys]) => keys)).toEqual([
      { id: 1 },
      { changeSetId: 1 },
      { friendCode: 1, observedAt: -1, _id: -1 },
      {
        friendCode: 1,
        musicId: 1,
        chartIndex: 1,
        type: 1,
        observedAt: -1,
        _id: -1,
      },
      { ownerUserId: 1, observedAt: -1 },
      { observedAt: 1, friendCode: 1 },
      { sourceType: 1, sourceId: 1, musicId: 1, chartIndex: 1 },
    ]);
    expect(indexes).toEqual(
      expect.arrayContaining([
        [
          { friendCode: 1, observedAt: -1, _id: -1 },
          expect.objectContaining({ name: 'friend_timeline' }),
        ],
        [
          { observedAt: 1, friendCode: 1 },
          expect.objectContaining({ name: 'daily_changed_users' }),
        ],
        [
          { sourceType: 1, sourceId: 1, musicId: 1, chartIndex: 1 },
          expect.objectContaining({
            name: 'source_chart_unique',
            unique: true,
          }),
        ],
      ]),
    );
  });
});
