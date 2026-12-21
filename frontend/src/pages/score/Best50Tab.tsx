import {
  Badge,
  Button,
  Divider,
  Group,
  SegmentedControl,
  Stack,
  Text,
  Title,
} from "@mantine/core";
import {
  CompactMusicScoreCard,
  type DetailedMusicScoreCardProps,
} from "../../components/MusicScoreCard";

import { Best50ExportStyleView } from "./Best50ExportStyleView";
import {
  IconDownload,
  IconLayoutGrid,
  IconRectangle,
  IconTrophy,
} from "@tabler/icons-react";
import { notifications } from "@mantine/notifications";
import { ScoreDetailModal } from "../../components/ScoreDetailModal";
import { AppCard } from "../../components/AppCard";
import { ScoreGridSkeleton } from "../../components/LoadingPlaceholders";
import { apiUrl } from "../../api/baseUrl";
import type { SyncScore } from "../../types/syncScore";
import { downloadBlob } from "../../utils/downloadBlob";
import { recordAnalyticsEvent } from "../../utils/observability";
import {
  getRatingFloorByIsNew,
  getRatingFloors,
} from "../../utils/ratingFloors";
import { useMemo, useState } from "react";
import { useAuth } from "../../providers/AuthContext";
import { useMusic } from "../../providers/MusicContext";
import {
  buildB50RatingSummary,
  type B50MusicCatalog,
} from "@maimai-score-hub/shared";
import classes from "./Best50Tab.module.css";

type RatingSummary = {
  newTop: SyncScore[];
  oldTop: SyncScore[];
  newSum: number;
  oldSum: number;
  totalSum: number;
  newMax: number | null;
  newMin: number | null;
  oldMax: number | null;
  oldMin: number | null;
};

const buildRatingSummary = (
  scores: SyncScore[],
  musicCatalog: B50MusicCatalog,
): RatingSummary | null => {
  if (!Array.isArray(scores)) {return null;}

  const { newTop, oldTop, newSum, oldSum } = buildB50RatingSummary(
    scores,
    musicCatalog,
  );

  const newMax = newTop.length > 0 ? (newTop[0].rating ?? null) : null;
  const newMin =
    newTop.length > 0 ? (newTop[newTop.length - 1].rating ?? null) : null;
  const oldMax = oldTop.length > 0 ? (oldTop[0].rating ?? null) : null;
  const oldMin =
    oldTop.length > 0 ? (oldTop[oldTop.length - 1].rating ?? null) : null;

  return {
    newTop,
    oldTop,
    newSum,
    oldSum,
    totalSum: newSum + oldSum,
    newMax,
    newMin,
    oldMax,
    oldMin,
  };
};

type Best50TabProps = {
  scores: SyncScore[];
  loading: boolean;
};

type Best50ViewMode = "cards" | "export";

const B50_VIEW_MODE_STORAGE_KEY = "score_b50_view_mode";

function readInitialViewMode(): Best50ViewMode {
  try {
    const cached = localStorage.getItem(B50_VIEW_MODE_STORAGE_KEY);
    return cached === "cards" || cached === "export" ? cached : "export";
  } catch {
    return "export";
  }
}

function persistViewMode(mode: Best50ViewMode) {
  try {
    localStorage.setItem(B50_VIEW_MODE_STORAGE_KEY, mode);
  } catch {
    // ignore storage failures
  }
}

