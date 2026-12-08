import {
  ActionIcon,
  Box,
  Button,
  Divider,
  Group,
  SegmentedControl,
  Stack,
  Text,
  Title,
} from "@mantine/core";
import {
  ScoreSectionSummary,
  ScoreSummaryCard,
} from "../../components/ScoreSummaryBadges";
import {
  calculateAverageScore,
  matchesBadgeFilter,
  summarizeRanks,
  summarizeStatuses,
  useBadgeScopeFilter,
} from "../../components/ScoreSummaryBadges.model";
import {
  IconChevronLeft,
  IconChevronRight,
  IconDownload,
} from "@tabler/icons-react";
import type { MusicChartPayload, MusicRow } from "../../types/music";
import {
  type MouseEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useTransition,
} from "react";

import {
  MinimalMusicScoreCard,
  type DetailedMusicScoreCardProps,
} from "../../components/MusicScoreCard";
import { ScoreDetailModal } from "../../components/ScoreDetailModal";
import { ScoreGridSkeleton } from "../../components/LoadingPlaceholders";
import { apiUrl } from "../../api/baseUrl";
import {
  ScoreDisplayFilterContent,
} from "../../components/ScoreDisplayFilter";
import {
  DesktopFilterCard,
  MobileFilterModalButton,
} from "../../components/ResponsiveFilterPanel";
import {
  DEFAULT_DISPLAY_FILTER,
  type DisplayFilterSettings,
  matchesScoreFilter,
} from "../../components/ScoreDisplayFilter.model";
import type { SyncScore } from "../../types/syncScore";
import classes from "./LevelScoresTab.module.css";
import { notifications } from "@mantine/notifications";
import { downloadBlob } from "../../utils/downloadBlob";
import { recordAnalyticsEvent } from "../../utils/observability";
import { useAuth } from "../../providers/AuthContext";
import { useMusic } from "../../providers/MusicContext";
import {
  getRatingFloors,
} from "../../utils/ratingFloors";
import { buildScoreDetailFromEntry } from "../../utils/scoreDetail";

type ChartEntry = {
  music: MusicRow;
  chart: MusicChartPayload;
  chartIndex: number;
  score?: SyncScore;
};

type LevelBucket = {
  levelKey: string;
  levelNumeric: number | null;
  details: Array<{
    detailKey: string;
    detailNumeric: number | null;
    items: ChartEntry[];
  }>;
};

const parseLevelValue = (value: string) => {
  const match = /^([0-9]+(?:\.[0-9]+)?)(\+)?$/.exec(value.trim());
  if (!match) {return null;}
  const base = parseFloat(match[1]);
  if (!Number.isFinite(base)) {return null;}
  // Treat a trailing + as slightly higher than the base number
  return base + (match[2] ? 0.1 : 0);
};

const normalizeLevelKey = (chart: MusicChartPayload) => {
  if (chart.level) {return chart.level;}
  if (typeof chart.detailLevel === "number") {
    return Math.floor(chart.detailLevel).toString();
  }
  return "?";
};

const normalizeDetailKey = (chart: MusicChartPayload) => {
  if (typeof chart.detailLevel === "number")
    {return chart.detailLevel.toFixed(1);}
  if (chart.level) {return chart.level;}
  return "?";
};

const buildBuckets = (
  musics: MusicRow[],
  scores: SyncScore[],
): LevelBucket[] => {
  const scoreMap = new Map<string, SyncScore>();
  for (const s of scores) {
    const key = `${s.musicId}-${s.chartIndex}`;
    scoreMap.set(key, s);
  }

  const levelMap = new Map<string, Map<string, ChartEntry[]>>();

  for (const music of musics) {
    const charts = music.charts ?? [];
    charts.forEach((chart, idx) => {
      const levelKey = normalizeLevelKey(chart);
      const detailKey = normalizeDetailKey(chart);
      const levelBucket =
        levelMap.get(levelKey) ?? new Map<string, ChartEntry[]>();
      if (!levelMap.has(levelKey)) {levelMap.set(levelKey, levelBucket);}
      const detailBucket = levelBucket.get(detailKey) ?? [];
      if (!levelBucket.has(detailKey)) {levelBucket.set(detailKey, detailBucket);}

      detailBucket.push({
        music,
        chart,
        chartIndex: idx,
        score: scoreMap.get(`${music.id}-${idx}`),
      });
    });
  }

  const buckets: LevelBucket[] = Array.from(levelMap.entries()).map(
    ([levelKey, detailMap]) => ({
      levelKey,
      levelNumeric: parseLevelValue(levelKey),
      details: Array.from(detailMap.entries())
        .map(([detailKey, items]) => ({
          detailKey,
          detailNumeric: parseLevelValue(detailKey),
          items: items.sort(
            (a, b) => (b.score?.rating ?? 0) - (a.score?.rating ?? 0),
          ),
        }))
        .sort(
          (a, b) =>
            (b.detailNumeric ?? -Infinity) - (a.detailNumeric ?? -Infinity),
        ),
    }),
  );

  buckets.sort((a, b) => {
    const numDiff =
      (b.levelNumeric ?? -Infinity) - (a.levelNumeric ?? -Infinity);
    if (numDiff !== 0) {return numDiff;}
    return a.levelKey.localeCompare(b.levelKey);
  });

  return buckets;
};

