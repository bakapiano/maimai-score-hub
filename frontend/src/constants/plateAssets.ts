import { cdnUrl } from "../api/cdnUrl.ts";
import type { PlatePlan } from "./platePlan.ts";

export type PlateDefinition = {
  id: number;
  name: string;
  requirement: string;
};

export type VersionPlateSeries = {
  key: string;
  label: string;
  plates: Partial<Record<PlatePlan, PlateDefinition>>;
};

export type VersionVisualMeta = {
  versionKey: string;
  era: "dx" | "legacy";
  title: string;
  eraTag: string;
  logoId: number | null;
  legacyLabel?: string;
  accent: string;
  badgeGradient: string;
  includeRemaster?: boolean;
  series: VersionPlateSeries[];
};

const STANDARD_REQS = (
  verLabel: string,
  includeRemaster = false,
): Record<PlatePlan, string> => {
  const diffRange = includeRemaster ? "BASIC～Re:MASTER" : "BASIC～MASTER";
  return {
    bazhe: `${verLabel} 全曲 ${diffRange} CLEAR`,
    jiang: `${verLabel} 全曲 ${diffRange} RANK SSS`,
    ji: `${verLabel} 全曲 ${diffRange} FULL COMBO`,
    shen: `${verLabel} 全曲 ${diffRange} ALL PERFECT`,
    wuwu: `${verLabel} 全曲 ${diffRange} FULL SYNC DX`,
  };
};

function makeStandardSeries(
  key: string,
  label: string,
  verLabel: string,
  ids: { ji: number; jiang: number; shen: number; wuwu: number },
): VersionPlateSeries {
  const reqs = STANDARD_REQS(verLabel);
  return {
    key,
    label,
    plates: {
      jiang: { id: ids.jiang, name: `${key}将`, requirement: reqs.jiang },
      ji: { id: ids.ji, name: `${key}極`, requirement: reqs.ji },
      shen: { id: ids.shen, name: `${key}神`, requirement: reqs.shen },
      wuwu: { id: ids.wuwu, name: `${key}舞舞`, requirement: reqs.wuwu },
    },
  };
}

