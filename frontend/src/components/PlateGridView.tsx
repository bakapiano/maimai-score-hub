import { Box, Group, Stack, Text } from "@mantine/core";
import { memo, useMemo } from "react";
import type { MusicChartPayload, MusicRow } from "../types/music";
import {
  getCoverUrl,
  getRankFromScore,
  renderRank,
  renderScoreStatusIcon,
} from "./MusicScoreCard/utils";

import {
  LEVEL_COLORS,
  MINIMAL_COVER_SIZE,
} from "./MusicScoreCard/constants";
import type { PlatePlan } from "../constants/platePlan";
import type { SyncScore } from "../types/syncScore";
import {
  isPlateEntryCompleted,
  type PlateCompletionDisplayMode,
} from "./PlateGridView.model";
import { ScoreSectionSummary } from "./ScoreSummaryBadges";
import {
  matchesBadgeFilter,
  summarizeRanks,
  summarizeStatuses,
  type BadgeFilter,
} from "./ScoreSummaryBadges.model";
import { DeferredImage } from "./DeferredImage";

type ChartEntry = {
  music: MusicRow;
  chart: MusicChartPayload;
  chartIndex: number;
  score?: SyncScore;
};

type LevelGroup = {
  levelKey: string;
  levelNumeric: number | null;
  items: ChartEntry[];
};

const CARD_BORDER = 3;
const CARD_SIZE = MINIMAL_COVER_SIZE + CARD_BORDER * 2;

function CompletedCheckOverlay() {
  return (
    <Box
      style={{
        position: "absolute",
        inset: 0,
        background:
          "linear-gradient(180deg, rgba(31, 41, 55, 0.42) 0%, rgba(15, 23, 42, 0.58) 100%)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        pointerEvents: "none",
        zIndex: 4,
      }}
    >
      <Box
        style={{
          width: 42,
          height: 42,
          borderRadius: 999,
          border: "3px solid rgb(0, 220, 165)",
          color: "rgb(0, 220, 165)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          boxShadow:
            "0 1px 6px rgba(0,0,0,0.55), inset 0 0 0 1px rgba(255,255,255,0.35)",
          textShadow: "0 1px 4px rgba(0,0,0,0.65)",
          transform: "rotate(-8deg)",
        }}
      >
        <Text fw={900} style={{ fontSize: 29, lineHeight: 1 }}>
          ✓
        </Text>
      </Box>
    </Box>
  );
}

function CompletedClassicOverlay({ children }: { children: React.ReactNode }) {
  return (
    <Box
      style={{
        position: "absolute",
        inset: 0,
        background:
          "linear-gradient(180deg, rgba(31, 41, 55, 0.42) 0%, rgba(15, 23, 42, 0.58) 100%)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 2,
      }}
    >
      {children}
    </Box>
  );
}

function PlateRankBadge({ rank }: { rank: string }) {
  return (
    <Box
      h={26}
      px={4}
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {renderRank(rank, { compact: true, stroke: true, width: 48 })}
    </Box>
  );
}

const PlateCard = memo(function PlateCard({
  entry,
  plan,
  completionMode,
  onClick,
}: {
  entry: ChartEntry;
  plan: PlatePlan;
  completionMode: PlateCompletionDisplayMode;
  onClick?: () => void;
}) {
  const completed = isPlateEntryCompleted(entry, plan);
  const coverUrl = getCoverUrl(entry.music.id);

  // Determine which icon to show based on plan (matching reference project)
  const planIcon = (() => {
    if (!completed) {return null;}
    switch (plan) {
      case "jiang":
        return null; // 将牌: show rank text instead
      case "ji":
      case "shen":
        return entry.score?.fc ?? null;
      case "wuwu":
        return entry.score?.fs ?? null;
    }
  })();

  // For 将牌 mode, show rank for both completed and uncompleted (if has score)
  const rank =
    plan === "jiang" ? getRankFromScore(entry.score?.score ?? null) : null;
  const displayRank = rank && rank !== "N/A" ? rank : null;

  const diffColor = LEVEL_COLORS[entry.chartIndex] ?? "#888";

  return (
    <Box
      onClick={onClick}
      style={{
        width: CARD_SIZE,
        height: CARD_SIZE,
        cursor: onClick ? "pointer" : undefined,
        position: "relative",
        borderRadius: 4,
        overflow: "hidden",
        border: `${CARD_BORDER}px solid ${diffColor}`,
        background: "light-dark(rgba(0, 0, 0, 0.06), rgba(255, 255, 255, 0.08))",
        boxSizing: "border-box",
      }}
    >
      <DeferredImage
        src={coverUrl}
        w="100%"
        h="100%"
        fit="cover"
      />

      {completed && completionMode === "check" && <CompletedCheckOverlay />}

      {completed && completionMode === "classic" && (
        <CompletedClassicOverlay>
          {planIcon ? (
            renderScoreStatusIcon(planIcon, { size: 36, stroke: true })
          ) : displayRank ? (
            <PlateRankBadge rank={displayRank} />
          ) : null}
        </CompletedClassicOverlay>
      )}

      {/* Uncompleted but has score: show rank without overlay */}
      {!completed && displayRank && (
        <Box
          style={{
            position: "absolute",
            inset: 0,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 3,
          }}
        >
          <PlateRankBadge rank={displayRank} />
        </Box>
      )}
    </Box>
  );
});

type PlateGridViewProps = {
  levels: LevelGroup[];
  plan: PlatePlan;
  completionMode?: PlateCompletionDisplayMode;
  onCardClick?: (entry: ChartEntry) => void;
  pageFilter?: BadgeFilter;
  sectionFilters?: Record<string, BadgeFilter>;
  onSectionFilterChange?: (key: string, next: BadgeFilter) => void;
};

export function PlateGridView({
  levels,
  plan,
  completionMode = "check",
  onCardClick,
  pageFilter = null,
  sectionFilters,
  onSectionFilterChange,
}: PlateGridViewProps) {
  const levelSummaries = useMemo(
    () =>
      levels.map((level) => ({
        level,
        rankSummary: summarizeRanks(level.items),
        statusSummary: summarizeStatuses(level.items),
      })),
    [levels],
  );

  return (
    <Stack gap="lg">
      {levelSummaries.map(({ level, rankSummary, statusSummary }) => {
        const sectionFilter = sectionFilters?.[level.levelKey] ?? null;
        const effectiveFilter = pageFilter ?? sectionFilter;
        const visibleItems = level.items.filter((entry) =>
          matchesBadgeFilter(entry, effectiveFilter),
        );
        return (
          <Stack key={level.levelKey} gap="xs">
            <ScoreSectionSummary
              title={level.levelKey}
              rankSummary={rankSummary}
              statusSummary={statusSummary}
              filter={sectionFilter}
              onFilterChange={
                onSectionFilterChange
                  ? (next) => onSectionFilterChange(level.levelKey, next)
                  : undefined
              }
            />
            <Group gap={6} wrap="wrap">
              {visibleItems.map((entry) => (
                <PlateCard
                  key={`${entry.music.id}-${entry.chartIndex}`}
                  entry={entry}
                  plan={plan}
                  completionMode={completionMode}
                  onClick={onCardClick ? () => onCardClick(entry) : undefined}
                />
              ))}
            </Group>
          </Stack>
        );
      })}
    </Stack>
  );
}
