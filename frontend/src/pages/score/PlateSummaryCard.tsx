import type { CSSProperties } from "react";
import { Badge } from "@mantine/core";
import { IconChevronDown } from "@tabler/icons-react";

import {
  getPlanIconUrl,
  getPlateImageUrl,
  getVersionLogoUrl,
  type PlateDefinition,
  type VersionVisualMeta,
} from "../../constants/plateAssets";
import type { PlatePlan } from "../../constants/platePlan";
import type { PlateCardProgress } from "./versionScores.model";
import classes from "./PlateSummaryCard.module.css";

const PLAN_SHORT_TITLE: Record<PlatePlan, string> = {
  bazhe: "覇者",
  jiang: "将牌",
  ji: "极牌",
  shen: "神牌",
  wuwu: "舞舞",
};

function formatPercent(completed: number, total: number): string {
  if (total <= 0) {
    return "0%";
  }
  const value = (completed / total) * 100;
  if (value === 0 || value === 100) {
    return `${Math.round(value)}%`;
  }
  return `${value.toFixed(1)}%`;
}

export function PlateSummaryCard({
  meta,
  onOpenVersionModal,
  plans,
  activePlan,
  onPlanChange,
  progressByPlan,
  activePlates,
  activeProgress,
  disabled,
}: {
  meta: VersionVisualMeta;
  onOpenVersionModal: () => void;
  plans: PlatePlan[];
  activePlan: PlatePlan;
  onPlanChange: (plan: PlatePlan) => void;
  progressByPlan: Record<PlatePlan, PlateCardProgress>;
  activePlates: PlateDefinition[];
  activeProgress: PlateCardProgress;
  disabled?: boolean;
}) {
  const { completed, total } = activeProgress;
  const remain = Math.max(0, total - completed);
  const earned = total > 0 && remain === 0;
  const pctNum = total > 0 ? (completed / total) * 100 : 0;

  const planStyle = {
    "--msh-plan-count": plans.length,
  } as CSSProperties;

  return (
    <div
      className={`${classes.sheet} ${earned ? classes.earned : ""}`}
      style={planStyle}
    >
      <div className={classes.top}>
        <button
          type="button"
          className={classes.switchBtn}
          disabled={disabled}
          onClick={onOpenVersionModal}
        >
          {meta.logoId !== null && (
            <span className={classes.logoBox}>
              <img src={getVersionLogoUrl(meta.logoId)} alt={meta.title} />
            </span>
          )}
          <span className={classes.versionTitle}>{meta.title}</span>
          {meta.eraTag && meta.eraTag !== meta.title && (
            <Badge
              size="sm"
              variant="light"
              color="gray"
              style={{
                fontSize: 12,
                fontWeight: 600,
                textTransform: "none",
                flexShrink: 0,
              }}
            >
              {meta.eraTag}
            </Badge>
          )}
          <IconChevronDown size={16} className={classes.chevron} />
        </button>

        <div className={classes.plans} role="group" aria-label="切换牌种">
          {plans.map((plan) => {
            const prog = progressByPlan[plan];
            const c = prog?.completed ?? 0;
            const t = prog?.total ?? 0;
            const achieved = t > 0 && c >= t;
            const isActive = plan === activePlan;
            return (
              <button
                key={plan}
                type="button"
                disabled={disabled}
                aria-pressed={isActive}
                className={`${classes.plan} ${isActive ? classes.planActive : ""}`}
                onClick={() => onPlanChange(plan)}
              >
                <img src={getPlanIconUrl(plan)} alt="" />
                <span>{PLAN_SHORT_TITLE[plan]}</span>
                <span
                  className={`${classes.planDetail} ${achieved ? classes.doneText : ""}`}
                >
                  {achieved ? "100%" : formatPercent(c, t)}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      <div
        className={`${classes.body} ${activePlates.length === 0 ? classes.bodyEmpty : ""}`}
      >
        {activePlates.length > 0 && (
          <div className={classes.art}>
            {activePlates.map((plate) => (
              <img
                key={plate.id}
                src={getPlateImageUrl(plate.id)}
                alt={plate.name}
              />
            ))}
          </div>
        )}

        <div className={classes.stats}>
          <div className={classes.summary}>
            <div className={classes.remain}>
              {earned ? (
                <span className={classes.doneText}>✓ 已达成</span>
              ) : (
                <>
                  还差 <b>{remain}</b> 谱
                </>
              )}
            </div>
            <div className={classes.figures}>
              {completed} / {total}
            </div>
          </div>

          <span className={classes.totalTrack}>
            <span
              className={classes.totalTrackFill}
              style={{ width: `${pctNum}%` }}
            />
          </span>
        </div>
      </div>
    </div>
  );
}
