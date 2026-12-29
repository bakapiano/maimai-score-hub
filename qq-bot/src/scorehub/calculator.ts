import type { CatalogChart, CatalogMusic, UserScoreEntry } from './types.js';

export type NoteCounts = {
  tap: number;
  hold: number;
  slide: number;
  touch: number;
  breakCount: number;
};

export type ScoreLineBreakdown = {
  notes: NoteCounts;
  targetRate: number;
  allowedLossPercent: number;
  baseWeightSum: number;
  tapGreatLoss: number;
  tapGoodLoss: number;
  tapMissLoss: number;
  holdGreatLoss: number;
  slideGreatLoss: number;
  break50Loss: number;
  break100Loss: number;
  breakGreatHighLoss: number;
  maxTapGreatEquivalent: number;
};

export function extractNoteCounts(chart: CatalogChart | undefined): NoteCounts | null {
  const raw = chart?.notes;
  if (!raw) {return null;}

  let arr: number[] | null = null;
  if (Array.isArray(raw)) {
    arr = raw.map((v) => Number(v) || 0);
  } else if (typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    if (Array.isArray(rec.notes)) {
      arr = rec.notes.map((v) => Number(v) || 0);
    } else {
      return {
        tap: Number(rec.tap) || 0,
        hold: Number(rec.hold) || 0,
        slide: Number(rec.slide) || 0,
        touch: Number(rec.touch) || 0,
        breakCount: Number(rec.break) || 0,
      };
    }
  }

  if (!arr || arr.length < 4) {return null;}
  if (arr.length === 4) {
    // SD chart: [tap, hold, slide, break]
    return {
      tap: arr[0],
      hold: arr[1],
      slide: arr[2],
      touch: 0,
      breakCount: arr[3],
    };
  }
  // DX chart: [tap, hold, slide, touch, break]
  return {
    tap: arr[0],
    hold: arr[1],
    slide: arr[2],
    touch: arr[3],
    breakCount: arr[4],
  };
}

/**
 * Exact maimai DX score-line breakdown:
 * Base score (100%) = (tap + touch)*1 + hold*2 + slide*3 + break*5
 * Bonus score (1%)  = break*1 (distributed evenly across all break notes;
 *   100% critical perfect = 100%, 50落 = 75%, 100落 = 50% of bonus)
 */
export function computeScoreLine(
  chart: CatalogChart | undefined,
  targetRate = 100.5,
): ScoreLineBreakdown | null {
  const notes = extractNoteCounts(chart);
  if (!notes) {return null;}

  const baseWeightSum =
    notes.tap + notes.touch + notes.hold * 2 + notes.slide * 3 + notes.breakCount * 5;
  if (baseWeightSum <= 0) {return null;}

  const tapUnit = 100 / baseWeightSum; // 1 Tap = 1 unit of base weight
  const breakBonusUnit = notes.breakCount > 0 ? 1 / notes.breakCount : 0;

  const tapGreatLoss = tapUnit * 0.2;
  const tapGoodLoss = tapUnit * 0.5;
  const tapMissLoss = tapUnit * 1.0;
  const holdGreatLoss = tapGreatLoss * 2;
  const slideGreatLoss = tapGreatLoss * 3;
  // Break 2550 (50落): full base weight, loses 25% of break bonus
  const break50Loss = breakBonusUnit * 0.25;
  // Break 2500 (100落): full base weight, loses 50% of break bonus
  const break100Loss = breakBonusUnit * 0.5;
  // Break 2000 (Great high): loses 20% of 5x base weight + 60% of bonus
  const breakGreatHighLoss = tapUnit * 5 * 0.2 + breakBonusUnit * 0.6;

  const allowedLossPercent = Math.max(0, 101 - targetRate);
  const maxTapGreatEquivalent =
    tapGreatLoss > 0 ? allowedLossPercent / tapGreatLoss : 0;

  return {
    notes,
    targetRate,
    allowedLossPercent,
    baseWeightSum,
    tapGreatLoss,
    tapGoodLoss,
    tapMissLoss,
    holdGreatLoss,
    slideGreatLoss,
    break50Loss,
    break100Loss,
    breakGreatHighLoss,
    maxTapGreatEquivalent,
  };
}

// ── Rating & Push Recommender (matches backend/src/common/rating.ts) ──

const RANK_FACTORS: ReadonlyArray<{
  minAchv: number;
  factor: number;
  title: string;
}> = [
  { minAchv: 100.5, factor: 0.224, title: 'SSS+' },
  { minAchv: 100.0, factor: 0.216, title: 'SSS' },
  { minAchv: 99.5, factor: 0.211, title: 'SS+' },
  { minAchv: 99.0, factor: 0.208, title: 'SS' },
  { minAchv: 98.0, factor: 0.203, title: 'S+' },
  { minAchv: 97.0, factor: 0.2, title: 'S' },
  { minAchv: 94.0, factor: 0.168, title: 'AAA' },
  { minAchv: 90.0, factor: 0.152, title: 'AA' },
  { minAchv: 80.0, factor: 0.136, title: 'A' },
  { minAchv: 75.0, factor: 0.12, title: 'BBB' },
  { minAchv: 70.0, factor: 0.112, title: 'BB' },
  { minAchv: 60.0, factor: 0.096, title: 'B' },
  { minAchv: 50.0, factor: 0.08, title: 'C' },
  { minAchv: 0.0, factor: 0.016, title: 'D' },
];

