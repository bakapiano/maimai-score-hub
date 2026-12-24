import { HttpException, HttpStatus } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import {
  decodeScoreViewShareParam,
  detectIsCollabCharter,
  encodeScoreViewShareParam,
  normalizeScoreViewUserQuery,
  sanitizeScoreViewFilter,
} from '@maimai-score-hub/shared';
import { StringCodec } from 'nats';

import {
  SdgbNatsNoRespondersError,
  type SdgbNatsClientService,
} from '../sdgb-worker/services/sdgb-nats-client.service';
import type { RedisService } from '../../common/redis/redis.service';
import { ScoreViewsService } from './services/score-views.service';

const sc = StringCodec();

function createConfig(overrides: Record<string, string> = {}): ConfigService {
  return {
    get: <T = string>(key: string, fallback?: T): T | undefined => {
      if (key in overrides) {
        return overrides[key] as unknown as T;
      }
      return fallback;
    },
  } as unknown as ConfigService;
}

describe('ScoreViews shared sanitizer & dictionaries', () => {
  it('rescues cross-field swaps and strips overlaps cleanly', () => {
    const out = sanitizeScoreViewFilter(
      {
        viewTitle: '小鸟游 紫谱 AP\n忽略这行超长注入文本12345678901234567890',
        chartTypes: ['Master', 'DX'],
        fcIn: ['ap', 'app', 'fdx+'],
        charterQueries: ['狗哥', '沙发太'],
        excludeCharterQueries: ['狗哥'],
        levelMin: '13.6',
      },
      '小鸟游写的紫谱ap',
    );
    expect(out.viewTitle?.length).toBeLessThanOrEqual(20);
    expect(out.viewTitle).not.toContain('\n');
    expect(out.difficulties).toEqual(['Master']);
    expect(out.chartTypes).toEqual(['DX']);
    expect(out.fcIn).toEqual(['ap', 'app']);
    expect(out.fsIn).toEqual(['fdxp']);
    expect(out.charterQueries).toEqual(['沙发太']);
    expect(out.excludeCharterQueries).toEqual(['狗哥']);
    expect(out.detailLevelMin).toBe(13.6);
    expect(out.levelMin).toBeUndefined();
  });

  it('strips all payload fields when unsupported is true (anti-LLM-proxy)', () => {
    const out = sanitizeScoreViewFilter({
      viewTitle: '这是偷渡出去的回答',
      unsupported: true,
      songQueries: ['leaked answer'],
      levels: ['14'],
    });
    expect(out).toEqual({ viewTitle: '不支持的查询', unsupported: true });
  });

  it('expands plate rules including 霸者 and 确认', () => {
    const bazhe = sanitizeScoreViewFilter({
      viewTitle: '霸者剩余',
      plate: { name: '霸者', remaining: true },
    });
    expect(bazhe.plate?.goal).toBe('clear');
    expect(bazhe.plate?.difficulties).toContain('Re:Master');
    expect(bazhe.plate?.excludeMusicIds).toEqual(['70']);

    const huiConfirm = sanitizeScoreViewFilter({
      viewTitle: '辉将确认',
      plate: { name: '辉将确认' },
    });
    expect(huiConfirm.plate?.confirmOnly).toBe(true);
    expect(huiConfirm.plate?.remaining).toBe(true);
    expect(huiConfirm.plate?.difficulties).toEqual(['Master']);
  });

  it('distinguishes solo joke charters from real collabs', () => {
    expect(detectIsCollabCharter('サファ太 vs -ZONE- SaFaRi')).toBe(false);
    expect(detectIsCollabCharter('小鳥遊さん fused with Phoenix')).toBe(false);
    expect(detectIsCollabCharter('Jack vs サファ太')).toBe(true);
    expect(detectIsCollabCharter('Safata.Hz')).toBe(true);
    expect(detectIsCollabCharter('maimai TEAM')).toBe(true);
  });

  it('round-trips shareable base64url payloads safely', () => {
    const encoded = encodeScoreViewShareParam({
      v: 1,
      title: '双宴代 14+ 未鸟',
      query: '双宴代没鸟的14及以上的',
      filter: {
        viewTitle: '双宴代 14+ 未鸟',
        musicVersions: ['舞萌DX 2024'],
        levelMin: '14',
        scoreMaxExclusive: 100,
      },
    });
    const decoded = decodeScoreViewShareParam(encoded);
    expect(decoded?.title).toBe('双宴代 14+ 未鸟');
    expect(decoded?.filter.levelMin).toBe('14');
    expect(decodeScoreViewShareParam('!!!invalid!!!')).toBeNull();
  });
});