export const VERSION_VISUAL_META: Record<string, VersionVisualMeta> = {
  "舞萌DX 2027": {
    versionKey: "舞萌DX 2027",
    era: "dx",
    title: "舞萌DX 2027",
    eraTag: "2027",
    logoId: 26000,
    accent: "#06b6d4",
    badgeGradient: "linear-gradient(135deg, #06b6d4, #3b82f6)",
    series: [],
  },
  "舞萌DX 2026": {
    versionKey: "舞萌DX 2026",
    era: "dx",
    title: "舞萌DX 2026",
    eraTag: "彩代",
    logoId: 25500,
    accent: "#ec4899",
    badgeGradient: "linear-gradient(135deg, #ec4899, #8b5cf6)",
    series: [
      makeStandardSeries("彩", "彩代牌面", "舞萌DX 2026", {
        ji: 609101,
        jiang: 609102,
        shen: 609103,
        wuwu: 609104,
      }),
    ],
  },
  "舞萌DX 2025": {
    versionKey: "舞萌DX 2025",
    era: "dx",
    title: "舞萌DX 2025",
    eraTag: "鏡代",
    logoId: 25000,
    accent: "#38bdf8",
    badgeGradient: "linear-gradient(135deg, #38bdf8, #6366f1)",
    series: [
      makeStandardSeries("鏡", "鏡代牌面", "舞萌DX 2025", {
        ji: 559101,
        jiang: 559102,
        shen: 559103,
        wuwu: 559104,
      }),
    ],
  },
  "舞萌DX 2024": {
    versionKey: "舞萌DX 2024",
    era: "dx",
    title: "舞萌DX 2024",
    eraTag: "双宴代",
    logoId: 24000,
    accent: "#f97316",
    badgeGradient: "linear-gradient(135deg, #f97316, #eab308)",
    series: [
      makeStandardSeries("双", "双代牌面", "舞萌DX 2024", {
        ji: 459101,
        jiang: 459102,
        shen: 459103,
        wuwu: 459104,
      }),
      makeStandardSeries("宴", "宴代牌面", "舞萌DX 2024", {
        ji: 509101,
        jiang: 509102,
        shen: 509103,
        wuwu: 509104,
      }),
    ],
  },
  "舞萌DX 2023": {
    versionKey: "舞萌DX 2023",
    era: "dx",
    title: "舞萌DX 2023",
    eraTag: "祭祝代",
    logoId: 23000,
    accent: "#a855f7",
    badgeGradient: "linear-gradient(135deg, #a855f7, #ec4899)",
    series: [
      makeStandardSeries("祭", "祭代牌面", "舞萌DX 2023", {
        ji: 359101,
        jiang: 359102,
        shen: 359103,
        wuwu: 359104,
      }),
      makeStandardSeries("祝", "祝代牌面", "舞萌DX 2023", {
        ji: 409101,
        jiang: 409102,
        shen: 409103,
        wuwu: 409104,
      }),
    ],
  },
  "舞萌DX 2022": {
    versionKey: "舞萌DX 2022",
    era: "dx",
    title: "舞萌DX 2022",
    eraTag: "宙星代",
    logoId: 22000,
    accent: "#6366f1",
    badgeGradient: "linear-gradient(135deg, #4f46e5, #0ea5e9)",
    series: [
      makeStandardSeries("宙", "宙代牌面", "舞萌DX 2022", {
        ji: 259101,
        jiang: 259102,
        shen: 259103,
        wuwu: 259104,
      }),
      makeStandardSeries("星", "星代牌面", "舞萌DX 2022", {
        ji: 309101,
        jiang: 309102,
        shen: 309103,
        wuwu: 309104,
      }),
    ],
  },
  "舞萌DX 2021": {
    versionKey: "舞萌DX 2021",
    era: "dx",
    title: "舞萌DX 2021",
    eraTag: "爽煌代",
    logoId: 21000,
    accent: "#14b8a6",
    badgeGradient: "linear-gradient(135deg, #14b8a6, #38bdf8)",
    series: [
      makeStandardSeries("爽", "爽代牌面", "舞萌DX 2021", {
        ji: 159101,
        jiang: 159102,
        shen: 159103,
        wuwu: 159104,
      }),
      makeStandardSeries("煌", "煌代牌面", "舞萌DX 2021", {
        ji: 209101,
        jiang: 209102,
        shen: 209103,
        wuwu: 209104,
      }),
    ],
  },
  舞萌DX: {
    versionKey: "舞萌DX",
    era: "dx",
    title: "舞萌DX",
    eraTag: "熊華代",
    logoId: 20000,
    accent: "#3b82f6",
    badgeGradient: "linear-gradient(135deg, #3b82f6, #f472b6)",
    series: [
      makeStandardSeries("熊", "熊代牌面", "舞萌DX", {
        ji: 55101,
        jiang: 55102,
        shen: 55103,
        wuwu: 55104,
      }),
      makeStandardSeries("華", "華代牌面", "舞萌DX", {
        ji: 109101,
        jiang: 109102,
        shen: 109103,
        wuwu: 109104,
      }),
    ],
  },
  __mai__: {
    versionKey: "__mai__",
    era: "legacy",
    title: "旧框合集",
    eraTag: "舞代",
    logoId: 9999,
    legacyLabel: "ALL FiNALE",
    accent: "#eab308",
    badgeGradient: "linear-gradient(135deg, #f59e0b, #ef4444)",
    includeRemaster: true,
    series: [
      {
        key: "舞",
        label: "舞代牌面",
        plates: {
          bazhe: {
            id: 6148,
            name: "覇者",
            requirement: STANDARD_REQS("旧框全曲", true).bazhe,
          },
          jiang: {
            id: 6150,
            name: "舞将",
            requirement: STANDARD_REQS("旧框全曲", true).jiang,
          },
          ji: {
            id: 6149,
            name: "舞極",
            requirement: STANDARD_REQS("旧框全曲", true).ji,
          },
          shen: {
            id: 6151,
            name: "舞神",
            requirement: STANDARD_REQS("旧框全曲", true).shen,
          },
          wuwu: {
            id: 6152,
            name: "舞舞舞",
            requirement: STANDARD_REQS("旧框全曲", true).wuwu,
          },
        },
      },
    ],
  },
  finale: {
    versionKey: "finale",
    era: "legacy",
    title: "FiNALE",
    eraTag: "輝代",
    logoId: 19900,
    legacyLabel: "FiNALE",
    accent: "#2563eb",
    badgeGradient: "linear-gradient(135deg, #2563eb, #06b6d4)",
    series: [
      makeStandardSeries("輝", "輝代牌面", "maimai FiNALE", {
        ji: 6144,
        jiang: 6145,
        shen: 6146,
        wuwu: 6147,
      }),
    ],
  },
  "milk+": {
    versionKey: "milk+",
    era: "legacy",
    title: "MiLK PLUS",
    eraTag: "雪代",
    logoId: 19500,
    legacyLabel: "MiLK+",
    accent: "#60a5fa",
    badgeGradient: "linear-gradient(135deg, #60a5fa, #93c5fd)",
    series: [
      makeStandardSeries("雪", "雪代牌面", "maimai MiLK PLUS", {
        ji: 6140,
        jiang: 6141,
        shen: 6142,
        wuwu: 6143,
      }),
    ],
  },
  milk: {
    versionKey: "milk",
    era: "legacy",
    title: "MiLK",
    eraTag: "白代",
    logoId: 19000,
    legacyLabel: "MiLK",
    accent: "#38bdf8",
    badgeGradient: "linear-gradient(135deg, #38bdf8, #818cf8)",
    series: [
      makeStandardSeries("白", "白代牌面", "maimai MiLK", {
        ji: 6136,
        jiang: 6137,
        shen: 6138,
        wuwu: 6139,
      }),
    ],
  },
  "murasaki+": {
    versionKey: "murasaki+",
    era: "legacy",
    title: "MURASAKi PLUS",
    eraTag: "菫代",
    logoId: 18500,
    legacyLabel: "MURASAKi+",
    accent: "#9333ea",
    badgeGradient: "linear-gradient(135deg, #9333ea, #c084fc)",
    series: [
      makeStandardSeries("菫", "菫代牌面", "maimai MURASAKi PLUS", {
        ji: 6132,
        jiang: 6133,
        shen: 6134,
        wuwu: 6135,
      }),
    ],
  },
  murasaki: {
    versionKey: "murasaki",
    era: "legacy",
    title: "MURASAKi",
    eraTag: "紫代",
    logoId: 18000,
    legacyLabel: "MURASAKi",
    accent: "#7c3aed",
    badgeGradient: "linear-gradient(135deg, #7c3aed, #a855f7)",
    series: [
      makeStandardSeries("紫", "紫代牌面", "maimai MURASAKi", {
        ji: 6128,
        jiang: 6129,
        shen: 6130,
        wuwu: 6131,
      }),
    ],
  },
  "pink+": {
    versionKey: "pink+",
    era: "legacy",
    title: "PiNK PLUS",
    eraTag: "櫻代",
    logoId: 17000,
    legacyLabel: "PiNK+",
    accent: "#f472b6",
    badgeGradient: "linear-gradient(135deg, #f472b6, #fb7185)",
    series: [
      makeStandardSeries("櫻", "櫻代牌面", "maimai PiNK PLUS", {
        ji: 6124,
        jiang: 6125,
        shen: 6126,
        wuwu: 6127,
      }),
    ],
  },
  pink: {
    versionKey: "pink",
    era: "legacy",
    title: "PiNK",
    eraTag: "桃代",
    logoId: 16000,
    legacyLabel: "PiNK",
    accent: "#ec4899",
    badgeGradient: "linear-gradient(135deg, #ec4899, #f472b6)",
    series: [
      makeStandardSeries("桃", "桃代牌面", "maimai PiNK", {
        ji: 6120,
        jiang: 6121,
        shen: 6122,
        wuwu: 6123,
      }),
    ],
  },
  "orange+": {
    versionKey: "orange+",
    era: "legacy",
    title: "ORANGE PLUS",
    eraTag: "暁代",
    logoId: 15000,
    legacyLabel: "ORANGE+",
    accent: "#fb923c",
    badgeGradient: "linear-gradient(135deg, #ea580c, #fb923c)",
    series: [
      makeStandardSeries("暁", "暁代牌面", "maimai ORANGE PLUS", {
        ji: 6116,
        jiang: 6117,
        shen: 6118,
        wuwu: 6119,
      }),
    ],
  },
  orange: {
    versionKey: "orange",
    era: "legacy",
    title: "ORANGE",
    eraTag: "橙代",
    logoId: 14000,
    legacyLabel: "ORANGE",
    accent: "#f97316",
    badgeGradient: "linear-gradient(135deg, #f97316, #f59e0b)",
    series: [
      makeStandardSeries("橙", "橙代牌面", "maimai ORANGE", {
        ji: 6112,
        jiang: 6113,
        shen: 6114,
        wuwu: 6115,
      }),
    ],
  },
  "green+": {
    versionKey: "green+",
    era: "legacy",
    title: "GreeN PLUS",
    eraTag: "檄代",
    logoId: 13000,
    legacyLabel: "GreeN+",
    accent: "#16a34a",
    badgeGradient: "linear-gradient(135deg, #16a34a, #4ade80)",
    series: [
      makeStandardSeries("檄", "檄代牌面", "maimai GreeN PLUS", {
        ji: 6108,
        jiang: 6109,
        shen: 6110,
        wuwu: 6111,
      }),
    ],
  },
  green: {
    versionKey: "green",
    era: "legacy",
    title: "GreeN",
    eraTag: "超代",
    logoId: 12000,
    legacyLabel: "GreeN",
    accent: "#22c55e",
    badgeGradient: "linear-gradient(135deg, #22c55e, #84cc16)",
    series: [
      makeStandardSeries("超", "超代牌面", "maimai GreeN", {
        ji: 6104,
        jiang: 6105,
        shen: 6106,
        wuwu: 6107,
      }),
    ],
  },
  maimai: {
    versionKey: "maimai",
    era: "legacy",
    title: "maimai / PLUS",
    eraTag: "真代",
    logoId: 10000,
    legacyLabel: "maimai",
    accent: "#0ea5e9",
    badgeGradient: "linear-gradient(135deg, #0284c7, #38bdf8)",
    series: [
      {
        key: "真",
        label: "真代牌面",
        plates: {
          ji: {
            id: 6101,
            name: "真極",
            requirement: STANDARD_REQS("maimai PLUS 之前").ji,
          },
          shen: {
            id: 6102,
            name: "真神",
            requirement: STANDARD_REQS("maimai PLUS 之前").shen,
          },
          wuwu: {
            id: 6103,
            name: "真舞舞",
            requirement: STANDARD_REQS("maimai PLUS 之前").wuwu,
          },
        },
      },
    ],
  },
};

