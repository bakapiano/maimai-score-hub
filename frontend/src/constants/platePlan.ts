export type PlatePlan = "bazhe" | "jiang" | "ji" | "shen" | "wuwu";

export const PLAN_LABELS: Record<PlatePlan, string> = {
  bazhe: "覇者 (≥80%)",
  jiang: "将牌 (≥100%)",
  ji: "极牌 (FC)",
  shen: "神牌 (AP)",
  wuwu: "舞舞牌 (FDX)",
};

export const PLAN_SHORT_LABELS: Record<PlatePlan, string> = {
  bazhe: "覇",
  jiang: "将",
  ji: "極",
  shen: "神",
  wuwu: "舞",
};

export const PLAN_OPTIONS: { value: PlatePlan; label: string }[] = [
  { value: "jiang", label: "将牌 (≥100%)" },
  { value: "ji", label: "极牌 (FC)" },
  { value: "shen", label: "神牌 (AP)" },
  { value: "wuwu", label: "舞舞牌 (FDX)" },
];