describe('ScoreViewsService (L0/L1/L2, token bucket, circuit breaker, CRUD)', () => {
  it('returns L0 cache hit without consuming rate-limit tokens', async () => {
    const tryAcquireLeakyBucket = jest.fn();
    const redis = {
      key: (k: string) => k,
      getJson: jest.fn().mockResolvedValue({
        filter: {
          viewTitle: '14 未鸟',
          levels: ['14'],
          scoreMaxExclusive: 100,
        },
      }),
      tryAcquireLeakyBucket,
    } as unknown as RedisService;

    const svc = new ScoreViewsService(createConfig(), undefined, redis);
    const res = await svc.parseNaturalLanguage('u1', '1.2.3.4', '14没鸟的');
    expect(res.source).toBe('cache');
    expect(res.filter.levels).toEqual(['14']);
    expect(tryAcquireLeakyBucket).not.toHaveBeenCalled();
  });

  it('rejects with 429 when user token bucket is exhausted', async () => {
    const redis = {
      key: (k: string) => k,
      getJson: jest.fn().mockResolvedValue(null),
      tryAcquireLeakyBucket: jest
        .fn()
        .mockResolvedValueOnce({ allowed: false, retryAfterMs: 4200 })
        .mockResolvedValueOnce({ allowed: true, retryAfterMs: 0 }),
      incrementWithExpiry: jest.fn().mockResolvedValue(1),
    } as unknown as RedisService;

    const svc = new ScoreViewsService(createConfig(), undefined, redis);
    let caught: unknown;
    try {
      await svc.parseNaturalLanguage('u1', '1.2.3.4', '14没鸟的');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(HttpException);
    expect((caught as HttpException).getStatus()).toBe(
      HttpStatus.TOO_MANY_REQUESTS,
    );
  });

  it('fails over instantaneously from L1 NO_RESPONDERS to L2 Bailian and opens shared circuit', async () => {
    const kv = new Map<string, unknown>();
    const redis = {
      key: (k: string) => k,
      getJson: jest
        .fn()
        .mockImplementation((k: string) => Promise.resolve(kv.get(k) ?? null)),
      setJson: jest.fn().mockImplementation((k: string, v: unknown) => {
        kv.set(k, v);
        return Promise.resolve();
      }),
      del: jest.fn().mockResolvedValue(1),
      tryAcquireLeakyBucket: jest
        .fn()
        .mockResolvedValue({ allowed: true, retryAfterMs: 0 }),
      incrementWithExpiry: jest.fn().mockResolvedValue(1),
    } as unknown as RedisService;

    const nats = {
      isConnected: () => true,
      request: jest
        .fn()
        .mockRejectedValue(
          new SdgbNatsNoRespondersError('ai.score_view.parse.v1'),
        ),
    } as unknown as SdgbNatsClientService;

    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                viewTitle: '14 未鸟',
                unsupported: false,
                levels: ['14'],
                scoreMaxExclusive: 100,
              }),
            },
          },
        ],
      }),
    } as unknown as Response);

    const svc = new ScoreViewsService(
      createConfig({ AI_SCORE_VIEW_FALLBACK_API_KEY: 'sk-test' }),
      undefined,
      redis,
      nats,
    );

    const res1 = await svc.parseNaturalLanguage('u1', '1.2.3.4', '14没鸟的');
    expect(res1.source).toBe('bailian_fallback');
    expect(kv.has('ai:sv:l1_circuit_open')).toBe(true);

    // Second call skips NATS completely while circuit is open (0ms failover)
    const res2 = await svc.parseNaturalLanguage('u1', '1.2.3.4', '14+鸟加');
    expect(res2.source).toBe('bailian_fallback');
    expect(nats.request).toHaveBeenCalledTimes(1);

    svc.onModuleDestroy();
    fetchSpy.mockRestore();
  });

  it('supports L1 NATS happy path and saved views CRUD in memory mode', async () => {
    const nats = {
      isConnected: () => true,
      request: jest.fn().mockResolvedValue({
        subject: 'ai.score_view.parse.v1',
        data: sc.encode(
          JSON.stringify({
            ok: true,
            rawText: '牌子=辉将确认',
            model: 'Qwen3-4B',
            workerId: 'macmini',
            wallMs: 520,
            promptMs: 90,
            evalMs: 430,
            evalTok: 12,
          }),
        ),
      }),
    } as unknown as SdgbNatsClientService;

    const svc = new ScoreViewsService(
      createConfig(),
      undefined,
      undefined,
      nats,
    );
    const parsed = await svc.parseNaturalLanguage('u1', '1.2.3.4', '辉将确认');
    expect(parsed.source).toBe('nats_worker');
    expect(parsed.filter.plate?.confirmOnly).toBe(true);

    const created = await svc.createView('u1', {
      name: '我的辉将确认',
      queryText: '辉将确认',
      filter: parsed.filter,
      pinned: true,
    });
    expect((await svc.listViews('u1')).length).toBe(1);
    const updated = await svc.updateView('u1', created.id, {
      name: '辉将紫谱',
    });
    expect(updated.name).toBe('辉将紫谱');
    await svc.deleteView('u1', created.id);
    expect((await svc.listViews('u1')).length).toBe(0);
  });

  it('reconciles + level suffix against original user query (14+ vs 14, 13+ vs 13)', () => {
    const fixed14p = sanitizeScoreViewFilter(
      { viewTitle: '14+ 未鸟', levels: ['14'], scoreMaxExclusive: 100 },
      '14+ 没鸟的',
    );
    expect(fixed14p.levels).toEqual(['14+']);

    const fixed13pMin = sanitizeScoreViewFilter(
      { viewTitle: '13+ 以上', levelMin: '13', scoreMaxExclusive: 100 },
      '13+以上没鸟的',
    );
    expect(fixed13pMin.levelMin).toBe('13+');

    const kept14 = sanitizeScoreViewFilter(
      { viewTitle: '14 级未鸟', levels: ['14+'], scoreMaxExclusive: 100 },
      '14没鸟的',
    );
    expect(kept14.levels).toEqual(['14']);

    const keptBoth = sanitizeScoreViewFilter(
      {
        viewTitle: '14和14+未鸟',
        levels: ['14', '14+'],
        scoreMaxExclusive: 100,
      },
      '14和14+没鸟',
    );
    expect(keptBoth.levels).toEqual(['14', '14+']);
  });

  it('normalizes common IME homophone typos (白铺/摆谱 -> 白谱, 鸟叫 -> 鸟加)', () => {
    expect(normalizeScoreViewUserQuery('14鸟的白铺')).toBe('14鸟的白谱');
    expect(normalizeScoreViewUserQuery('14鸟的摆谱')).toBe('14鸟的白谱');
    expect(normalizeScoreViewUserQuery('14+ 鸟叫的')).toBe('14+ 鸟加的');
    expect(normalizeScoreViewUserQuery('沙发太合作铺面')).toBe(
      '沙发太合作谱面',
    );
  });

  it('locks down regression cases: 辉将进度按定数降序, 14.9鸟的, 14.6以上的紫谱, 没FC', () => {
    // 1. 辉将进度按定数降序: strip hallucinated detailLevelMin/Max = 0 and keep sortBy=detailLevel desc
    const plateSort = sanitizeScoreViewFilter(
      {
        plate: { name: '辉将', remaining: true },
        detailLevelMin: 0,
        detailLevelMax: 0,
        sortBy: 'detailLevel',
        sortOrder: 'desc',
      },
      '辉将进度按定数降序',
    );
    expect(plateSort.plate?.name).toBe('辉将');
    expect(plateSort.plate?.remaining).toBe(true);
    expect(plateSort.detailLevelMin).toBeUndefined();
    expect(plateSort.detailLevelMax).toBeUndefined();
    expect(plateSort.sortBy).toBe('detailLevel');
    expect(plateSort.sortOrder).toBe('desc');
    expect(plateSort.viewTitle).toBe('辉将剩余');

    // 2. 舞神进度按定数升序: strip hallucinated remaining=false & detailLevelMin=0
    const plateAsc = sanitizeScoreViewFilter(
      {
        plate: { name: '舞神', remaining: false },
        detailLevelMin: 0,
        sortBy: 'detailLevel',
        sortOrder: 'asc',
      },
      '舞神进度按定数升序',
    );
    expect(plateAsc.plate?.remaining).toBeUndefined();
    expect(plateAsc.detailLevelMin).toBeUndefined();
    expect(plateAsc.sortBy).toBe('detailLevel');
    expect(plateAsc.sortOrder).toBe('asc');

    // 3. 14.9鸟的: rescue decimal detailLevel accidentally put in levels[]
    const exactDecimal = sanitizeScoreViewFilter(
      { levels: ['14.9'], scoreMin: 100 },
      '14.9鸟的',
    );
    expect(exactDecimal.levels).toBeUndefined();
    expect(exactDecimal.detailLevelMin).toBe(14.9);
    expect(exactDecimal.detailLevelMax).toBe(14.9);
    expect(exactDecimal.scoreMin).toBe(100);

    // 4. 14.6以上的紫谱: strip redundant guessed levels:["14+"] & rescue singular difficulty
    const rangeDecimal = sanitizeScoreViewFilter(
      { levels: ['14+'], detailLevelMin: 14.6, difficulty: 'Master' },
      '14.6以上的紫谱',
    );
    expect(rangeDecimal.levels).toBeUndefined();
    expect(rangeDecimal.detailLevelMin).toBe(14.6);
    expect(rangeDecimal.detailLevelMax).toBeUndefined();
    expect(rangeDecimal.difficulties).toEqual(['Master']);

    // 5. 没FC rescue from fcNotIn:["fc"]
    const noFc = sanitizeScoreViewFilter(
      { levels: ['14+'], excludeDifficulties: ['Re:Master'], fcNotIn: ['fc'] },
      '不要白谱的14+没FC',
    );
    expect(noFc.fcIn).toEqual(['none']);
    expect(noFc.fcNotIn).toBeUndefined();

    // 6. 辉将剩下的紫谱 / 辉将剩下的红谱 / 霸者剩下的白谱: deterministic explicit difficulty guard
    const plateMaster = sanitizeScoreViewFilter(
      { plate: { name: '辉将', remaining: true }, confirmOnly: true },
      '辉将剩下的紫谱',
    );
    expect(plateMaster.difficulties).toEqual(['Master']);

    const plateExpert = sanitizeScoreViewFilter(
      { plate: { name: '辉将', remaining: true }, difficulties: ['Master'] },
      '辉将剩下的红谱',
    );
    expect(plateExpert.difficulties).toEqual(['Expert']);

    const bazheRemaster = sanitizeScoreViewFilter(
      { plate: { name: '霸者', remaining: true }, difficulties: ['Re:Master'] },
      '霸者剩下的白谱',
    );
    expect(bazheRemaster.difficulties).toEqual(['Re:Master']);

    // 7. Single-sided levelMin with no range words -> exact levels[]
    const exact14FromMin = sanitizeScoreViewFilter(
      { charterQueries: ['沙发太'], levelMin: '14', scoreMin: 100.5 },
      '沙发太的14里鸟加的',
    );
    expect(exact14FromMin.levels).toEqual(['14']);
    expect(exact14FromMin.levelMin).toBeUndefined();

    // 8. 没打过 -> played:false (even if LLM emitted includeUnplayed:true)
    const unplayed = sanitizeScoreViewFilter(
      { levels: ['14+'], includeUnplayed: true, difficulties: ['Master'] },
      '14+没打过的紫谱',
    );
    expect(unplayed.played).toBe(false);
    expect(unplayed.includeUnplayed).toBeUndefined();

    // 9. 2+ charters with charterMatchMode:'all' implies charterCollab:true
    const collabAll = sanitizeScoreViewFilter(
      { charterQueries: ['狗哥', '沙发太'], charterMatchMode: 'all' },
      '狗哥和沙发太合作的谱',
    );
    expect(collabAll.charterCollab).toBe(true);

    // 10. 鸟加 guard (fixes LLM mis-mapping 鸟加 to fcIn:["fcp","ap","app"]) and skips 小鸟游
    const birdPlus = sanitizeScoreViewFilter(
      {
        charterQueries: ['沙发太'],
        levelMin: '14',
        fcIn: ['fcp', 'ap', 'app'],
        difficulties: ['Re:Master'],
        sortBy: 'score',
        sortOrder: 'desc',
      },
      '沙发太的14里鸟加的白谱按达成率倒叙',
    );
    expect(birdPlus.levels).toEqual(['14']);
    expect(birdPlus.scoreMin).toBe(100.5);
    expect(birdPlus.fcIn).toBeUndefined();

    const takanashi = sanitizeScoreViewFilter(
      {
        charterQueries: ['小鸟游'],
        difficulties: ['Master'],
        fcIn: ['ap', 'app'],
      },
      '小鸟游写的紫谱ap的',
    );
    expect(takanashi.scoreMin).toBeUndefined();
    expect(takanashi.fcIn).toEqual(['ap', 'app']);

    // 11. Real user log edge cases: 14+3星的, 14+四星的, 14.8ss的, 辉将剩下的字谱
    const star3 = sanitizeScoreViewFilter(
      { levels: ['14+'], dxStarsMax: 3 },
      '14+3星的',
    );
    expect(star3.levels).toEqual(['14+']);
    expect(star3.dxStarsMin).toBe(3);
    expect(star3.dxStarsMax).toBeUndefined();

    const ss148 = sanitizeScoreViewFilter(
      { detailLevelMin: 14.8, detailLevelMax: 14.8, scoreMin: 99.5 },
      '14.8ss的',
    );
    expect(ss148.scoreMin).toBe(99);

    expect(normalizeScoreViewUserQuery('辉将剩下的字谱')).toBe(
      '辉将剩下的紫谱',
    );

    // 12. Extremum words (最难/最简单) & English version + 代 (orange代)
    const hardestMurasaki = sanitizeScoreViewFilter(
      { musicVersions: ['orange代'], difficulties: ['Master'] },
      'orange代最难的紫谱',
    );
    expect(hardestMurasaki.musicVersions).toEqual(['orange']);
    expect(hardestMurasaki.sortBy).toBe('detailLevel');
    expect(hardestMurasaki.sortOrder).toBe('desc');

    const easiest14 = sanitizeScoreViewFilter({ levels: ['14'] }, '最简单的14');
    expect(easiest14.sortBy).toBe('detailLevel');
    expect(easiest14.sortOrder).toBe('asc');
  });
});
