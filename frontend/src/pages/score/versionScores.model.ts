import type { MusicChartPayload, MusicRow } from "../../types/music.ts";
import type { SyncScore } from "../../types/syncScore.ts";
import type { PlatePlan } from "../../constants/platePlan.ts";
import { getAvailablePlansForVersion } from "../../constants/plateAssets.ts";
import {
  getVersionSortIndex,
  MAI_LEGACY_VERSIONS,
} from "../../constants/versions.ts";
import { isPlateEntryCompleted } from "../../components/PlateGridView.model.ts";
import type { VersionSelectorOption } from "./VersionPlateSelector.tsx";

export type PlateCardProgress = {
  plan: PlatePlan;
  completed: number;
  total: number;
};

export type DifficultyGroupKey = "rem" | "mas" | "other";

export type DifficultyProgressRow = {
  key: DifficultyGroupKey;
  label: string;
  color: string;
  completed: number;
  total: number;
};

export type ChartEntry = {
  music: MusicRow;
  chart: MusicChartPayload;
  chartIndex: number;
  score?: SyncScore;
};

export type LevelGroup = {
  levelKey: string;
  levelNumeric: number | null;
  items: ChartEntry[];
};

export type VersionBucket = {
  versionKey: string;
  levels: LevelGroup[];
};

export const DIFF_GROUP_META: ReadonlyArray<{
  key: DifficultyGroupKey;
  label: string;
  color: string;
  matches: (chartIndex: number) => boolean;
}> = [
  {
    key: "rem",
    label: "Re:M",
    color: "#c084fc",
    matches: (idx) => idx === 4,
  },
  {
    key: "mas",
    label: "MAS",
    color: "#a855f7",
    matches: (idx) => idx === 3,
  },
  {
    key: "other",
    label: "其他",
    color: "#64748b",
    matches: (idx) => idx >= 0 && idx <= 2,
  },
];

export function matchesDifficultyGroup(
  chartIndex: number,
  groupKey: DifficultyGroupKey,
): boolean {
  const meta = DIFF_GROUP_META.find((m) => m.key === groupKey);
  return meta ? meta.matches(chartIndex) : true;
}

const MERGE_GROUPS: { key: string; versions: string[] }[] = [
  { key: "maimai", versions: ["maimai", "maimai+"] },
];

export function parseLevelValue(value: string) {
  const match = /^([0-9]+(?:\.[0-9]+)?)(\+)?$/.exec(value.trim());
  if (!match) {
    return null;
  }
  const base = parseFloat(match[1]);
  if (!Number.isFinite(base)) {
    return null;
  }
  return base + (match[2] ? 0.1 : 0);
}

function normalizeLevelKey(chart: MusicChartPayload) {
  if (chart.level) {
    return chart.level;
  }
  if (typeof chart.detailLevel === "number") {
    return chart.detailLevel.toFixed(1);
  }
  return "?";
}

function detailSortValue(chart: MusicChartPayload) {
  if (typeof chart.detailLevel === "number") {
    return chart.detailLevel;
  }
  if (chart.level) {
    const parsed = parseLevelValue(chart.level);
    if (parsed !== null) {
      return parsed;
    }
  }
  return -Infinity;
}

export function buildVersionBuckets(
  musics: MusicRow[],
  scores: SyncScore[],
): VersionBucket[] {
  const scoreMap = new Map<string, SyncScore>();
  for (const s of scores) {
    scoreMap.set(`${s.musicId}-${s.chartIndex}`, s);
  }

  const versionMap = new Map<string, Map<string, ChartEntry[]>>();

  for (const music of musics) {
    const charts = music.charts ?? [];
    const versionKey = music.version || "未知版本";
    const levelMap =
      versionMap.get(versionKey) ?? new Map<string, ChartEntry[]>();
    if (!versionMap.has(versionKey)) {
      versionMap.set(versionKey, levelMap);
    }

    charts.forEach((chart, idx) => {
      const levelKey = normalizeLevelKey(chart);
      const list = levelMap.get(levelKey) ?? [];
      if (!levelMap.has(levelKey)) {
        levelMap.set(levelKey, list);
      }
      list.push({
        music,
        chart,
        chartIndex: idx,
        score: scoreMap.get(`${music.id}-${idx}`),
      });
    });
  }

  const buckets: VersionBucket[] = Array.from(versionMap.entries()).map(
    ([versionKey, levelMap]) => ({
      versionKey,
      levels: Array.from(levelMap.entries())
        .map(([levelKey, items]) => ({
          levelKey,
          levelNumeric: parseLevelValue(levelKey),
          items: items.sort(
            (a, b) => detailSortValue(b.chart) - detailSortValue(a.chart),
          ),
        }))
        .sort(
          (a, b) =>
            (b.levelNumeric ?? -Infinity) - (a.levelNumeric ?? -Infinity),
        ),
    }),
  );

  buckets.sort((a, b) => {
    const aUnknown = a.versionKey === "未知版本";
    const bUnknown = b.versionKey === "未知版本";
    if (aUnknown && !bUnknown) {
      return 1;
    }
    if (!aUnknown && bUnknown) {
      return -1;
    }
    return (
      getVersionSortIndex(a.versionKey) - getVersionSortIndex(b.versionKey)
    );
  });

  return buckets;
}

