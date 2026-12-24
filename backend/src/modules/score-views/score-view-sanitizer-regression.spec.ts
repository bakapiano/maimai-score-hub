import {
  normalizeScoreViewMusicVersions,
  normalizeScoreViewUserQuery,
  sanitizeScoreViewFilter,
} from '@maimai-score-hub/shared';

describe('ScoreView sanitizer & normalization full regression matrix', () => {
  describe('IME homophone normalization', () => {
    it.each([
      ['14鸟的白铺', '14鸟的白谱'],
      ['14鸟的摆谱', '14鸟的白谱'],
      ['辉将剩下的字谱', '辉将剩下的紫谱'],
      ['14+ 鸟叫的', '14+ 鸟加的'],
      ['14+ 鸟家的', '14+ 鸟加的'],
      ['紫代最难的铺面', '紫代最难的谱面'],
      ['沙发太合作铺师', '沙发太合作谱师'],
      ['东方小鸟游写的dx普', '东方小鸟游写的dx谱'],
      ['14白普', '14白谱'],
    ])('normalizes %s -> %s', (input, expected) => {
      expect(normalizeScoreViewUserQuery(input)).toBe(expected);
    });
  });

  describe('Level "+" & decimal detailLevel guards', () => {
    it('reconciles 14+ vs 14 and 13+ vs 13 without breaking 14+3星的', () => {
      expect(
        sanitizeScoreViewFilter(
          { levels: ['14'], scoreMaxExclusive: 100 },
          '14+ 没鸟的',
        ).levels,
      ).toEqual(['14+']);
      expect(
        sanitizeScoreViewFilter(
          { levels: ['14+'], scoreMaxExclusive: 100 },
          '14没鸟的',
        ).levels,
      ).toEqual(['14']);
      expect(
        sanitizeScoreViewFilter(
          { levelMin: '13', scoreMaxExclusive: 100 },
          '13+以上没鸟的',
        ).levelMin,
      ).toBe('13+');

      const star3 = sanitizeScoreViewFilter(
        { levels: ['14+'], dxStarsMax: 3 },
        '14+3星的',
      );
      expect(star3.levels).toEqual(['14+']);
      expect(star3.dxStarsMin).toBe(3);
      expect(star3.dxStarsMax).toBeUndefined();
    });

    it('converts single-sided levelMin without range words back to exact levels', () => {
      const f = sanitizeScoreViewFilter(
        { charterQueries: ['沙发太'], levelMin: '14', scoreMin: 100.5 },
        '沙发太的14里鸟加的',
      );
      expect(f.levels).toEqual(['14']);
      expect(f.levelMin).toBeUndefined();

      const keptRange = sanitizeScoreViewFilter(
        { musicVersions: ['双宴代'], levelMin: '14', scoreMaxExclusive: 100 },
        '双宴代没鸟的14及以上',
      );
      expect(keptRange.levelMin).toBe('14');
      expect(keptRange.levels).toBeUndefined();
    });

    it('rescues decimal detailLevel from levels[], fills exact max, and strips redundant levels on ranges', () => {
      const exact149 = sanitizeScoreViewFilter(
        { levels: ['14.9'], scoreMin: 100 },
        '14.9鸟的',
      );
      expect(exact149.levels).toBeUndefined();
      expect(exact149.detailLevelMin).toBe(14.9);
      expect(exact149.detailLevelMax).toBe(14.9);

      const exact138 = sanitizeScoreViewFilter(
        { detailLevelMin: 13.8, scoreMaxExclusive: 100 },
        '13.8没鸟的',
      );
      expect(exact138.detailLevelMin).toBe(13.8);
      expect(exact138.detailLevelMax).toBe(13.8);

      const range146 = sanitizeScoreViewFilter(
        { levels: ['14+'], detailLevelMin: 14.6, difficulty: 'Master' },
        '14.6以上的紫谱',
      );
      expect(range146.levels).toBeUndefined();
      expect(range146.detailLevelMin).toBe(14.6);
      expect(range146.detailLevelMax).toBeUndefined();
      expect(range146.difficulties).toEqual(['Master']);
    });
  });

  describe('Score, rank, FC/FS, DX stars & unplayed guards', () => {
    it('fixes SS=99.0 vs SS+=99.5 and 13+ ss+没鸟的 lower bound', () => {
      const ss148 = sanitizeScoreViewFilter(
        { detailLevelMin: 14.8, detailLevelMax: 14.8, scoreMin: 99.5 },
        '14.8ss的',
      );
      expect(ss148.scoreMin).toBe(99);

      const sspNotBird = sanitizeScoreViewFilter(
        { levels: ['13+'], scoreMaxExclusive: 100 },
        '13+ ss+没鸟的',
      );
      expect(sspNotBird.scoreMin).toBe(99.5);
      expect(sspNotBird.scoreMaxExclusive).toBe(100);
    });

    it('fixes 差一点鸟加 to [100, 100.5) sorted desc and 鸟加 mis-mapped to fcIn', () => {
      const almostBirdPlus = sanitizeScoreViewFilter(
        { levels: ['14+'], scoreMin: 99.5, scoreMaxExclusive: 100.5 },
        '14+差一点鸟加',
      );
      expect(almostBirdPlus.scoreMin).toBe(100);
      expect(almostBirdPlus.scoreMaxExclusive).toBe(100.5);
      expect(almostBirdPlus.sortBy).toBe('score');
      expect(almostBirdPlus.sortOrder).toBe('desc');

      const birdPlus = sanitizeScoreViewFilter(
        {
          charterQueries: ['沙发太'],
          levelMin: '14',
          fcIn: ['fcp', 'ap', 'app'],
          difficulties: ['Re:Master'],
        },
        '沙发太的14里鸟加的白谱按达成率倒叙',
      );
      expect(birdPlus.scoreMin).toBe(100.5);
      expect(birdPlus.fcIn).toBeUndefined();

      // Charter name "小鸟游" must NEVER trigger bird scoreMin
      const takanashi = sanitizeScoreViewFilter(
        {
          charterQueries: ['小鸟游'],
          difficulties: ['Master'],
          fcIn: ['ap', 'app'],
        },
        '小鸟游写的紫谱ap的',
      );
      expect(takanashi.scoreMin).toBeUndefined();
    });

    it('fixes 没FC, 没打过, and affirmative N星', () => {
      const noFc = sanitizeScoreViewFilter(
        {
          levels: ['14+'],
          excludeDifficulties: ['Re:Master'],
          fcNotIn: ['fc'],
        },
        '不要白谱的14+没FC',
      );
      expect(noFc.fcIn).toEqual(['none']);
      expect(noFc.fcNotIn).toBeUndefined();

      const unplayed = sanitizeScoreViewFilter(
        { levels: ['14+'], includeUnplayed: true, difficulties: ['Master'] },
        '14+没打过的紫谱',
      );
      expect(unplayed.played).toBe(false);
      expect(unplayed.includeUnplayed).toBeUndefined();

      const fourStar = sanitizeScoreViewFilter(
        { levels: ['14+'], dxStarsMax: 4 },
        '14+四星的',
      );
      expect(fourStar.dxStarsMin).toBe(4);
      expect(fourStar.dxStarsMax).toBeUndefined();

      const underFourStar = sanitizeScoreViewFilter(
        { levels: ['14'], dxStarsMax: 3 },
        '14不到4星的',
      );
      expect(underFourStar.dxStarsMax).toBe(3);
      expect(underFourStar.dxStarsMin).toBeUndefined();
    });
  });

  describe('Plates, versions, difficulties, charters & extremum sorting', () => {
    it('strips hallucinated detailLevel=0 on plate sorting and preserves explicit plate difficulties', () => {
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
      expect(plateSort.detailLevelMin).toBeUndefined();
      expect(plateSort.detailLevelMax).toBeUndefined();
      expect(plateSort.sortBy).toBe('detailLevel');
      expect(plateSort.sortOrder).toBe('desc');

      const plateMaster = sanitizeScoreViewFilter(
        { plate: { name: '辉将', remaining: true }, confirmOnly: true },
        '辉将剩下的紫谱',
      );
      expect(plateMaster.difficulties).toEqual(['Master']);
      expect(plateMaster.plate?.confirmOnly).toBeUndefined();

      const plateExpert = sanitizeScoreViewFilter(
        { plate: { name: '辉将', remaining: true }, difficulties: ['Master'] },
        '辉将剩下的红谱',
      );
      expect(plateExpert.difficulties).toEqual(['Expert']);

      const plateDone = sanitizeScoreViewFilter(
        { plate: { name: '彩将', remaining: false }, levels: ['14+'] },
        '彩将已经打完的14+',
      );
      expect(plateDone.plate?.remaining).toBe(false);
    });

    it('handles extremum words (最难/最简单), English version + 代, and solo/collab charter guards', () => {
      expect(normalizeScoreViewMusicVersions(['orange代', 'finale代'])).toEqual(
        ['orange', 'finale'],
      );

      const hardest = sanitizeScoreViewFilter(
        { musicVersions: ['紫代'] },
        '紫代最难的谱面',
      );
      expect(hardest.musicVersions).toEqual(['murasaki']);
      expect(hardest.sortBy).toBe('detailLevel');
      expect(hardest.sortOrder).toBe('desc');

      const easiest = sanitizeScoreViewFilter({ levels: ['14'] }, '最简单的14');
      expect(easiest.sortBy).toBe('detailLevel');
      expect(easiest.sortOrder).toBe('asc');

      const solo = sanitizeScoreViewFilter(
        {
          plate: { name: '自己写的', remaining: true },
          levels: ['14+'],
          difficulties: ['Re:Master'],
        },
        '自己写的14+白谱',
      );
      expect(solo.plate).toBeUndefined();
      expect(solo.charterCollab).toBe(false);
      expect(solo.difficulties).toEqual(['Re:Master']);
    });
  });

  describe('Heavy multi-filter combos (4-7 simultaneous conditions)', () => {
    it('handles 13.8-14.5中沙发太的紫谱鸟加的且四星的ap的 (7 conditions)', () => {
      const f = sanitizeScoreViewFilter(
        {
          viewTitle: '13.8-14.5 沙发太 紫谱 鸟加 四星 AP',
          detailLevelMin: 13.8,
          detailLevelMax: 14.5,
          charterQueries: ['沙发太'],
          difficulties: ['Master'],
          scoreMin: 100.5,
          dxStarsMin: 4,
          fcIn: ['ap', 'app'],
        },
        '13.8-14.5中沙发太的紫谱鸟加的且四星的ap的',
      );
      expect(f.detailLevelMin).toBe(13.8);
      expect(f.detailLevelMax).toBe(14.5);
      expect(f.charterQueries).toEqual(['沙发太']);
      expect(f.difficulties).toEqual(['Master']);
      expect(f.scoreMin).toBe(100.5);
      expect(f.dxStarsMin).toBe(4);
      expect(f.fcIn).toEqual(['ap', 'app']);
    });

    it('recovers 已鸟, 新歌/旧歌, 已FC, fcNotIn all-4, DX in musicVersions, and non-level 超过/大于', () => {
      const combo1 = sanitizeScoreViewFilter(
        {
          levelMin: '14+',
          fcNotIn: ['ap', 'app'],
          difficulties: ['Master', 'Re:Master'],
          excludeCategories: ['东方Project', '流行&动漫'],
          chartTypes: ['STANDARD'],
        },
        '除了东方和流行分类的旧框14+已鸟但没AP的紫谱和白谱',
      );
      expect(combo1.levels).toEqual(['14+']);
      expect(combo1.scoreMin).toBe(100);
      expect(combo1.fcNotIn).toEqual(['ap', 'app']);

      const combo2 = sanitizeScoreViewFilter(
        {
          levelMin: '13+',
          bpmMin: 181,
          breakCountMin: 81,
          scoreMaxExclusive: 100,
          sortBy: 'score',
          sortOrder: 'desc',
        },
        '新歌里BPM大于180且绝赞超过80个的13+没鸟的按达成率降序',
      );
      expect(combo2.isNew).toBe(true);
      expect(combo2.levels).toEqual(['13+']);
      expect(combo2.levelMin).toBeUndefined();

      const combo3 = sanitizeScoreViewFilter(
        {
          charterQueries: ['沙发太'],
          charterCollab: false,
          levelMin: '14',
          levelMax: '14+',
          difficulties: ['Master'],
          dxStarsMax: 4,
          fcNotIn: ['fc', 'fcp', 'ap', 'app'],
        },
        '沙发太自己写的14到14+没拿5星且没FC的紫谱',
      );
      expect(combo3.fcIn).toEqual(['none']);
      expect(combo3.fcNotIn).toBeUndefined();

      const combo4 = sanitizeScoreViewFilter(
        {
          detailLevelMin: 13.8,
          detailLevelMax: 14.2,
          scoreMaxExclusive: 100,
          fcIn: ['fc'],
          difficulties: ['Master'],
          chartTypes: ['DX'],
        },
        '13.8-14.2里SS+到未鸟之间且已FC的DX紫谱',
      );
      expect(combo4.scoreMin).toBe(99.5);
      expect(combo4.fcNotIn).toEqual(['none']);
      expect(combo4.fcIn).toBeUndefined();

      const combo5 = sanitizeScoreViewFilter(
        {
          musicVersions: ['DX'],
          levelMin: '14+',
          fcIn: ['fcp', 'ap', 'app'],
          scoreMaxExclusive: 100.5,
        },
        '除了彩代和镜代的DX谱14+拿了FC+以上但没鸟加的',
      );
      expect(combo5.chartTypes).toEqual(['DX']);
      expect(combo5.levels).toEqual(['14+']);

      // Artist put in songQueries gets promoted to artistQuery & "的所有" sets includeUnplayed
      const artistInSongs = sanitizeScoreViewFilter(
        { songQueries: ['大国奏音'], difficulties: ['Master'] },
        '大国奏音的所有紫谱',
      );
      expect(artistInSongs.artistQuery).toBe('大国奏音');
      expect(artistInSongs.songQueries).toBeUndefined();
      expect(artistInSongs.includeUnplayed).toBe(true);
      expect(artistInSongs.difficulties).toEqual(['Master']);

      // Known charter put in artistQuery or songQueries gets rescued back to charterQueries
      const charterInArtist = sanitizeScoreViewFilter(
        { artistQuery: '川哥', difficulties: ['Master'] },
        '川哥的所有紫谱',
      );
      expect(charterInArtist.charterQueries).toEqual(['川哥']);
      expect(charterInArtist.artistQuery).toBeUndefined();
      expect(charterInArtist.includeUnplayed).toBe(true);
    });
  });
});