function useHorizontalDragScroll(itemCount: number) {
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const isDragging = useRef(false);
  const startX = useRef(0);
  const scrollLeftPos = useRef(0);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);

  const updateScrollBounds = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) {
      return;
    }
    setCanScrollLeft(el.scrollLeft > 2);
    setCanScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 2);
  }, []);

  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) {
      return;
    }
    updateScrollBounds();
    const observer = new ResizeObserver(updateScrollBounds);
    observer.observe(el);
    el.addEventListener("scroll", updateScrollBounds, { passive: true });
    return () => {
      observer.disconnect();
      el.removeEventListener("scroll", updateScrollBounds);
    };
  }, [itemCount, updateScrollBounds]);

  const scrollLeft = () => {
    scrollContainerRef.current?.scrollBy({ left: -160, behavior: "smooth" });
  };

  const scrollRight = () => {
    scrollContainerRef.current?.scrollBy({ left: 160, behavior: "smooth" });
  };

  const handleMouseDown = (event: MouseEvent) => {
    if (!scrollContainerRef.current) {
      return;
    }
    isDragging.current = true;
    startX.current = event.pageX - scrollContainerRef.current.offsetLeft;
    scrollLeftPos.current = scrollContainerRef.current.scrollLeft;
    scrollContainerRef.current.style.cursor = "grabbing";
  };

  const handleMouseMove = (event: MouseEvent) => {
    if (!isDragging.current || !scrollContainerRef.current) {
      return;
    }
    event.preventDefault();
    const x = event.pageX - scrollContainerRef.current.offsetLeft;
    const walk = (x - startX.current) * 1.5;
    scrollContainerRef.current.scrollLeft = scrollLeftPos.current - walk;
  };

  const stopDragging = () => {
    isDragging.current = false;
    if (scrollContainerRef.current) {
      scrollContainerRef.current.style.cursor = "grab";
    }
  };

  return {
    scrollContainerRef,
    canScrollLeft,
    canScrollRight,
    scrollLeft,
    scrollRight,
    handleMouseDown,
    handleMouseMove,
    handleMouseUp: stopDragging,
    handleMouseLeave: stopDragging,
  };
}

function buildDetailSections(
  current: LevelBucket | undefined,
  displayFilter: DisplayFilterSettings,
) {
  if (!current) {
    return [];
  }
  return current.details
    .map((detail) => {
      const baseItems = detail.items.filter((entry) =>
        matchesScoreFilter(
          entry.score?.score || entry.score?.dxScore || null,
          displayFilter,
        ),
      );
      if (baseItems.length === 0) {
        return null;
      }
      return {
        detailKey: detail.detailKey,
        sectionKey: `${current.levelKey}-${detail.detailKey}`,
        baseItems,
        rankSummary: summarizeRanks(baseItems),
        statusSummary: summarizeStatuses(baseItems),
      };
    })
    .filter(
      (section): section is NonNullable<typeof section> => section !== null,
    );
}

function isDisplayFilterActive(displayFilter: DisplayFilterSettings) {
  return (
    displayFilter.showFc !== DEFAULT_DISPLAY_FILTER.showFc ||
    displayFilter.showFs !== DEFAULT_DISPLAY_FILTER.showFs ||
    displayFilter.showScore !== DEFAULT_DISPLAY_FILTER.showScore ||
    displayFilter.scoreDisplayMode !== DEFAULT_DISPLAY_FILTER.scoreDisplayMode ||
    displayFilter.scoreDecimals !== DEFAULT_DISPLAY_FILTER.scoreDecimals ||
    displayFilter.scoreMin !== DEFAULT_DISPLAY_FILTER.scoreMin ||
    displayFilter.scoreMax !== DEFAULT_DISPLAY_FILTER.scoreMax
  );
}