export function getVersionVisualMeta(versionKey: string): VersionVisualMeta {
  return (
    VERSION_VISUAL_META[versionKey] ?? {
      versionKey,
      era: "dx",
      title: versionKey,
      eraTag: versionKey,
      logoId: null,
      legacyLabel: versionKey,
      accent: "#64748b",
      badgeGradient: "linear-gradient(135deg, #475569, #64748b)",
      series: [],
    }
  );
}

export function getPlateImageUrl(plateId: number): string {
  return cdnUrl(`/game-assets/plates/${plateId}.webp`);
}

export function getVersionLogoUrl(logoId: number): string {
  return cdnUrl(`/game-assets/versions/${logoId}.webp`);
}

export function getPlanIconUrl(plan: PlatePlan): string {
  switch (plan) {
    case "bazhe":
      return cdnUrl("/mai/pic/UI_TTR_Rank_A.png");
    case "jiang":
      return cdnUrl("/mai/pic/UI_TTR_Rank_SSS.png");
    case "ji":
      return cdnUrl("/mai/pic/UI_MSS_MBase_Icon_FC.png");
    case "shen":
      return cdnUrl("/mai/pic/UI_MSS_MBase_Icon_AP.png");
    case "wuwu":
      return cdnUrl("/mai/pic/UI_MSS_MBase_Icon_FSD.png");
  }
}

export function getAvailablePlansForVersion(versionKey: string): PlatePlan[] {
  if (versionKey === "__mai__") {
    return ["bazhe", "jiang", "ji", "shen", "wuwu"];
  }
  if (versionKey === "maimai") {
    return ["ji", "shen", "wuwu"];
  }
  return ["jiang", "ji", "shen", "wuwu"];
}
