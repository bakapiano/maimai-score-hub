import { StringCodec } from 'nats';

import { SdgbNatsTimeoutError } from '../../sdgb-worker/services/sdgb-nats-client.service';
import type { SyncScore } from '../../sync/sync.types';
import {
  slimLevelBucketForNats,
  slimVersionBucketForNats,
  SCORE_EXPORT_RENDER_SUBJECT,
  type ScoreExportRenderRequest,
} from '../score-export.nats';
import type {
  ChartEntry,
  LevelBucket,
  MusicRow,
  VersionBucket,
} from '../score-export.types';
import { ScoreExportService } from './score-export.service';

jest.mock('../rendering/score-export.fonts', () => ({
  ensureFontsLoaded: jest.fn(),
}));

jest.mock('../rendering/score-export.render', () => ({
  renderBest50Image: jest.fn().mockResolvedValue(Buffer.from('b50-bytes')),
  renderLevelScoresImage: jest
    .fn()
    .mockResolvedValue(Buffer.from('level-bytes')),
  renderVersionScoresImage: jest
    .fn()
    .mockResolvedValue(Buffer.from('version-bytes')),
  renderScoreHistoryImage: jest
    .fn()
    .mockResolvedValue(Buffer.from('history-bytes')),
  renderCustomViewImage: jest
    .fn()
    .mockResolvedValue(Buffer.from('custom-bytes')),
}));

const FRIEND_CODE = '123456789012345';

function makeFatMusic(idx: number): MusicRow {
  return {
    id: String(1000 + idx),
    title: `Track Title Number ${idx} (Extended Mix)`,
    type: idx % 2 === 0 ? 'dx' : 'standard',
    artist: `Composer Name ${idx} feat. Vocalist`,
    category: 'POPS & ANIME',
    bpm: 180,
    version: 'prism',
    isNew: idx % 5 === 0,
    charts: [0, 1, 2, 3, 4].map((ci) => ({
      cid: `cid-${idx}-${ci}`,
      level: ci === 3 ? '13' : String(7 + ci),
      detailLevel: ci === 3 ? 13 + (idx % 6) * 0.1 : 7 + ci + 0.5,
      charter: `Note Designer ${idx}-${ci}`,
      notes: {
        tap: 300 + ci * 50,
        hold: 40 + ci * 5,
        slide: 30 + ci * 4,
        touch: 20 + ci * 3,
        break: 15 + ci * 2,
      },
    })),
  } as unknown as MusicRow;
}

function makeScore(music: MusicRow, chartIndex: number): SyncScore {
  return {
    musicId: music.id,
    cid: `cid-${music.id}-${chartIndex}`,
    chartIndex,
    type: music.type ?? 'dx',
    dxScore: '1420',
    score: '100.5123%',
    fs: 'fs',
    fc: 'fc',
    rating: 295,
    isNew: false,
  };
}

function makeService(overrides: {
  musics: MusicRow[];
  scores: SyncScore[];
  natsRequest?: jest.Mock;
  ossUpload?: jest.Mock;
  ossDirectEnabled?: boolean;
  redisGetJson?: jest.Mock;
  redisSetJson?: jest.Mock;
}) {
  const syncs = {
    getLatestWithScores: jest.fn().mockResolvedValue({
      scores: overrides.scores,
      scoreVersion: 'v1',
    }),
  };
  const musicService = {
    findAll: jest.fn().mockResolvedValue(overrides.musics),
  };
  const users = {
    findByFriendCode: jest.fn().mockResolvedValue({
      friendCode: FRIEND_CODE,
      profile: {
        avatarUrl: null,
        title: null,
        titleColor: null,
        username: 'Tester',
        rating: 16000,
        ratingBgUrl: null,
        courseRankUrl: null,
        classRankUrl: null,
        awakeningCount: null,
      },
    }),
  };
  const natsClient = {
    isConnected: jest.fn().mockReturnValue(true),
    request:
      overrides.natsRequest ??
      jest
        .fn()
        .mockRejectedValue(
          new SdgbNatsTimeoutError(SCORE_EXPORT_RENDER_SUBJECT, 15_000),
        ),
  };
  const redis = {
    key: jest.fn((k: string) => `maimai:${k}`),
    getJson: overrides.redisGetJson ?? jest.fn().mockResolvedValue(null),
    setJson: overrides.redisSetJson ?? jest.fn().mockResolvedValue(undefined),
  };
  const ossMedia = {
    isExportCdnEnabled: jest.fn().mockReturnValue(true),
    isExportDirectUploadEnabled: jest
      .fn()
      .mockReturnValue(overrides.ossDirectEnabled ?? true),
    computeExportCacheKey: jest
      .fn()
      .mockReturnValue('0123456789abcdef0123456789abcdef'),
    uploadExportObject:
      overrides.ossUpload ?? jest.fn().mockResolvedValue(undefined),
    signExportCdnUrl: jest.fn(
      (objectKey: string) =>
        `https://export-cdn.example.com/${objectKey}?auth_key=sig`,
    ),
  };

  return {
    service: new ScoreExportService(
      syncs as never,
      musicService as never,
      {} as never,
      {} as never,
      users as never,
      undefined,
      natsClient as never,
      redis as never,
      ossMedia as never,
    ),
    natsClient,
    redis,
    ossMedia,
  };
}