export function parseAchievement(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined) {return null;}
  if (typeof raw === 'number') {return Number.isFinite(raw) ? raw : null;}
  const cleaned = raw.trim().replace(/%$/, '');
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

export function getRankTitle(achievement: number): string {
  for (const r of RANK_FACTORS) {
    if (achievement >= r.minAchv) {return r.title;}
  }
  return 'D';
}

export function computeChartRating(detailLevel: number, achievement: number): number {
  const capped = Math.min(achievement, 100.5);
  const rank = RANK_FACTORS.find((r) => capped >= r.minAchv);
  if (!rank || !Number.isFinite(detailLevel) || detailLevel <= 0) {return 0;}
  return Math.floor(detailLevel * capped * rank.factor);
}

export type PushCandidate = {
  musicId: string;
  title: string;
  chartIndex: number;
  detailLevel: number;
  currentAchv: number;
  targetAchv: number;
  currentRating: number;
  targetRating: number;
  ratingGain: number;
  isNew: boolean;
};

export type PushRecommendations = {
  b35Floor: number;
  b15Floor: number;
  b35Total: number;
  b15Total: number;
  b35Candidates: PushCandidate[];
  b15Candidates: PushCandidate[];
};

function resolveScoreEntry(
  s: UserScoreEntry,
  musicMap: Map<string, CatalogMusic>,
): { music: CatalogMusic; ds: number; achv: number; rating: number } | null {
  const music = musicMap.get(String(s.musicId));
  if (!music || music.type === 'utage') {
    return null;
  }
  const ds = Number(music.charts?.[s.chartIndex]?.detailLevel);
  const achv = parseAchievement(s.score);
  if (!Number.isFinite(ds) || achv === null) {
    return null;
  }
  const rating =
    typeof s.rating === 'number' && s.rating > 0
      ? s.rating
      : computeChartRating(ds, achv);
  return { music, ds, achv, rating };
}

function buildPushCandidate(
  s: UserScoreEntry,
  musicMap: Map<string, CatalogMusic>,
  b35Floor: number,
  b15Floor: number,
): PushCandidate | null {
  const entry = resolveScoreEntry(s, musicMap);
  if (!entry || entry.achv >= 100.5 || entry.achv < 97.0) {
    return null;
  }
  const targetAchv =
    entry.achv >= 100.0 ? 100.5 : entry.achv >= 99.0 ? 100.0 : 99.5;
  const targetRating = computeChartRating(entry.ds, targetAchv);
  const floor = entry.music.isNew ? b15Floor : b35Floor;
  const ratingGain = targetRating - Math.max(entry.rating, floor);
  if (ratingGain <= 0) {
    return null;
  }
  return {
    musicId: String(entry.music.id),
    title: entry.music.title,
    chartIndex: s.chartIndex,
    detailLevel: entry.ds,
    currentAchv: entry.achv,
    targetAchv,
    currentRating: entry.rating,
    targetRating,
    ratingGain,
    isNew: Boolean(entry.music.isNew),
  };
}

function sortPushCandidates(list: PushCandidate[]): void {
  list.sort((a, b) => {
    const scoreA = a.ratingGain / (0.25 + (a.targetAchv - a.currentAchv));
    const scoreB = b.ratingGain / (0.25 + (b.targetAchv - b.currentAchv));
    return scoreB - scoreA || b.ratingGain - a.ratingGain;
  });
}

export function computePushRecommendations(
  scores: UserScoreEntry[],
  musicMap: Map<string, CatalogMusic>,
  limit = 5,
): PushRecommendations {
  const b35Ratings: number[] = [];
  const b15Ratings: number[] = [];

  for (const s of scores) {
    const entry = resolveScoreEntry(s, musicMap);
    if (!entry) {
      continue;
    }
    if (entry.music.isNew) {
      b15Ratings.push(entry.rating);
    } else {
      b35Ratings.push(entry.rating);
    }
  }

  b35Ratings.sort((a, b) => b - a);
  b15Ratings.sort((a, b) => b - a);
  const b35Top = b35Ratings.slice(0, 35);
  const b15Top = b15Ratings.slice(0, 15);
  const b35Floor = b35Top.length >= 35 ? b35Top[34] : 0;
  const b15Floor = b15Top.length >= 15 ? b15Top[14] : 0;

  const b35Candidates: PushCandidate[] = [];
  const b15Candidates: PushCandidate[] = [];
  for (const s of scores) {
    const candidate = buildPushCandidate(s, musicMap, b35Floor, b15Floor);
    if (!candidate) {
      continue;
    }
    if (candidate.isNew) {
      b15Candidates.push(candidate);
    } else {
      b35Candidates.push(candidate);
    }
  }

  sortPushCandidates(b35Candidates);
  sortPushCandidates(b15Candidates);
  return {
    b35Floor,
    b15Floor,
    b35Total: b35Top.reduce((sum, r) => sum + r, 0),
    b15Total: b15Top.reduce((sum, r) => sum + r, 0),
    b35Candidates: b35Candidates.slice(0, limit),
    b15Candidates: b15Candidates.slice(0, limit),
  };
}