export function Best50Tab({ scores, loading }: Best50TabProps) {
  const { musicMap, chartMap } = useMusic();
  const { token } = useAuth();
  const ratingSummary = useMemo(
    () => buildRatingSummary(scores, musicMap),
    [scores, musicMap],
  );
  const ratingFloors = useMemo(
    () => getRatingFloors(scores, musicMap),
    [scores, musicMap],
  );

  // Modal state
  const [modalOpened, setModalOpened] = useState(false);
  const [selectedScore, setSelectedScore] =
    useState<DetailedMusicScoreCardProps | null>(null);
  const [exporting, setExporting] = useState(false);
  const [viewMode, setViewMode] =
    useState<Best50ViewMode>(readInitialViewMode);

  const handleScoreClick = (
    score: SyncScore,
    ranking: number,
    isNew: boolean,
  ) => {
    const music = musicMap.get(score.musicId);
    const chart =
      (score.cid !== null && score.cid !== undefined
        ? chartMap.get(score.cid)
        : undefined) ??
      music?.charts?.[score.chartIndex];
    setSelectedScore({
      musicId: score.musicId,
      chartIndex: score.chartIndex,
      type: score.type,
      rating: score.rating ?? null,
      score: score.score || null,
      fs: score.fs || null,
      fc: score.fc || null,
      dxScore: score.dxScore || null,
      playCount: score.playCount ?? null,
      chartPayload: chart || null,
      songMetadata: music
        ? {
            title: music.title,
            artist: music.artist,
            category: music.category,
            isNew: music.isNew,
            bpm: music.bpm,
            version: music.version,
          }
        : null,
      bpm:
        typeof music?.bpm === "number"
          ? music.bpm
          : parseInt(music?.bpm as string) || null,
      noteDesigner: chart?.charter || null,
      ranking,
      isNew,
      ratingFloor: getRatingFloorByIsNew(isNew, ratingFloors),
    });
    setModalOpened(true);
  };

  const handleExport = async () => {
    if (!token) {return;}
    setExporting(true);
    try {
      const res = await fetch(apiUrl("/me/score-exports/best50"), {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        throw new Error(`导出失败 (HTTP ${res.status})`);
      }
      const blob = await res.blob();
      await downloadBlob(blob, "best50.png");
      recordAnalyticsEvent("best50_export", {
        viewMode,
        outcome: "success",
      });
    } catch (err) {
      recordAnalyticsEvent("best50_export", {
        viewMode,
        outcome: "failed",
      });
      console.error(err);
      notifications.show({
        title: "导出失败",
        message: err instanceof Error ? err.message : "导出失败",
        color: "red",
      });
    } finally {
      setExporting(false);
    }
  };

  const handleViewModeSelect = (mode: Best50ViewMode) => {
    setViewMode(mode);
    persistViewMode(mode);
  };

  return (
    <Stack gap="md">
      <ScoreDetailModal
        opened={modalOpened}
        onClose={() => setModalOpened(false)}
        scoreData={selectedScore}
      />
      <Group
        justify="space-between"
        align="center"
        wrap="nowrap"
        gap="sm"
        style={{ width: "100%" }}
      >
        <Title size="h3" order={4} style={{ flexShrink: 0 }}>
          Best 50
        </Title>
        <Group gap="xs" wrap="nowrap" style={{ flexShrink: 0 }}>
          <SegmentedControl
            size="xs"
            value={viewMode}
            onChange={(value) =>
              handleViewModeSelect(value as Best50ViewMode)
            }
            disabled={!ratingSummary}
            data={[
              {
                value: "export",
                label: (
                  <Group gap={6} justify="center" wrap="nowrap">
                    <IconRectangle size={16} />
                    <span>卡片</span>
                  </Group>
                ),
              },
              {
                value: "cards",
                label: (
                  <Group gap={6} justify="center" wrap="nowrap">
                    <IconLayoutGrid size={16} />
                    <span>单图</span>
                  </Group>
                ),
              },
            ]}
          />
          <Button
            size="xs"
            variant="default"
            leftSection={<IconDownload size={14} />}
            onClick={handleExport}
            loading={exporting}
            disabled={!token}
          >
            导出图片
          </Button>
        </Group>
      </Group>

      {ratingSummary ? (
        <Stack gap="lg">
          <Best50RatingCard ratingSummary={ratingSummary} />
          {viewMode === "export" ? (
            <div key="export" className="msh-view-enter">
              <Best50ExportStyleView
                ratingSummary={ratingSummary}
                musicMap={musicMap}
                chartMap={chartMap}
                onScoreClick={handleScoreClick}
              />
            </div>
          ) : (
            <Stack key="cards" gap="lg" className="msh-view-enter">
              <Stack gap={8}>
                <Title size="h3" order={5}>
                  现版本 Best 15
                </Title>
                <div className={classes.cardGrid}>
                  {ratingSummary.newTop.map((score, idx) => {
                    const music = musicMap.get(score.musicId);
                    const chart =
                      score.cid !== null && score.cid !== undefined
                        ? chartMap.get(score.cid)
                        : undefined;
                    return (
                      <div
                        key={`new-${score.musicId}-${score.type}-${score.chartIndex}`}
                        style={{ cursor: "pointer" }}
                        onClick={() => handleScoreClick(score, idx + 1, true)}
                      >
                        <CompactMusicScoreCard
                          musicId={score.musicId}
                          chartIndex={score.chartIndex}
                          type={score.type}
                          rating={score.rating ?? null}
                          score={score.score || null}
                          fs={score.fs || null}
                          fc={score.fc || null}
                          chartPayload={chart || null}
                          songMetadata={music || null}
                          bpm={
                            typeof music?.bpm === "number"
                              ? music.bpm
                              : parseInt(music?.bpm as string) || null
                          }
                          noteDesigner={chart?.charter || null}
                          eagerCover
                        />
                      </div>
                    );
                  })}
                  {ratingSummary.newTop.length === 0 &&
                    (ratingSummary.oldTop.length === 0 ? (
                      <CompactPlaceholderCards count={4} prefix="new" />
                    ) : (
                      <Text c="dimmed">暂无新曲</Text>
                    ))}
                </div>
              </Stack>

              <Stack gap={8}>
                <Divider />
                <Title size={"h3"} order={5}>
                  旧版本 Best 35
                </Title>
                <div className={classes.cardGrid}>
                  {ratingSummary.oldTop.map((score, idx) => {
                    const music = musicMap.get(score.musicId);
                    const chart =
                      score.cid !== null && score.cid !== undefined
                        ? chartMap.get(score.cid)
                        : undefined;
                    return (
                      <div
                        key={`old-${score.musicId}-${score.type}-${score.chartIndex}`}
                        style={{ cursor: "pointer" }}
                        onClick={() => handleScoreClick(score, idx + 1, false)}
                      >
                        <CompactMusicScoreCard
                          musicId={score.musicId}
                          chartIndex={score.chartIndex}
                          type={score.type}
                          rating={score.rating ?? null}
                          score={score.score || null}
                          fs={score.fs || null}
                          fc={score.fc || null}
                          chartPayload={chart || null}
                          songMetadata={music || null}
                          bpm={
                            typeof music?.bpm === "number"
                              ? music.bpm
                              : parseInt(music?.bpm as string) || null
                          }
                          noteDesigner={chart?.charter || null}
                          eagerCover={idx < 12}
                        />
                      </div>
                    );
                  })}
                  {ratingSummary.oldTop.length === 0 &&
                    (ratingSummary.newTop.length === 0 ? (
                      <CompactPlaceholderCards count={8} prefix="old" />
                    ) : (
                      <Text c="dimmed">暂无旧曲</Text>
                    ))}
                </div>
              </Stack>
            </Stack>
          )}
        </Stack>
      ) : loading ? (
        <ScoreGridSkeleton sections={2} tilesPerSection={8} tileSize={96} />
      ) : (
        <AppCard>
          <Group justify="center">
            <Text c="dimmed" size="sm">
              暂无 B50 数据
            </Text>
          </Group>
        </AppCard>
      )}
    </Stack>
  );
}

function CompactPlaceholderCards({ count, prefix }: { count: number; prefix: string }) {
  return (
    <>
      {Array.from({ length: count }, (_, idx) => (
        <div
          key={`${prefix}-placeholder-${idx}`}
          className={classes.placeholderCompactCard}
          aria-hidden="true"
        >
          <div className={classes.placeholderCompactCover} />
          <div className={classes.placeholderCompactLine} />
          <div className={classes.placeholderCompactLineShort} />
        </div>
      ))}
    </>
  );
}
function Best50RatingCard({
  ratingSummary,
}: {
  ratingSummary: RatingSummary;
}) {
  return (
    <AppCard>
      <Group justify="space-between" align="center" wrap="wrap">
        <Stack gap={4}>
          <Group gap={6} align="center">
            <IconTrophy size={14} color="var(--mantine-color-dimmed)" />
            <Text size="xs" tt="uppercase" fw={600} c="dimmed">
              Rating
            </Text>
          </Group>
          <Text
            size="xl"
            fw={700}
            variant="gradient"
            gradient={{ from: "blue", to: "grape", deg: 90 }}
          >
            {ratingSummary.totalSum.toFixed(0)}
          </Text>
        </Stack>

        <Group gap="xl">
          <Stack gap={4} align="center">
            <Text size="xs" c="dimmed" fw={500}>
              B35
            </Text>
            <Badge size="lg" variant="light" radius="sm">
              {ratingSummary.oldSum.toFixed(0)}
            </Badge>
            <Group gap={4}>
              <Text size="xs" c="dimmed">
                {ratingSummary.oldMax?.toFixed(0) ?? "-"} ~{" "}
                {ratingSummary.oldMin?.toFixed(0) ?? "-"}
              </Text>
            </Group>
          </Stack>
          <Stack gap={4} align="center">
            <Text size="xs" c="dimmed" fw={500}>
              B15
            </Text>
            <Badge size="lg" color="teal" variant="light" radius="sm">
              {ratingSummary.newSum.toFixed(0)}
            </Badge>
            <Group gap={4}>
              <Text size="xs" c="dimmed">
                {ratingSummary.newMax?.toFixed(0) ?? "-"} ~{" "}
                {ratingSummary.newMin?.toFixed(0) ?? "-"}
              </Text>
            </Group>
          </Stack>
        </Group>
      </Group>
    </AppCard>
  );
}
