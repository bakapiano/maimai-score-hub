import type { ChartPayload, MusicRow } from '../../../common/pg/schema';
import { normalizeAchievement } from '../../../common/rating';
import type { ScoreChangeDraft } from '../../sync/services/sync.service';

export type RivalScoreChangeLike = Pick<
  ScoreChangeDraft,
  'musicId' | 'chartIndex' | 'type' | 'before' | 'after'
>;

export type MusicNotesLike = Pick<MusicRow, 'id' | 'charts'> & {
  type?: string;
};

export type RivalChangeClassification = {
  fastDiffs: number[];
  fastApDiffs: number[];
  settledOnlyDiffs: number[];
  allChangedDiffs: number[];
};

function isAp(fc: string | null | undefined): boolean {
  return fc === 'ap' || fc === 'app' || fc === 'ap+';
}

function isApp(fc: string | null | undefined): boolean {
  return fc === 'app' || fc === 'ap+';
}

function unwrapNotesArray(notes: unknown): unknown[] | null {
  if (Array.isArray(notes)) {
    return notes as unknown[];
  }
  if (
    notes !== null &&
    typeof notes === 'object' &&
    'notes' in notes &&
    Array.isArray((notes as { notes?: unknown }).notes)
  ) {
    return (notes as { notes: unknown[] }).notes;
  }
  return null;
}

/**
 * Compute chart base weight W in equivalent Tap units:
 * - 4-element `[T, H, S, B]`: `T + 2H + 3S + 5B`
 * - 5-element `[T, H, S, U, B]`: `T + 2H + 3S + U + 5B`
 * Also accepts `{ notes: [...] }` wrapper objects. Returns `null` if invalid/empty.
 */
export function computeChartWeight(notes: unknown): number | null {
  const arr = unwrapNotesArray(notes);
  if (!arr || (arr.length !== 4 && arr.length !== 5)) {
    return null;
  }
  const nums: number[] = [];
  for (const item of arr) {
    if (typeof item !== 'number' || !Number.isFinite(item) || item < 0) {
      return null;
    }
    nums.push(item);
  }
  const weight =
    nums.length === 4
      ? nums[0] + 2 * nums[1] + 3 * nums[2] + 5 * nums[3]
      : nums[0] + 2 * nums[1] + 3 * nums[2] + nums[3] + 5 * nums[4];
  return weight > 0 ? weight : null;
}

export function dxnetDiffForChange(
  change: Pick<RivalScoreChangeLike, 'type' | 'chartIndex'>,
): number {
  return change.type === 'utage' ? 10 : change.chartIndex;
}

function resolveChartForChange(
  change: Pick<RivalScoreChangeLike, 'musicId' | 'type' | 'chartIndex'>,
  musicById: ReadonlyMap<string, MusicNotesLike>,
): ChartPayload | undefined {
  const music = musicById.get(String(change.musicId));
  if (!music || !Array.isArray(music.charts)) {
    return undefined;
  }
  const idx =
    change.type === 'utage' || change.chartIndex === 10 ? 0 : change.chartIndex;
  return music.charts[idx];
}

function sortNumericSet(set: ReadonlySet<number>): number[] {
  return [...set].sort((a, b) => a - b);
}

type ChangeLane = 'skip' | 'fast_ap' | 'fast' | 'settled';

function classifyChangeLane(
  change: RivalScoreChangeLike,
  musicById: ReadonlyMap<string, MusicNotesLike>,
): ChangeLane {
  const afterAch = normalizeAchievement(change.after?.score);
  if (afterAch === null) {
    return 'skip';
  }
  const beforeFc = change.before?.fc ?? null;
  if (afterAch >= 101.0 || isApp(beforeFc)) {
    return 'skip';
  }
  if (afterAch >= 100.5 && !isAp(beforeFc)) {
    return 'fast_ap';
  }

  const chart = resolveChartForChange(change, musicById);
  const weight = computeChartWeight(chart?.notes);
  const lossBasisPoints = Math.round((101.0 - afterAch) * 10_000);
  const lossInTaps =
    weight !== null ? (lossBasisPoints * weight) / 1_000_000 : null;

  const isHighProbFc =
    (!beforeFc && (lossInTaps === null || lossInTaps < 8)) ||
    (beforeFc === 'fc' && (lossInTaps === null || lossInTaps < 5));
  return isHighProbFc ? 'fast' : 'settled';
}

/**
 * Scheme C per-diff probability classifier for rival score changes:
 * - Direct 101.0000% (already inferred `app`) or existing `app`/`ap+` is skipped.
 * - Potential AP (`100.5 <= ach < 101.0` and `before.fc` not AP/AP+) goes to both
 *   `fastApDiffs` and `fastDiffs`.
 * - High-probability FC/FC+ (`!before.fc` with `lossInTaps < 8`, or `before.fc === 'fc'`
 *   with `lossInTaps < 5`, or missing chart weight) goes to `fastDiffs`.
 * - Everything else goes to `settledCandidateDiffs`, and `settledOnlyDiffs` excludes
 *   any diff already covered by `fastDiffs`.
 */
export function classifyRivalScoreChanges(
  changes: readonly RivalScoreChangeLike[],
  musicById: ReadonlyMap<string, MusicNotesLike>,
): RivalChangeClassification {
  const fastDiffs = new Set<number>();
  const fastApDiffs = new Set<number>();
  const settledCandidateDiffs = new Set<number>();
  const allChangedDiffs = new Set<number>();

  for (const change of changes) {
    const diff = dxnetDiffForChange(change);
    if (!Number.isInteger(diff)) {
      continue;
    }
    allChangedDiffs.add(diff);

    const lane = classifyChangeLane(change, musicById);
    if (lane === 'fast_ap') {
      fastApDiffs.add(diff);
      fastDiffs.add(diff);
    } else if (lane === 'fast') {
      fastDiffs.add(diff);
    } else if (lane === 'settled') {
      settledCandidateDiffs.add(diff);
    }
  }

  for (const diff of fastDiffs) {
    settledCandidateDiffs.delete(diff);
  }

  return {
    fastDiffs: sortNumericSet(fastDiffs),
    fastApDiffs: sortNumericSet(fastApDiffs),
    settledOnlyDiffs: sortNumericSet(settledCandidateDiffs),
    allChangedDiffs: sortNumericSet(allChangedDiffs),
  };
}
