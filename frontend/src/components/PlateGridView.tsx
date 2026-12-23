import { Box, Group, Stack, Text } from "@mantine/core";
import { memo } from "react";
import type { MusicChartPayload, MusicRow } from "../types/music";
import { getCoverUrl } from "./MusicScoreCard/utils";
import {
  COVER_TILE_RADIUS,
  LEVEL_COLORS,
  MINIMAL_COVER_SIZE,
} from "./MusicScoreCard/constants";
import type { PlatePlan } from "../constants/platePlan";
import type { SyncScore } from "../types/syncScore";
import {
  getCompletedPlateTileBadge,
  getUncompletedScoreLabel,
  getUncompletedStatusBadge,
  isPlateEntryCompleted,
} from "./PlateGridView.model";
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

const PlateCard = memo(function PlateCard({
  entry,
  plan,
  onClick,
}: {
  entry: ChartEntry;
  plan: PlatePlan;
  onClick?: () => void;
}) {
  const completed = isPlateEntryCompleted(entry, plan);
  const badge = completed ? getCompletedPlateTileBadge(entry, plan) : null;
  const todoScoreLabel = !completed
    ? getUncompletedScoreLabel(entry, plan)
    : null;
  const todoStatusBadge = !completed
    ? getUncompletedStatusBadge(entry, plan)
    : null;
  const coverUrl = getCoverUrl(entry.music.id);
  const diffColor = LEVEL_COLORS[entry.chartIndex] ?? "#888";

  return (
    <Box
      onClick={onClick}
      style={{
        width: CARD_SIZE,
        height: CARD_SIZE,
        cursor: onClick ? "pointer" : undefined,
        position: "relative",
        borderRadius: COVER_TILE_RADIUS,
        overflow: "hidden",
        border: `${CARD_BORDER}px solid ${diffColor}`,
        background: "light-dark(rgba(0, 0, 0, 0.06), rgba(255, 255, 255, 0.08))",
        boxSizing: "border-box",
      }}
    >
      <Box
        style={{
          width: "100%",
          height: "100%",
          filter: completed ? "brightness(0.54) saturate(0.75)" : undefined,
        }}
      >
        <DeferredImage src={coverUrl} w="100%" h="100%" fit="cover" />
      </Box>

      {completed && badge && (
        <Box
          style={{
            position: "absolute",
            inset: 0,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 4,
            pointerEvents: "none",
            zIndex: 3,
          }}
        >
          <img
            src={badge.iconUrl}
            alt={badge.alt}
            style={{
              maxWidth: badge.isRank ? 52 : 38,
              maxHeight: 38,
              width: "auto",
              height: "auto",
              objectFit: "contain",
              display: "block",
              filter: badge.exceeded
                ? "drop-shadow(0 0 6px rgba(251, 191, 36, 0.55)) drop-shadow(0 2px 5px rgba(0, 0, 0, 0.75))"
                : "drop-shadow(0 2px 5px rgba(0, 0, 0, 0.75))",
            }}
          />
        </Box>
      )}

      {!completed && todoStatusBadge && (
        <Box
          style={{
            position: "absolute",
            right: 2,
            bottom: 2,
            width: 22,
            height: 22,
            borderRadius: 999,
            background: "rgba(15, 23, 42, 0.78)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            boxShadow: "0 1px 4px rgba(0, 0, 0, 0.75)",
            pointerEvents: "none",
            zIndex: 3,
          }}
        >
          <img
            src={todoStatusBadge.iconUrl}
            alt={todoStatusBadge.alt}
            style={{
              width: 19,
              height: 19,
              objectFit: "contain",
              display: "block",
            }}
          />
        </Box>
      )}

      {!completed && todoScoreLabel && (
        <Box
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            bottom: 0,
            padding: "2px 2px 2px",
            background:
              "linear-gradient(180deg, rgba(0,0,0,0) 0%, rgba(0,0,0,0.82) 100%)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            pointerEvents: "none",
            zIndex: 3,
          }}
        >
          <span
            style={{
              fontSize: 11,
              fontWeight: 800,
              lineHeight: 1.15,
              color: "#fde047",
              fontVariantNumeric: "tabular-nums",
              textShadow: "0 1px 3px rgba(0, 0, 0, 0.92)",
            }}
          >
            {todoScoreLabel}
          </span>
        </Box>
      )}
    </Box>
  );
});

type PlateGridViewProps = {
  levels: LevelGroup[];
  plan: PlatePlan;
  onCardClick?: (entry: ChartEntry) => void;
};

export function PlateGridView({
  levels,
  plan,
  onCardClick,
}: PlateGridViewProps) {
  return (
    <Stack gap="lg">
      {levels.map((level) => (
        <Stack key={level.levelKey} gap="xs">
          <Group gap={6} align="baseline">
            <Text fw={700} size="md">
              {level.levelKey}
            </Text>
            <Text
              size="sm"
              c="dimmed"
              style={{ fontVariantNumeric: "tabular-nums" }}
            >
              ({level.items.length})
            </Text>
          </Group>
          <Group gap={6} wrap="wrap">
            {level.items.map((entry) => (
              <PlateCard
                key={`${entry.music.id}-${entry.chartIndex}`}
                entry={entry}
                plan={plan}
                onClick={onCardClick ? () => onCardClick(entry) : undefined}
              />
            ))}
          </Group>
        </Stack>
      ))}
    </Stack>
  );
}
