import {
  buildScoreViewLlmUserMessage,
  compileScoreViewDsl,
  extractScoreViewEntityHints,
} from '@maimai-score-hub/shared';

import { SCORE_VIEW_GOLDEN_CASES } from './score-view-golden-cases';
import { ensureScoreViewPinyinRegistered } from './score-views.pinyin';

ensureScoreViewPinyinRegistered();

describe('ScoreView Golden Benchmark Suite (offline integrity & Stage-1/Stage-3 checks)', () => {
  it('contains >= 120 unique golden cases with zero duplicates', () => {
    expect(SCORE_VIEW_GOLDEN_CASES.length).toBeGreaterThanOrEqual(120);
    const seen = new Set<string>();
    const dupes: string[] = [];
    for (const tc of SCORE_VIEW_GOLDEN_CASES) {
      if (seen.has(tc.query)) {
        dupes.push(tc.query);
      }
      seen.add(tc.query);
    }
    expect(dupes).toEqual([]);
  });

  it('runs Stage-1 Entity Linker cleanly on every golden case without throwing', () => {
    for (const tc of SCORE_VIEW_GOLDEN_CASES) {
      const msg = buildScoreViewLlmUserMessage(tc.query);
      expect(msg.normalizedQuery.length).toBeGreaterThan(0);
      expect(msg.userMessage.length).toBeGreaterThan(0);
    }
  });

  it('handles mixed integer-decimal detailLevel range (14-14.9 ap 的) in both Stage-1 and Stage-3', () => {
    const hints = extractScoreViewEntityHints('14-14.9 ap 的');
    expect(hints.map((h) => `${h.kind}:${h.value}`)).toEqual([
      'detailLevel:14~14.9',
      'fc:>=AP',
    ]);

    const compiledFromDetail = compileScoreViewDsl(
      '定数=14~14.9 & FC>=AP',
      '14-14.9 ap 的',
    );
    expect(compiledFromDetail.detailLevelMin).toBe(14);
    expect(compiledFromDetail.detailLevelMax).toBe(14.9);
    expect(compiledFromDetail.fcIn).toEqual(['ap', 'app']);

    const compiledFromLevel = compileScoreViewDsl(
      '等级=14~14.9 & FC>=AP',
      '14-14.9 ap 的',
    );
    expect(compiledFromLevel.detailLevelMin).toBe(14);
    expect(compiledFromLevel.detailLevelMax).toBe(14.9);
    expect(compiledFromLevel.levels).toBeUndefined();
    expect(compiledFromLevel.fcIn).toEqual(['ap', 'app']);
  });
});