type LevelScoresTabProps = {
  musics: MusicRow[];
  scores: SyncScore[];
  lastSyncAt: string | null;
  loading: boolean;
};

export function LevelScoresTab({
  musics,
  scores,
  loading,
}: LevelScoresTabProps) {
  const { token } = useAuth();
  const { musicMap } = useMusic();
  const ratingFloors = useMemo(
    () => getRatingFloors(scores, musicMap),
    [scores, musicMap],
  );
  const [selectedLevel, setSelectedLevel] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  const [exporting, setExporting] = useState(false);
  const [displayFilter, setDisplayFilter] =
    useState<DisplayFilterSettings>(DEFAULT_DISPLAY_FILTER);
  const { pageFilter, sectionFilters, setPageFilter, setSectionFilter } =
    useBadgeScopeFilter();

  // Modal state
  const [modalOpened, setModalOpened] = useState(false);
  const [selectedScore, setSelectedScore] =
    useState<DetailedMusicScoreCardProps | null>(null);

  const handleScoreClick = (entry: ChartEntry) => {
    setSelectedScore(buildScoreDetailFromEntry(entry, ratingFloors));
    setModalOpened(true);
  };

  const filteredMusics = useMemo(() => musics.filter((m) => m.type !== "utage"), [musics]);
  const filteredScores = useMemo(() => scores.filter((s) => s.type !== "utage"), [scores]);

  const buckets = useMemo(
    () => buildBuckets(filteredMusics, filteredScores),
    [filteredMusics, filteredScores],
  );
  const current =
    buckets.find((b) => b.levelKey === selectedLevel) ?? buckets[0];

  const currentAllItems = useMemo(() => {
    if (!current) {return [];}
    return current.details.flatMap((d) => d.items);
  }, [current]);

  const currentFilteredItems = useMemo(() => {
    return currentAllItems.filter((entry) =>
      matchesScoreFilter(
        entry.score?.score || entry.score?.dxScore || null,
        displayFilter,
      ),
    );
  }, [currentAllItems, displayFilter]);

  const currentSummary = useMemo(
    () =>
      currentFilteredItems.length > 0
        ? {
            rankSummary: summarizeRanks(currentFilteredItems),
            statusSummary: summarizeStatuses(currentFilteredItems),
            averageScore: calculateAverageScore(currentFilteredItems),
          }
        : null,
    [currentFilteredItems],
  );

  const detailSections = useMemo(
    () => buildDetailSections(current, displayFilter),
    [current, displayFilter],
  );

  const {
    scrollContainerRef,
    canScrollLeft,
    canScrollRight,
    scrollLeft,
    scrollRight,
    handleMouseDown,
    handleMouseMove,
    handleMouseUp,
    handleMouseLeave,
  } = useHorizontalDragScroll(buckets.length);

  const handleExport = async () => {
    if (!token || !current) {return;}
    setExporting(true);
    try {
      const res = await fetch(
        apiUrl(
          `/me/score-exports/level?level=${encodeURIComponent(current.levelKey)}`,
        ),
        {
          headers: { Authorization: `Bearer ${token}` },
        },
      );
      if (!res.ok) {
        throw new Error(`导出失败 (HTTP ${res.status})`);
      }
      const blob = await res.blob();
      await downloadBlob(blob, `level-${current.levelKey}.png`);
      recordAnalyticsEvent("level_export", {
        level: current.levelKey,
        outcome: "success",
      });
    } catch (err) {
      recordAnalyticsEvent("level_export", {
        level: current.levelKey,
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

  const hasActiveDisplayFilter = isDisplayFilterActive(displayFilter);

  const displayFilterContent = (
    <ScoreDisplayFilterContent
      value={displayFilter}
      onChange={setDisplayFilter}
    />
  );

  return (
    <Stack gap="md">
      <ScoreDetailModal
        opened={modalOpened}
        onClose={() => setModalOpened(false)}
        scoreData={selectedScore}
      />
      <Box>
        <Group justify="space-between" align="center" mb="sm">
          <Title order={4} size="h5">
            按定数查看
          </Title>
          <Group gap="xs">
            <MobileFilterModalButton active={hasActiveDisplayFilter}>
              {displayFilterContent}
            </MobileFilterModalButton>
            <Button
              size="xs"
              variant="default"
              leftSection={<IconDownload size={14} />}
              onClick={handleExport}
              loading={exporting}
              disabled={!token || !current}
            >
              导出图片
            </Button>
          </Group>
        </Group>

        {buckets.length > 0 && (
          <Box className={classes.selectorRow}>
            <ActionIcon
              variant="light"
              color="blue"
              size="md"
              radius="xl"
              onClick={scrollLeft}
              disabled={!canScrollLeft}
              aria-label="向左滚动"
              className={classes.scrollButton}
            >
              <IconChevronLeft size={18} />
            </ActionIcon>
            <Box
              ref={scrollContainerRef}
              onMouseDown={handleMouseDown}
              onMouseMove={handleMouseMove}
              onMouseUp={handleMouseUp}
              onMouseLeave={handleMouseLeave}
              className={classes.scroller}
            >
              <SegmentedControl
                value={current?.levelKey ?? ""}
                onChange={(value) =>
                  startTransition(() => setSelectedLevel(value))
                }
                data={buckets.map((b) => ({
                  value: b.levelKey,
                  label: b.levelKey,
                }))}
                disabled={isPending}
                size="md"
                color="blue"
                className={classes.levelSelector}
              />
            </Box>
            <ActionIcon
              variant="light"
              color="blue"
              size="md"
              radius="xl"
              onClick={scrollRight}
              disabled={!canScrollRight}
              aria-label="向右滚动"
              className={classes.scrollButton}
            >
              <IconChevronRight size={18} />
            </ActionIcon>
          </Box>
        )}
      </Box>

      {current && currentSummary && (
        <ScoreSummaryCard
          rankSummary={currentSummary.rankSummary}
          statusSummary={currentSummary.statusSummary}
          averageScore={currentSummary.averageScore}
          filter={pageFilter}
          onFilterChange={setPageFilter}
        />
      )}

      {current && (
        <DesktopFilterCard>{displayFilterContent}</DesktopFilterCard>
      )}

      <Box
        pos="relative"
        mih={200}
        className={isPending ? "msh-view-pending" : undefined}
      >
        {loading ? (
          <ScoreGridSkeleton sections={2} tilesPerSection={10} tileSize={72} />
        ) : !current ? (
          <Text size="sm" c="dimmed">
            暂无数据
          </Text>
        ) : (
          <Stack key={current.levelKey} gap="lg" className="msh-view-enter">
            {detailSections.map((section, idx) => {
              const sectionFilter = sectionFilters[section.sectionKey] ?? null;
              const effectiveFilter = pageFilter ?? sectionFilter;
              const visibleItems = section.baseItems.filter((entry) =>
                matchesBadgeFilter(entry, effectiveFilter),
              );
              return (
                <Stack key={section.sectionKey} gap="xs">
                  <ScoreSectionSummary
                    title={section.detailKey}
                    rankSummary={section.rankSummary}
                    statusSummary={section.statusSummary}
                    filter={sectionFilter}
                    onFilterChange={(next) =>
                      setSectionFilter(section.sectionKey, next)
                    }
                  />
                  <Group
                    gap="sm"
                    align="stretch"
                    wrap="wrap"
                    style={{ width: "100%" }}
                  >
                    {visibleItems.map((entry) => (
                      <div
                        key={`${entry.music.id}-${entry.chartIndex}`}
                        style={{ cursor: "pointer" }}
                        onClick={() => handleScoreClick(entry)}
                      >
                        <MinimalMusicScoreCard
                          musicId={entry.music.id}
                          chartIndex={entry.chartIndex}
                          type={entry.music.type}
                          score={
                            entry.score?.score || entry.score?.dxScore || null
                          }
                          fs={entry.score?.fs ?? null}
                          fc={entry.score?.fc ?? null}
                          displaySettings={displayFilter}
                        />
                      </div>
                    ))}
                  </Group>
                  {idx < detailSections.length - 1 && (
                    <Divider variant="dashed" mt="md" mb="0" />
                  )}
                </Stack>
              );
            })}
          </Stack>
        )}
      </Box>
    </Stack>
  );
}
