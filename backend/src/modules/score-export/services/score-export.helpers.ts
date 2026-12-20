import type { ChartPayload } from '../../../common/pg/schema';
import type { ScoreChangeValue } from '../../sync/sync.types';
import type { ChartEntry, VersionBucket } from '../score-export.types';

const LEGACY_VERSION_KEYS = [
  'maimai',
  'maimai+',
  'green',
  'green+',
  'orange',
  'orange+',
  'pink',
  'pink+',
  'murasaki',
  'murasaki+',
  'milk',
  'milk+',
  'finale',
];

const VERSION_MERGE_MAP: Record<string, string[]> = {
  maimai: ['maimai', 'maimai+'],
};

export function toFiniteNumber(value: unknown): number | null {
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string'
        ? Number(value)
        : NaN;
  return Number.isFinite(n) ? n : null;
}

export function sumNumericValues(values: unknown[]): number | null {
  let total = 0;
  let found = false;
  for (const value of values) {
    const n = toFiniteNumber(value);
    if (n !== null) {
      total += n;
      found = true;
    }
  }
  return found ? total : null;
}

export function getNotesTotal(notes: unknown): number | null {
  if (Array.isArray(notes)) {
    return sumNumericValues(notes);
  }
  if (!notes || typeof notes !== 'object') {
    return null;
  }

  const record = notes as Record<string, unknown>;
  const total = toFiniteNumber(record.total);
  if (total !== null) {
    return total;
  }
  if (record.notes !== undefined) {
    const nested = getNotesTotal(record.notes);
    if (nested !== null) {
      return nested;
    }
  }

  return sumNumericValues([
    record.tap,
    record.hold,
    record.slide,
    record.touch,
    record.break,
  ]);
}

export function parseDxScore(value: string | null | undefined): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function getDxScoreMax(
  chart: ChartPayload | null | undefined,
): number | null {
  const total = getNotesTotal(chart?.notes);
  return total !== null ? total * 3 : null;
}

export function getDxStar(dxPercent: number): number {
  if (dxPercent <= 85) {
    return 0;
  }
  if (dxPercent <= 90) {
    return 1;
  }
  if (dxPercent <= 93) {
    return 2;
  }
  if (dxPercent <= 95) {
    return 3;
  }
  if (dxPercent <= 97) {
    return 4;
  }
  return 5;
}

export function dxStarForScore(
  score: number | null,
  maximum: number | null,
): number | null {
  return score !== null && maximum !== null && maximum > 0
    ? getDxStar((score / maximum) * 100)
    : null;
}

export function scoreValueDelta(
  before: ScoreChangeValue,
  after: ScoreChangeValue,
  field: 'score' | 'dxScore',
): number | null {
  const next = toFiniteNumber(after[field]?.replace('%', ''));
  const previous = toFiniteNumber(before[field]?.replace('%', ''));
  return next === null || previous === null ? null : next - previous;
}

export function ratingValueDelta(
  before: ScoreChangeValue,
  after: ScoreChangeValue,
): number | null {
  const next = after.rating;
  const previous = before.rating;
  return typeof next === 'number' && typeof previous === 'number'
    ? next - previous
    : null;
}

function detailLevelOf(entry: ChartEntry): number {
  return typeof entry.chart?.detailLevel === 'number'
    ? entry.chart.detailLevel
    : -Infinity;
}

function sortMergedLevels(
  mergedLevelMap: Map<
    string,
    { items: ChartEntry[]; levelNumeric: number | null }
  >,
): VersionBucket['levels'] {
  return Array.from(mergedLevelMap.entries())
    .map(([levelKey, { items, levelNumeric }]) => ({
      levelKey,
      levelNumeric,
      items: items.sort((a, b) => detailLevelOf(b) - detailLevelOf(a)),
    }))
    .sort(
      (a, b) => (b.levelNumeric ?? -Infinity) - (a.levelNumeric ?? -Infinity),
    );
}

function mergeVersionBuckets(
  versionKey: string,
  buckets: VersionBucket[],
): VersionBucket {
  const mergedLevelMap = new Map<
    string,
    { items: ChartEntry[]; levelNumeric: number | null }
  >();
  for (const bucket of buckets) {
    for (const level of bucket.levels) {
      const existing = mergedLevelMap.get(level.levelKey);
      if (existing) {
        existing.items.push(...level.items);
      } else {
        mergedLevelMap.set(level.levelKey, {
          items: [...level.items],
          levelNumeric: level.levelNumeric,
        });
      }
    }
  }
  return {
    versionKey,
    levels: sortMergedLevels(mergedLevelMap),
  };
}

export function resolveVersionBucket(
  buckets: VersionBucket[],
  versionKey: string | undefined,
): VersionBucket {
  if (versionKey === '__mai__') {
    return mergeVersionBuckets(
      '__mai__',
      buckets.filter((b) => LEGACY_VERSION_KEYS.includes(b.versionKey)),
    );
  }
  const mergeVersions = VERSION_MERGE_MAP[versionKey ?? ''];
  if (mergeVersions) {
    return mergeVersionBuckets(
      versionKey!,
      buckets.filter((b) => mergeVersions.includes(b.versionKey)),
    );
  }
  return buckets.find((b) => b.versionKey === versionKey) ?? buckets[0];
}

function matchesMinLevel(
  item: ChartEntry,
  levelNumeric: number | null,
  minLevel: number,
): boolean {
  const detailLevel = item.chart?.detailLevel;
  if (typeof detailLevel === 'number') {
    return detailLevel >= minLevel;
  }
  return levelNumeric !== null && levelNumeric >= minLevel;
}

export function filterByMinLevel(
  bucket: VersionBucket,
  minLevel: number | undefined,
): VersionBucket {
  if (minLevel === undefined || isNaN(minLevel)) {
    return bucket;
  }
  return {
    ...bucket,
    levels: bucket.levels
      .map((level) => ({
        ...level,
        items: level.items.filter((item) =>
          matchesMinLevel(item, level.levelNumeric, minLevel),
        ),
      }))
      .filter((level) => level.items.length > 0),
  };
}

export function filterRemasterForVersion(
  bucket: VersionBucket,
  versionKey: string | undefined,
): VersionBucket {
  if (versionKey === '__mai__') {
    return bucket;
  }
  return {
    ...bucket,
    levels: bucket.levels
      .map((level) => ({
        ...level,
        items: level.items.filter((item) => item.chartIndex !== 4),
      }))
      .filter((level) => level.items.length > 0),
  };
}
