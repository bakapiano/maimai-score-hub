import { cdnUrl } from "../api/cdnUrl.ts";
import type { PlatePlan } from "../constants/platePlan.ts";
import type { SyncScore } from "../types/syncScore.ts";
import {
  statusMeetsFcBucket,
  statusMeetsFsBucket,
} from "./ScoreSummaryBadges.model.ts";

export type PlateProgressEntry = {
  score?: Pick<SyncScore, "score" | "fc" | "fs">;
};

export type PlateCompletionDisplayMode = "classic" | "check";

export type PlateTileBadge = {
  iconUrl: string;
  alt: string;
  isRank: boolean;
  exceeded: boolean;
};

const RANK_FILE_BY_KEY: Record<string, string> = {
  "SSS+": "UI_TTR_Rank_SSSp.png",
  SSS: "UI_TTR_Rank_SSS.png",
  "SS+": "UI_TTR_Rank_SSp.png",
  SS: "UI_TTR_Rank_SS.png",
  "S+": "UI_TTR_Rank_Sp.png",
  S: "UI_TTR_Rank_S.png",
  AAA: "UI_TTR_Rank_AAA.png",
  AA: "UI_TTR_Rank_AA.png",
  A: "UI_TTR_Rank_A.png",
};

const STATUS_FILE_BY_KEY: Record<string, { file: string; label: string }> = {
  fc: { file: "UI_MSS_MBase_Icon_FC.png", label: "FC" },
  "fc+": { file: "UI_MSS_MBase_Icon_FCp.png", label: "FC+" },
  fcp: { file: "UI_MSS_MBase_Icon_FCp.png", label: "FC+" },
  ap: { file: "UI_MSS_MBase_Icon_AP.png", label: "AP" },
  "ap+": { file: "UI_MSS_MBase_Icon_APp.png", label: "AP+" },
  app: { file: "UI_MSS_MBase_Icon_APp.png", label: "AP+" },
  fs: { file: "UI_MSS_MBase_Icon_FS.png", label: "FS" },
  "fs+": { file: "UI_MSS_MBase_Icon_FSp.png", label: "FS+" },
  fsp: { file: "UI_MSS_MBase_Icon_FSp.png", label: "FS+" },
  fdx: { file: "UI_MSS_MBase_Icon_FSD.png", label: "FDX" },
  "fdx+": { file: "UI_MSS_MBase_Icon_FSDp.png", label: "FDX+" },
  fdxp: { file: "UI_MSS_MBase_Icon_FSDp.png", label: "FDX+" },
  fsd: { file: "UI_MSS_MBase_Icon_FSD.png", label: "FDX" },
  "fsd+": { file: "UI_MSS_MBase_Icon_FSDp.png", label: "FDX+" },
  fsdp: { file: "UI_MSS_MBase_Icon_FSDp.png", label: "FDX+" },
};

function parseScorePercent(scoreText?: string | null): number | null {
  if (!scoreText) {
    return null;
  }
  const value = parseFloat(scoreText.replace("%", ""));
  return Number.isNaN(value) ? null : value;
}

const RANK_THRESHOLDS: ReadonlyArray<readonly [number, string]> = [
  [100.5, "SSS+"],
  [100, "SSS"],
  [99.5, "SS+"],
  [99, "SS"],
  [98, "S+"],
  [97, "S"],
  [94, "AAA"],
  [90, "AA"],
  [80, "A"],
];

function rankKeyFromScore(scoreVal: number): string | null {
  for (const [threshold, key] of RANK_THRESHOLDS) {
    if (scoreVal >= threshold) {
      return key;
    }
  }
  return null;
}

export function isPlateEntryCompleted(
  entry: PlateProgressEntry,
  plan: PlatePlan,
): boolean {
  if (!entry.score) {
    return false;
  }
  switch (plan) {
    case "bazhe": {
      const value = parseScorePercent(entry.score.score);
      return value !== null && value >= 80;
    }
    case "jiang": {
      const value = parseScorePercent(entry.score.score);
      return value !== null && value >= 100;
    }
    case "ji":
      return statusMeetsFcBucket(entry.score.fc, "fc");
    case "shen":
      return statusMeetsFcBucket(entry.score.fc, "ap");
    case "wuwu":
      return statusMeetsFsBucket(entry.score.fs, "fdx");
  }
}

export function getCompletedPlateTileBadge(
  entry: PlateProgressEntry,
  plan: PlatePlan,
): PlateTileBadge | null {
  if (!entry.score || !isPlateEntryCompleted(entry, plan)) {
    return null;
  }

  if (plan === "jiang" || plan === "bazhe") {
    const scoreVal = parseScorePercent(entry.score.score);
    if (scoreVal === null) {
      return null;
    }
    const rankKey = rankKeyFromScore(scoreVal);
    if (!rankKey || !RANK_FILE_BY_KEY[rankKey]) {
      return null;
    }
    return {
      iconUrl: cdnUrl(`/mai/pic/${RANK_FILE_BY_KEY[rankKey]}`),
      alt: rankKey,
      isRank: true,
      exceeded: plan === "jiang" ? scoreVal >= 100.5 : scoreVal >= 100,
    };
  }

  if (plan === "ji" || plan === "shen") {
    const rawFc = (entry.score.fc ?? "").toLowerCase();
    const meta = STATUS_FILE_BY_KEY[rawFc];
    if (!meta) {
      return null;
    }
    const exceeded =
      plan === "ji"
        ? meta.label !== "FC"
        : meta.label === "AP+";
    return {
      iconUrl: cdnUrl(`/mai/pic/${meta.file}`),
      alt: meta.label,
      isRank: false,
      exceeded,
    };
  }

  const rawFs = (entry.score.fs ?? "").toLowerCase();
  const meta = STATUS_FILE_BY_KEY[rawFs];
  if (!meta) {
    return null;
  }
  return {
    iconUrl: cdnUrl(`/mai/pic/${meta.file}`),
    alt: meta.label,
    isRank: false,
    exceeded: meta.label === "FDX+",
  };
}

export function getUncompletedScoreLabel(
  entry: PlateProgressEntry,
  plan: PlatePlan,
): string | null {
  if (plan !== "jiang" && plan !== "bazhe") {
    return null;
  }
  const value = parseScorePercent(entry.score?.score);
  if (value === null) {
    return null;
  }
  return `${value.toFixed(2)}%`;
}

export function getUncompletedStatusBadge(
  entry: PlateProgressEntry,
  plan: PlatePlan,
): PlateTileBadge | null {
  if (!entry.score || isPlateEntryCompleted(entry, plan)) {
    return null;
  }
  if (plan === "ji" || plan === "shen") {
    const rawFc = (entry.score.fc ?? "").toLowerCase();
    const meta = STATUS_FILE_BY_KEY[rawFc];
    if (!meta) {
      return null;
    }
    return {
      iconUrl: cdnUrl(`/mai/pic/${meta.file}`),
      alt: meta.label,
      isRank: false,
      exceeded: false,
    };
  }
  if (plan === "wuwu") {
    const rawFs = (entry.score.fs ?? "").toLowerCase();
    const meta = STATUS_FILE_BY_KEY[rawFs];
    if (!meta) {
      return null;
    }
    return {
      iconUrl: cdnUrl(`/mai/pic/${meta.file}`),
      alt: meta.label,
      isRank: false,
      exceeded: false,
    };
  }
  return null;
}
