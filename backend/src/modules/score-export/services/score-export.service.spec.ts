import type { SyncScore } from '../../sync/sync.types';
import {
  renderBest50Image,
  renderLevelScoresImage,
  renderScoreHistoryImage,
  renderVersionScoresImage,
} from '../rendering/score-export.render';
import { ScoreExportService } from './score-export.service';

jest.mock('../rendering/score-export.fonts', () => ({
  ensureFontsLoaded: jest.fn(),
}));

jest.mock('../rendering/score-export.render', () => ({
  renderBest50Image: jest.fn().mockResolvedValue(Buffer.from('best50')),
  renderLevelScoresImage: jest.fn().mockResolvedValue(Buffer.from('level')),
  renderScoreHistoryImage: jest.fn().mockResolvedValue(Buffer.from('history')),
  renderVersionScoresImage: jest.fn().mockResolvedValue(Buffer.from('version')),
}));

const FRIEND_CODE = '123456789012345';
const STALE_PROFILE_RATING = 12_345;
const CURRENT_RATING = 300;

const profile = {
  avatarUrl: null,
  title: null,
  titleColor: null,
  username: 'Tester',
  rating: STALE_PROFILE_RATING,
  ratingBgUrl: null,
  courseRankUrl: null,
  classRankUrl: null,
  awakeningCount: null,
};

const scores: SyncScore[] = [
  {
    musicId: '1',
    cid: 'new-chart',
    chartIndex: 0,
    type: 'dx',
    dxScore: '300',
    score: '100.0000%',
    fs: null,
    fc: null,
    rating: 200,
    isNew: true,
  },
  {
    musicId: '2',
    cid: 'old-chart',
    chartIndex: 0,
    type: 'standard',
    dxScore: '300',
    score: '100.0000%',
    fs: null,
    fc: null,
    rating: 100,
    isNew: false,
  },
];

const musics = [
  {
    id: '1',
    title: 'New Song',
    type: 'dx',
    version: 'prism',
    isNew: true,
    charts: [
      {
        cid: 'new-chart',
        level: '13',
        detailLevel: 13,
        notes: [100],
      },
    ],
  },
  {
    id: '2',
    title: 'Old Song',
    type: 'standard',
    version: 'festival',
    isNew: false,
    charts: [
      {
        cid: 'old-chart',
        level: '12',
        detailLevel: 12,
        notes: [100],
      },
    ],
  },
];

describe('ScoreExportService rating headers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each([false, true])(
    'uses current-catalog B50 for every image (deleted scores: %s)',
    async (withDeleted) => {
      const snapshot = withDeleted
        ? [
            ...scores,
            { ...scores[0], musicId: 'deleted-new', rating: 999 },
            { ...scores[1], musicId: 'deleted-old', rating: 999 },
          ]
        : scores;
      const before = JSON.stringify(snapshot);

      const syncs = {
        getLatestWithScores: jest.fn().mockResolvedValue({ scores: snapshot }),
      };
      const musicService = {
        findAll: jest.fn().mockResolvedValue(musics),
      };
      const scoreHistory = {
        listRawObservedBetween: jest.fn().mockResolvedValue([
          {
            id: 'change-1',
            friendCode: FRIEND_CODE,
            musicId: '1',
            chartIndex: 0,
            type: 'dx',
            observedAt: new Date('2026-08-15T04:00:00.000Z'),
            changedFields: ['rating'],
            before: { score: '99.0000%', dxScore: '290', rating: 190 },
            after: { score: '100.0000%', dxScore: '300', rating: 200 },
          },
        ]),
      };

      const service = new ScoreExportService(
        syncs as never,
        musicService as never,
        scoreHistory as never,
        {} as never,
        {
          findByFriendCode: jest.fn().mockResolvedValue({ profile }),
        } as never,
      );

      await service.generateBest50Image(FRIEND_CODE);
      await service.generateLevelScoresImage(FRIEND_CODE, '13');
      await service.generateVersionScoresImage(FRIEND_CODE, 'prism');
      await service.generateScoreHistoryImage(FRIEND_CODE, {
        date: '2026-08-15',
        start: Date.parse('2026-08-14T22:00:00.000Z'),
        end: Date.parse('2026-08-15T22:00:00.000Z'),
        timeZone: 'Asia/Shanghai',
        dayStartHour: 6,
        keyChangesOnly: false,
      });

      const best50Payload = jest.mocked(renderBest50Image).mock.calls[0][0];
      expect(best50Payload.rating).toBe(CURRENT_RATING);
      expect(best50Payload.newCards.map((card) => card.musicId)).toEqual(['1']);
      expect(best50Payload.oldCards.map((card) => card.musicId)).toEqual(['2']);
      expect(best50Payload.profile?.rating).toBe(STALE_PROFILE_RATING);
      expect(jest.mocked(renderLevelScoresImage).mock.calls[0][3]).toBe(
        CURRENT_RATING,
      );
      expect(jest.mocked(renderVersionScoresImage).mock.calls[0][3]).toBe(
        CURRENT_RATING,
      );
      expect(jest.mocked(renderScoreHistoryImage).mock.calls[0][0].rating).toBe(
        CURRENT_RATING,
      );
      expect(JSON.stringify(snapshot)).toBe(before);
    },
  );

  it('caches rendered B50 buffer per payload+format and invalidates on score or format change', async () => {
    let activeScores = scores;
    const syncs = {
      getLatestWithScores: jest.fn(() =>
        Promise.resolve({ scores: activeScores }),
      ),
    };
    const musicService = {
      findAll: jest.fn().mockResolvedValue(musics),
    };
    const service = new ScoreExportService(
      syncs as never,
      musicService as never,
      {} as never,
      {} as never,
      {
        findByFriendCode: jest.fn().mockResolvedValue({ profile }),
      } as never,
    );

    const first = await service.generateBest50Image(FRIEND_CODE);
    const second = await service.generateBest50Image(FRIEND_CODE);
    expect(second).toBe(first);
    expect(renderBest50Image).toHaveBeenCalledTimes(1);
    expect(jest.mocked(renderBest50Image).mock.calls[0][3]).toBe('jpeg');

    // Requesting png bypasses jpeg cache entry and passes format='png'.
    await service.generateBest50Image(FRIEND_CODE, 'png');
    expect(renderBest50Image).toHaveBeenCalledTimes(2);
    expect(jest.mocked(renderBest50Image).mock.calls[1][3]).toBe('png');

    // Score update invalidates the jpeg cache entry.
    activeScores = [
      { ...scores[0], rating: 205, score: '100.5000%' },
      scores[1],
    ];
    await service.generateBest50Image(FRIEND_CODE);
    expect(renderBest50Image).toHaveBeenCalledTimes(3);
  });
});
