import { drawCardGrid } from './score-export.card-renderer';
import { drawProfileHeader } from './score-export.profile-renderer';
import type { CanvasContext } from './score-export.render-utils';
import type { CompactCard } from '../score-export.types';

jest.mock('./score-export.assets', () => ({
  loadAsset: jest.fn().mockResolvedValue(null),
  loadFcAsset: jest.fn().mockResolvedValue(null),
  loadFsAsset: jest.fn().mockResolvedValue(null),
  loadDxScoreIconAsset: jest.fn().mockResolvedValue(null),
  loadRankAsset: jest.fn().mockResolvedValue(null),
  loadTypeAsset: jest.fn().mockResolvedValue(null),
}));

function createStubContext(): CanvasContext {
  return {
    drawImage: jest.fn(),
    fillRect: jest.fn(),
    fillText: jest.fn(),
    strokeText: jest.fn(),
    measureText: jest.fn().mockReturnValue({ width: 40 }),
    save: jest.fn(),
    restore: jest.fn(),
    beginPath: jest.fn(),
    moveTo: jest.fn(),
    lineTo: jest.fn(),
    quadraticCurveTo: jest.fn(),
    closePath: jest.fn(),
    fill: jest.fn(),
    stroke: jest.fn(),
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    lineJoin: 'miter',
  } as unknown as CanvasContext;
}

describe('score-export parallel asset loading', () => {
  it('fetches avatar, course rank, and class rank images concurrently in drawProfileHeader', async () => {
    const resolvers = new Map<string, () => void>();
    const started: string[] = [];
    const loadRemoteImage = jest.fn(
      (url: string) =>
        new Promise<null>((resolve) => {
          started.push(url);
          resolvers.set(url, () => resolve(null));
        }),
    );

    const ctx = createStubContext();
    const headerPromise = drawProfileHeader(
      ctx,
      {
        username: 'tester',
        title: null,
        titleColor: null,
        rating: 15000,
        ratingBgUrl: null,
        awakeningCount: null,
        avatarUrl: 'https://maimai.wahlap.com/avatar.png',
        courseRankUrl: 'https://maimai.wahlap.com/course.png',
        classRankUrl: 'https://maimai.wahlap.com/class.png',
      },
      15000,
      loadRemoteImage,
    );

    // All 3 remote fetches must be initiated before any of them resolves.
    expect(started).toEqual([
      'https://maimai.wahlap.com/avatar.png',
      'https://maimai.wahlap.com/course.png',
      'https://maimai.wahlap.com/class.png',
    ]);

    for (const finish of resolvers.values()) {
      finish();
    }
    await expect(headerPromise).resolves.toBe(200);
  });

  it('deduplicates musicId and preloads cover images concurrently in drawCardGrid', async () => {
    const makeCard = (
      musicId: string,
      chartIndex: number,
      type: string,
      title: string,
    ): CompactCard => ({
      musicId,
      chartIndex,
      type,
      title,
      score: '100.5000%',
      dxScore: '2000',
      dxScoreMax: 2100,
      dxStar: 4,
      rating: 300,
      fc: null,
      fs: null,
      detailLevelText: '13.5',
    });
    const cards: CompactCard[] = [
      makeCard('100', 3, 'dx', 'Song A'),
      makeCard('101', 3, 'dx', 'Song B'),
      makeCard('100', 4, 'dx', 'Song A Re:M'),
      makeCard('102', 2, 'std', 'Song C'),
    ];

    let active = 0;
    let maxActive = 0;
    const calledIds: string[] = [];
    const resolvers: Array<() => void> = [];

    const loadCoverImage = jest.fn((musicId: string) => {
      calledIds.push(musicId);
      active += 1;
      maxActive = Math.max(maxActive, active);
      return new Promise<null>((resolve) => {
        resolvers.push(() => {
          active -= 1;
          resolve(null);
        });
      });
    });

    const ctx = createStubContext();
    const gridPromise = drawCardGrid(ctx, cards, 0, 0, [], loadCoverImage);

    // All 3 unique covers should be in flight simultaneously (and '100' only loaded once).
    expect(calledIds).toEqual(['100', '101', '102']);
    expect(maxActive).toBe(3);

    for (const finish of resolvers) {
      finish();
    }
    await gridPromise;
    expect(loadCoverImage).toHaveBeenCalledTimes(3);
  });
});
