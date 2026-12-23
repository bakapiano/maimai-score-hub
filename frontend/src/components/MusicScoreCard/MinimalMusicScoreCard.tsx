import { Box, Card, Group, Text } from "@mantine/core";
import { memo } from "react";
import {
  COVER_TILE_RADIUS,
  GOLD_SCORE_STROKE_STYLE,
  LEVEL_COLORS,
  MINIMAL_COVER_SIZE,
} from "./constants";
import {
  getCoverUrl,
  getRankFromScore,
  parseScore,
  renderRank,
  renderScoreStatusIcon,
} from "./utils";

import type { MusicScoreCardProps } from "./types";
import type { DisplayFilterSettings } from "../ScoreDisplayFilter.model";
import { DeferredImage } from "../DeferredImage";

type MinimalMusicScoreCardProps = Pick<
  MusicScoreCardProps,
  "musicId" | "chartIndex" | "type" | "score" | "fs" | "fc"
> & {
  displaySettings?: DisplayFilterSettings;
};

type MinimalScoreOverlayProps = {
  fc: string | null;
  fs: string | null;
  rank: string;
  scoreText: string | null;
  showFc: boolean;
  showFs: boolean;
  showScore: boolean;
  scoreDisplayMode: DisplayFilterSettings["scoreDisplayMode"];
};

function formatMinimalScore(score: string | null, decimals: number) {
  const scoreNumeric = parseScore(score);
  if (scoreNumeric === null) {
    return null;
  }
  const factor = Math.pow(10, decimals);
  const truncated = Math.floor(scoreNumeric * factor) / factor;
  return `${truncated.toFixed(decimals)}%`;
}

function EmptyStatusDot() {
  return (
    <Box
      w={20}
      h={20}
      style={{
        borderRadius: "50%",
        backgroundColor: "rgba(255, 255, 255, 0.62)",
        border: "1px solid rgba(204, 204, 204, 0.62)",
      }}
    />
  );
}

function MinimalStatusIcon({ icon }: { icon: string | null }) {
  return (
    <Box
      w={24}
      h={24}
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {icon ? (
        renderScoreStatusIcon(icon, { size: 24, stroke: true })
      ) : (
        <EmptyStatusDot />
      )}
    </Box>
  );
}

function MinimalScoreOverlay({
  fc,
  fs,
  rank,
  scoreText,
  showFc,
  showFs,
  showScore,
  scoreDisplayMode,
}: MinimalScoreOverlayProps) {
  const hasIcons = showFc || showFs;

  return (
    <Box
      style={{
        position: "absolute",
        inset: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        flexDirection: "column",
        gap: 0,
        textAlign: "center",
      }}
    >
      {showScore && scoreDisplayMode === "rank" && (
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
      )}
      {showScore && scoreDisplayMode === "score" && (
        <Text
          fw={900}
          size="xs"
          px={4}
          style={{
            borderRadius: 6,
            background: "rgba(16, 20, 28, 0.46)",
            boxShadow: "0 1px 4px rgba(0,0,0,0.28)",
            ...GOLD_SCORE_STROKE_STYLE,
          }}
        >
          {scoreText ?? "N/A"}
        </Text>
      )}
      {hasIcons && (
        <Group gap={0} align="center" justify="center">
          {showFc && <MinimalStatusIcon icon={fc} />}
          {showFs && <MinimalStatusIcon icon={fs} />}
        </Group>
      )}
    </Box>
  );
}

export const MinimalMusicScoreCard = memo(function MinimalMusicScoreCard({
  musicId,
  chartIndex,
  score,
  fs,
  fc,
  displaySettings,
}: MinimalMusicScoreCardProps) {
  const difficultyColor = LEVEL_COLORS[chartIndex] || "#888";
  const coverUrl = getCoverUrl(musicId);
  const rank = getRankFromScore(score);

  const showFc = displaySettings?.showFc ?? true;
  const showFs = displaySettings?.showFs ?? true;
  const showScore = displaySettings?.showScore ?? true;
  const scoreDisplayMode = displaySettings?.scoreDisplayMode ?? "rank";

  const scoreDecimals = displaySettings?.scoreDecimals ?? 2;
  const scoreText = formatMinimalScore(score, scoreDecimals);

  return (
    <Card
      withBorder
      radius={COVER_TILE_RADIUS}
      padding="0"
      style={{
        backgroundColor: difficultyColor,
        border: `3px solid ${difficultyColor}`,
        borderRadius: COVER_TILE_RADIUS,
        overflow: "hidden",
        width: "fit-content",
      }}
    >
      <Box
        style={{
          position: "relative",
          backgroundColor: difficultyColor,
        }}
      >
        <Box
          style={{
            position: "relative",
            background: "rgba(255, 255, 255, 0.2)",
          }}
        >
          <DeferredImage
            src={coverUrl}
            w={MINIMAL_COVER_SIZE}
            h={MINIMAL_COVER_SIZE}
            radius={0}
            style={{
              display: "block",
            }}
          />

          <MinimalScoreOverlay
            fc={fc}
            fs={fs}
            rank={rank}
            scoreText={scoreText}
            showFc={showFc}
            showFs={showFs}
            showScore={showScore}
            scoreDisplayMode={scoreDisplayMode}
          />
        </Box>
      </Box>
    </Card>
  );
});