describe('ScoreExportService NATS payload slimming & OSS fallback resilience', () => {
  const sc = StringCodec();

  it('slims a 500-chart Level 13 bucket dramatically (>5x) while keeping render fields', () => {
    const items: ChartEntry[] = Array.from({ length: 500 }, (_, i) => {
      const music = makeFatMusic(i);
      const chart = music.charts![3];
      return {
        music,
        chart,
        chartIndex: 3,
        score: i % 10 === 0 ? undefined : makeScore(music, 3),
      };
    });
    const fullBucket: LevelBucket = {
      levelKey: '13',
      levelNumeric: 13,
      details: [
        {
          detailKey: '13.0',
          detailNumeric: 13.0,
          items,
        },
      ],
    };

    const slimBucket = slimLevelBucketForNats(fullBucket);
    const fullBytes = Buffer.byteLength(JSON.stringify(fullBucket), 'utf8');
    const slimBytes = Buffer.byteLength(JSON.stringify(slimBucket), 'utf8');

    expect(fullBytes).toBeGreaterThan(500_000);
    expect(slimBytes).toBeLessThan(120_000);
    expect(fullBytes / slimBytes).toBeGreaterThan(5);

    // Log exact measured sizes for PR verification
    console.log(
      `[resilience-spec] 500-chart Lv.13 bucket JSON: full=${fullBytes} B, slim=${slimBytes} B (${(fullBytes / slimBytes).toFixed(1)}x smaller)`,
    );

    const played = slimBucket.details[0].items[1];
    expect(played.music).toEqual({
      id: items[1].music.id,
      type: items[1].music.type,
      title: items[1].music.title,
    });
    expect(played.chart).toEqual({
      level: '13',
      detailLevel: items[1].chart.detailLevel,
    });
    expect(played.score).toEqual({
      score: '100.5123%',
      rating: 295,
      fc: 'fc',
      fs: 'fs',
    });

    const unplayed = slimBucket.details[0].items[0];
    expect(unplayed.score).toBeUndefined();
    expect('charts' in unplayed.music).toBe(false);
    expect('notes' in unplayed.chart).toBe(false);
  });

  it('slims version buckets identically', () => {
    const music = makeFatMusic(1);
    const versionBucket: VersionBucket = {
      versionKey: 'prism',
      levels: [
        {
          levelKey: '13',
          levelNumeric: 13,
          items: [
            {
              music,
              chart: music.charts![3],
              chartIndex: 3,
              score: makeScore(music, 3),
            },
          ],
        },
      ],
    };

    const slim = slimVersionBucketForNats(versionBucket);
    const serialized = JSON.stringify(slim);
    expect(serialized).not.toContain('"charts"');
    expect(serialized).not.toContain('"notes"');
    expect(serialized).not.toContain('"charter"');
    expect(slim.levels[0].items[0].music.title).toBe(music.title);
    expect(slim.levels[0].items[0].score).toEqual({
      score: '100.5123%',
      rating: 295,
      fc: 'fc',
      fs: 'fs',
    });
  });

  it('sends slimmed buckets over NATS for level and version exports', async () => {
    const music = makeFatMusic(7);
    const score = makeScore(music, 3);
    const natsRequest = jest.fn().mockImplementation((_subj, data) => {
      const parsed = JSON.parse(sc.decode(data)) as ScoreExportRenderRequest;
      return Promise.resolve({
        data: sc.encode(
          JSON.stringify({
            ok: true,
            objectKey: parsed.objectKey,
            sizeBytes: 1234,
            renderMs: 10,
            uploadMs: 20,
            workerId: 'test-worker',
          }),
        ),
      });
    });

    const { service } = makeService({
      musics: [music],
      scores: [score],
      natsRequest,
    });

    const lvlRes = await service.deliverLevelScoresImage(FRIEND_CODE, '13');
    expect(lvlRes.mode).toBe('url');
    const lvlRaw = sc.decode(natsRequest.mock.calls[0][1] as Uint8Array);
    expect(lvlRaw).not.toContain('"charts"');
    expect(lvlRaw).not.toContain('"notes"');
    expect(lvlRaw).not.toContain('"charter"');

    const verRes = await service.deliverVersionScoresImage(
      FRIEND_CODE,
      'prism',
      undefined,
      'jiang',
    );
    expect(verRes.mode).toBe('url');
    const verRaw = sc.decode(natsRequest.mock.calls[1][1] as Uint8Array);
    expect(verRaw).not.toContain('"charts"');
    expect(verRaw).not.toContain('"notes"');
    expect(verRaw).not.toContain('"charter"');
  });

  it('uploads local fallback renders for level & best50 to OSS, caches objectKey in Redis, and returns CDN URL', async () => {
    const music = makeFatMusic(2);
    const score = makeScore(music, 3);
    const { service, ossMedia, redis } = makeService({
      musics: [music],
      scores: [score],
    });

    const levelDelivery = await service.deliverLevelScoresImage(
      FRIEND_CODE,
      '13',
      'jpeg',
      'level-13.jpg',
    );
    expect(levelDelivery.mode).toBe('url');
    if (levelDelivery.mode === 'url') {
      expect(levelDelivery.url).toMatch(
        /^https:\/\/export-cdn\.example\.com\/exports\/\d{8}\/0123456789abcdef0123456789abcdef\.jpg\?auth_key=sig$/,
      );
      expect(levelDelivery.filename).toBe('level-13.jpg');
    }
    expect(ossMedia.uploadExportObject).toHaveBeenCalledTimes(1);
    expect(ossMedia.uploadExportObject).toHaveBeenCalledWith(
      expect.objectContaining({
        body: Buffer.from('level-bytes'),
        contentType: 'image/jpeg',
        filename: 'level-13.jpg',
      }),
    );
    expect(redis.setJson).toHaveBeenCalledTimes(1);

    const b50Delivery = await service.deliverBest50Image(
      FRIEND_CODE,
      'jpeg',
      'best50.jpg',
    );
    expect(b50Delivery.mode).toBe('url');
    expect(ossMedia.uploadExportObject).toHaveBeenCalledTimes(2);
    expect(ossMedia.uploadExportObject).toHaveBeenLastCalledWith(
      expect.objectContaining({
        body: Buffer.from('b50-bytes'),
        contentType: 'image/jpeg',
        filename: 'best50.jpg',
      }),
    );
  });

  it('falls back to raw buffer if direct OSS upload fails during local fallback', async () => {
    const music = makeFatMusic(3);
    const score = makeScore(music, 3);
    const { service, redis } = makeService({
      musics: [music],
      scores: [score],
      ossUpload: jest.fn().mockRejectedValue(new Error('OSS unreachable')),
    });

    const delivery = await service.deliverLevelScoresImage(
      FRIEND_CODE,
      '13',
      'jpeg',
      'level-13.jpg',
    );
    expect(delivery).toEqual({
      mode: 'buffer',
      buffer: Buffer.from('level-bytes'),
      filename: 'level-13.jpg',
      contentType: 'image/jpeg',
    });
    expect(redis.setJson).not.toHaveBeenCalled();
  });
});