export function mergeVersionBuckets(buckets: VersionBucket[]): VersionBucket[] {
  const result = [...buckets];
  for (const group of MERGE_GROUPS) {
    const indices = group.versions
      .map((v) => result.findIndex((b) => b.versionKey === v))
      .filter((i) => i !== -1);
    if (indices.length <= 1) {
      continue;
    }

    const mergedLevelMap = new Map<string, ChartEntry[]>();
    for (const idx of indices) {
      for (const level of result[idx].levels) {
        const list = mergedLevelMap.get(level.levelKey) ?? [];
        if (!mergedLevelMap.has(level.levelKey)) {
          mergedLevelMap.set(level.levelKey, list);
        }
        list.push(...level.items);
      }
    }
    const merged: VersionBucket = {
      versionKey: group.key,
      levels: Array.from(mergedLevelMap.entries())
        .map(([levelKey, items]) => ({
          levelKey,
          levelNumeric: parseLevelValue(levelKey),
          items: items.sort(
            (a, b) => detailSortValue(b.chart) - detailSortValue(a.chart),
          ),
        }))
        .sort(
          (a, b) =>
            (b.levelNumeric ?? -Infinity) - (a.levelNumeric ?? -Infinity),
        ),
    };
    result[indices[0]] = merged;
    for (let i = indices.length - 1; i >= 1; i--) {
      result.splice(indices[i], 1);
    }
  }
  return result;
}

export function buildMaiBucket(
  mergedBuckets: VersionBucket[],
): VersionBucket | null {
  const legacyBuckets = mergedBuckets.filter((b) =>
    MAI_LEGACY_VERSIONS.includes(b.versionKey),
  );
  if (legacyBuckets.length === 0) {
    return null;
  }
  const mergedLevelMap = new Map<string, ChartEntry[]>();
  for (const bucket of legacyBuckets) {
    for (const level of bucket.levels) {
      const list = mergedLevelMap.get(level.levelKey) ?? [];
      if (!mergedLevelMap.has(level.levelKey)) {
        mergedLevelMap.set(level.levelKey, list);
      }
      list.push(...level.items);
    }
  }
  return {
    versionKey: "__mai__",
    levels: Array.from(mergedLevelMap.entries())
      .map(([levelKey, items]) => ({
        levelKey,
        levelNumeric: parseLevelValue(levelKey),
        items: items.sort(
          (a, b) => detailSortValue(b.chart) - detailSortValue(a.chart),
        ),
      }))
      .sort(
        (a, b) =>
          (b.levelNumeric ?? -Infinity) - (a.levelNumeric ?? -Infinity),
      ),
  };
}

export function buildAllVersionBuckets(
  mergedBuckets: VersionBucket[],
  maiBucket: VersionBucket | null,
): VersionBucket[] {
  const list = [...mergedBuckets];
  if (maiBucket) {
    const dxIndex = list.findIndex((b) => b.versionKey === "舞萌DX");
    if (dxIndex !== -1) {
      list.splice(dxIndex + 1, 0, maiBucket);
    } else {
      list.push(maiBucket);
    }
  }
  return list;
}

export function getAllPlateEligibleEntries(
  bucket: VersionBucket | undefined,
): ChartEntry[] {
  if (!bucket) {
    return [];
  }
  const includeRemaster = bucket.versionKey === "__mai__";
  const entries: ChartEntry[] = [];
  for (const level of bucket.levels) {
    for (const entry of level.items) {
      if (includeRemaster || entry.chartIndex !== 4) {
        entries.push(entry);
      }
    }
  }
  return entries;
}

export function getVisibleVersionLevels(
  current: VersionBucket | undefined,
  showAllLevels: boolean,
  selectedDifficulty: DifficultyGroupKey | null,
): LevelGroup[] {
  if (!current) {
    return [];
  }
  const showAll = showAllLevels || selectedDifficulty !== null;
  return (
    showAll
      ? current.levels
      : current.levels.filter((lvl) => (lvl.levelNumeric ?? 0) >= 13)
  )
    .map((lvl) => ({
      ...lvl,
      items: lvl.items.filter((entry) => {
        if (current.versionKey !== "__mai__" && entry.chartIndex === 4) {
          return false;
        }
        if (
          selectedDifficulty !== null &&
          !matchesDifficultyGroup(entry.chartIndex, selectedDifficulty)
        ) {
          return false;
        }
        return true;
      }),
    }))
    .filter((lvl) => lvl.items.length > 0);
}

export function buildSelectorOptions(
  allBuckets: VersionBucket[],
): VersionSelectorOption[] {
  return allBuckets.map((bucket) => {
    const eligible = getAllPlateEligibleEntries(bucket);
    const plans = getAvailablePlansForVersion(bucket.versionKey);
    return {
      versionKey: bucket.versionKey,
      summaries: plans.map((plan) => ({
        plan,
        completed: eligible.filter((entry) =>
          isPlateEntryCompleted(entry, plan),
        ).length,
        total: eligible.length,
      })),
    };
  });
}

export function buildProgressByPlan(
  availablePlans: PlatePlan[],
  entries: ChartEntry[],
): Record<PlatePlan, PlateCardProgress> {
  const record = {} as Record<PlatePlan, PlateCardProgress>;
  for (const plan of availablePlans) {
    record[plan] = {
      plan,
      completed: entries.filter((entry) => isPlateEntryCompleted(entry, plan))
        .length,
      total: entries.length,
    };
  }
  return record;
}

export function buildDifficultyBreakdown(
  versionKey: string | undefined,
  entries: ChartEntry[],
  plan: PlatePlan,
): DifficultyProgressRow[] {
  const groups =
    versionKey === "__mai__"
      ? DIFF_GROUP_META
      : DIFF_GROUP_META.filter((m) => m.key !== "rem");
  return groups.map((meta) => {
    const diffEntries = entries.filter((entry) =>
      meta.matches(entry.chartIndex),
    );
    return {
      key: meta.key,
      label: meta.label,
      color: meta.color,
      completed: diffEntries.filter((entry) =>
        isPlateEntryCompleted(entry, plan),
      ).length,
      total: diffEntries.length,
    };
  });
}
