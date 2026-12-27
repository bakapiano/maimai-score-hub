import {
  ActionIcon,
  Alert,
  Badge,
  Box,
  Button,
  Collapse,
  Group,
  Image,
  Loader,
  Modal,
  Pagination,
  Popover,
  ScrollArea,
  SegmentedControl,
  Select,
  Stack,
  Table,
  Text,
  TextInput,
  Title,
  Tooltip,
  UnstyledButton,
} from "@mantine/core";
import { useDebouncedValue, useMediaQuery } from "@mantine/hooks";
import { notifications } from "@mantine/notifications";
import {
  IconAlertCircle,
  IconBookmark,
  IconBookmarkFilled,
  IconCheck,
  IconChevronDown,
  IconChevronUp,
  IconCornerDownLeft,
  IconDownload,
  IconFilter,
  IconRectangle,
  IconSelector,
  IconShare,
  IconSparkles,
  IconTable,
  IconTrash,
  IconX,
} from "@tabler/icons-react";
import {
  decodeScoreViewShareParam,
  encodeScoreViewShareParam,
  SONG_COLLECTION_MAP,
  type SavedScoreView,
  type ScoreViewFilter,
  type ScoreViewSortBy,
  type ScoreViewSortOrder,
  type SharedScoreViewPayload,
} from "@maimai-score-hub/shared";
import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  useTransition,
} from "react";
import { useSearchParams } from "react-router-dom";

import {
  createSavedScoreView,
  deleteSavedScoreView,
  exportCustomViewImage,
  listSavedScoreViews,
  parseScoreViewNaturalLanguage,
  readLocalSavedViews,
  writeLocalSavedViews,
} from "../../api/scoreViews";
import { AppCard } from "../../components/AppCard";
import { DeferredImage } from "../../components/DeferredImage";
import { TableRowsSkeleton } from "../../components/LoadingPlaceholders";
import {
  getCoverUrl,
  renderRank,
  renderScoreStatusIcon,
  type DetailedMusicScoreCardProps,
} from "../../components/MusicScoreCard";
import { ScoreDetailModal } from "../../components/ScoreDetailModal";
import { ScoreSummaryCard } from "../../components/ScoreSummaryBadges";
import {
  calculateAverageScore,
  summarizeRanks,
  summarizeStatuses,
} from "../../components/ScoreSummaryBadges.model";
import { sortVersions } from "../../constants/versions";
import { useAuth } from "../../providers/AuthContext";
import { useMusic } from "../../providers/MusicContext";
import { COVER_TILE_RADIUS } from "../../theme";
import type { SyncScore } from "../../types/syncScore";
import { getAchievementRank } from "../../utils/achievementRank";
import { copyTextToClipboard } from "../../utils/clipboard";
import {
  getRatingFloorByIsNew,
  getRatingFloors,
} from "../../utils/ratingFloors";
import {
  buildScoreSearchIndex,
  ScoreSearchEngine,
} from "../../utils/scoreSearch";
import {
  applyScoreViewFilter,
  buildUnifiedChartRows,
  looksLikeNaturalFilterQuery,
  summarizeScoreViewFilter,
  tryLocalSongFastPath,
  type UnifiedChartRow,
} from "../../utils/scoreViewEngine";
import {
  AllScoresFilterPanel,
  type ColumnToggleOption,
} from "./AllScoresFilterPanel";
import {
  ScoreExportCardGrid,
  type ScoreExportCardEntry,
} from "./Best50ExportStyleView";
import { CustomViewExportModal } from "./CustomViewExportModal";
import { recordAnalyticsEvent } from "../../utils/observability";
import classes from "./AllScoresTab.module.css";

const FALLBACK_COVER =
  "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='48' height='48'><rect width='100%25' height='100%25' fill='%23222931'/><text x='50%25' y='50%25' dominant-baseline='middle' text-anchor='middle' fill='%238a8f98' font-size='10'>Cover</text></svg>";

// Difficulty colors matching original MusicScoreCard & AllScoresTab
const LEVEL_COLORS: Record<number, string> = {
  0: "#6fe163", // Basic
  1: "#f8df3a", // Advanced
  2: "#fc4255", // Expert
  3: "#9a15ff", // Master
  4: "#dc9fff", // Re:Master
  10: "#ff69b4", // Utage
};

const DIFFICULTY_NAMES: Record<number, string> = {
  0: "Basic",
  1: "Advanced",
  2: "Expert",
  3: "Master",
  4: "Re:Master",
  10: "Utage",
};

const FOCUS_SUGGESTIONS: readonly string[] = [
  "白代小鸟游写的14+",
  "辉代14+里没鸟的",
  "13ap且五星的",
  "tpz的dx紫牛奶",
  "川哥+森罗万象",
  "小鸟游+川哥",
];

type AllScoresTabProps = {
  scores: SyncScore[];
  loading: boolean;
  error: string | null;
};

type ChipDescriptor = {
  key: keyof ScoreViewFilter;
  label: string;
  isExclude?: boolean;
};

const GOAL_LABEL: Record<string, string> = {
  clear: "Clear ≥80%",
  jiang: "SSS ≥100%",
  ji: "FC+",
  shen: "AP+",
  wuwu: "FDX+",
};

const SORT_FIELD_LABEL: Record<ScoreViewSortBy, string> = {
  score: "达成率",
  detailLevel: "定数",
  rating: "Rating",
  dxScore: "DX分",
  dxPercent: "DX%",
  dxStars: "DX星",
  playCount: "游玩次数",
  bpm: "BPM",
  title: "曲名",
  totalNotes: "总物量",
  tapCount: "Tap",
  holdCount: "Hold",
  slideCount: "星星",
  touchCount: "触屏",
  breakCount: "绝赞",
};

const EMPTY_FILTER: ScoreViewFilter = {};

type AllScoresDisplayMode = "table" | "cards";
const ALL_SCORES_DISPLAY_MODE_KEY = "score_all_display_mode";

function readInitialDisplayMode(): AllScoresDisplayMode {
  try {
    const cached = localStorage.getItem(ALL_SCORES_DISPLAY_MODE_KEY);
    return cached === "cards" || cached === "table" ? cached : "cards";
  } catch {
    return "cards";
  }
}

function persistDisplayMode(mode: AllScoresDisplayMode) {
  try {
    localStorage.setItem(ALL_SCORES_DISPLAY_MODE_KEY, mode);
  } catch {
    // ignore storage failures
  }
}

function SortableHeader({
  label,
  sortKey,
  currentSortKey,
  sortOrder,
  onSort,
}: {
  label: string;
  sortKey: ScoreViewSortBy;
  currentSortKey: ScoreViewSortBy;
  sortOrder: ScoreViewSortOrder;
  onSort: (key: ScoreViewSortBy) => void;
}) {
  const isActive = currentSortKey === sortKey;
  return (
    <Table.Th
      style={{ cursor: "pointer", userSelect: "none", whiteSpace: "nowrap" }}
      onClick={() => onSort(sortKey)}
    >
      <Group gap={4} wrap="nowrap">
        <Text size="sm" fw={600} style={{ whiteSpace: "nowrap" }}>
          {label}
        </Text>
        {isActive ? (
          sortOrder === "asc" ? (
            <IconChevronUp size={14} />
          ) : (
            <IconChevronDown size={14} />
          )
        ) : (
          <IconSelector size={14} style={{ opacity: 0.4 }} />
        )}
      </Group>
    </Table.Th>
  );
}

type AiQueryCommandBarProps = {
  externalValue: string;
  externalVersion: number;
  parsing: boolean;
  filtersOpen: boolean;
  isFiltered: boolean;
  activeChipCount: number;
  isMobile: boolean;
  searchEngine: ScoreSearchEngine;
  onSubmit: (query: string) => void;
  onSelectSong: (musicId: string, title: string) => void;
  onClear: () => void;
  onToggleFilters: () => void;
};

/**
 * Spotlight / Omnibox Command Bar:
 * - Empty focus: shows compact example chips.
 * - Typing song name / alias / ID: floats local cover+alias autocomplete candidates (0ms direct jump).
 * - Typing natural-language filter / pressing Enter: submits cleanly to AI / fast-path.
 * Keeps draft, debounced candidates, and highlight strictly local -> ZERO parent/table re-renders while typing.
 */
const AiQueryCommandBar = memo(function AiQueryCommandBar({
  externalValue,
  externalVersion,
  parsing,
  filtersOpen,
  isFiltered,
  activeChipCount,
  isMobile,
  searchEngine,
  onSubmit,
  onSelectSong,
  onClear,
  onToggleFilters,
}: AiQueryCommandBarProps) {
  const [draft, setDraft] = useState(externalValue);
  const [focused, setFocused] = useState(false);
  const [dropdownDismissed, setDropdownDismissed] = useState(false);
  const [activeIdx, setActiveIdx] = useState(-1);
  const [debouncedDraft] = useDebouncedValue(draft, 140);

  useEffect(() => {
    setDraft(externalValue);
    setActiveIdx(-1);
  }, [externalValue, externalVersion]);

  const songCandidates = useMemo(() => {
    const q = debouncedDraft.trim();
    if (!q || looksLikeNaturalFilterQuery(q)) {return [];}
    return searchEngine.candidates(q).slice(0, 6);
  }, [debouncedDraft, searchEngine]);

  const showSongDropdown =
    focused && !dropdownDismissed && draft.trim().length > 0 && songCandidates.length > 0;

  useEffect(() => {
    setActiveIdx(-1);
  }, [songCandidates]);

  const handleSubmit = (q: string) => {
    setFocused(false);
    setDropdownDismissed(true);
    setActiveIdx(-1);
    onSubmit(q);
  };

  const handlePickSong = (musicId: string, title: string) => {
    setDraft(title);
    setFocused(false);
    setDropdownDismissed(true);
    setActiveIdx(-1);
    onSelectSong(musicId, title);
  };

  const showExamples = focused && !isFiltered && !draft.trim();

  return (
    <Box>
      <Box
        pos="relative"
        style={{
          display: "flex",
          flexWrap: "nowrap",
          alignItems: "center",
          gap: isMobile ? 6 : 8,
        }}
      >
        {/* Search Box with flush-embedded QrCredentialInput-style submit action; exact 30px height matching Mantine Button size="xs" */}
        <Popover
          opened={showSongDropdown}
          position="bottom-start"
          width="target"
          offset={6}
          withinPortal
          zIndex={300}
          shadow="md"
          radius="md"
          transitionProps={{ duration: 0 }}
        >
          <Popover.Target>
            <Box
              style={{
                flex: 1,
                minWidth: 0,
                display: "flex",
                alignItems: "center",
                height: 30,
                paddingLeft: isMobile ? 8 : 10,
                borderRadius: "var(--mantine-radius-sm)",
                border: `1px solid ${
                  focused
                    ? "var(--mantine-color-blue-filled)"
                    : "var(--mantine-color-default-border)"
                }`,
                backgroundColor: "var(--mantine-color-body)",
                overflow: "hidden",
                transition: "border-color 120ms ease",
              }}
            >
          {isMobile ? (
            <IconSparkles
              size={14}
              style={{
                color: "var(--mantine-color-blue-6)",
                flexShrink: 0,
                marginRight: 6,
              }}
            />
          ) : (
            <Box
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                padding: "2px 6px",
                marginRight: 8,
                borderRadius: 4,
                backgroundColor: "var(--mantine-color-blue-light)",
                color: "var(--mantine-color-blue-light-color)",
                fontSize: 11,
                fontWeight: 600,
                lineHeight: 1.2,
                flexShrink: 0,
                userSelect: "none",
              }}
            >
              <IconSparkles size={12} />
              <span>AI</span>
            </Box>
          )}

          <TextInput
            variant="unstyled"
            size="xs"
            flex={1}
            styles={{
              root: { minWidth: 0 },
              input: {
                minHeight: 28,
                height: 28,
                padding: 0,
                fontSize: 12.5,
              },
            }}
            placeholder={
              isMobile
                ? "搜歌名/别名或自然语言筛选..."
                : "搜曲名/别名/ID，或输入自然语言筛选后回车..."
            }
            maxLength={80}
            value={draft}
            onFocus={() => {
              setFocused(true);
              setDropdownDismissed(false);
            }}
            onBlur={() => setFocused(false)}
            onChange={(e) => {
              setDraft(e.currentTarget.value);
              setDropdownDismissed(false);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) {return;}
              if (e.key === "ArrowDown" && showSongDropdown) {
                e.preventDefault();
                setActiveIdx((prev) =>
                  prev + 1 < songCandidates.length ? prev + 1 : 0,
                );
                return;
              }
              if (e.key === "ArrowUp" && showSongDropdown) {
                e.preventDefault();
                setActiveIdx((prev) => (prev > 0 ? prev - 1 : -1));
                return;
              }
              if (e.key === "Escape" && showSongDropdown) {
                e.preventDefault();
                setDropdownDismissed(true);
                setActiveIdx(-1);
                return;
              }
              if (e.key === "Enter") {
                if (showSongDropdown && activeIdx >= 0 && songCandidates[activeIdx]) {
                  e.preventDefault();
                  const picked = songCandidates[activeIdx];
                  handlePickSong(picked.musicId, picked.title);
                } else {
                  handleSubmit(draft);
                }
              }
            }}
          />

          {draft && (
            <ActionIcon
              size={22}
              variant="subtle"
              color="gray"
              mr={4}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setDraft("");
                setActiveIdx(-1);
                onClear();
              }}
              aria-label="清空"
            >
              <IconX size={13} />
            </ActionIcon>
          )}

          <UnstyledButton
            className={
              isMobile
                ? `${classes.embeddedFilterAction} ${classes.embeddedFilterActionCompact}`
                : classes.embeddedFilterAction
            }
            disabled={parsing}
            onClick={() => handleSubmit(draft)}
            aria-label="筛选"
          >
            {parsing ? (
              <Loader size={13} />
            ) : (
              <IconCornerDownLeft size={14} />
            )}
            {!isMobile && <span>{parsing ? "解析中" : "筛选"}</span>}
              </UnstyledButton>
            </Box>
          </Popover.Target>

          {/* Portaled Local Song / Alias Autocomplete Dropdown (escapes AppCard overflow:hidden & stacking context) */}
          <Popover.Dropdown
            p={6}
            style={{ maxHeight: 330, overflowY: "auto" }}
            onMouseDown={(e) => e.preventDefault()}
          >
            <Stack gap={2}>
              <Group justify="space-between" px={6} py={2}>
                <Text size="11px" c="dimmed" fw={500}>
                  曲目别名直达（点选 0ms 定位）
                </Text>
                {!isMobile && (
                  <Text size="11px" c="dimmed">
                    ↑↓ 选择 · Enter 提交 AI 筛选
                  </Text>
                )}
              </Group>
              {songCandidates.map((candidate, idx) => {
                const isActive = idx === activeIdx;
                return (
                  <UnstyledButton
                    key={candidate.musicId}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      handlePickSong(candidate.musicId, candidate.title);
                    }}
                    onMouseEnter={() => setActiveIdx(idx)}
                    style={{
                      width: "100%",
                      padding: "6px 8px",
                      borderRadius: 7,
                      backgroundColor: isActive
                        ? "var(--mantine-color-blue-light)"
                        : "transparent",
                    }}
                  >
                    <Group gap="sm" wrap="nowrap">
                      <Image
                        src={getCoverUrl(candidate.musicId)}
                        fallbackSrc={FALLBACK_COVER}
                        w={36}
                        h={36}
                        radius={COVER_TILE_RADIUS}
                        fit="cover"
                        flex="0 0 auto"
                      />
                      <Stack gap={1} style={{ minWidth: 0, flex: 1 }}>
                        <Text
                          size="xs"
                          fw={600}
                          c={isActive ? "blue" : undefined}
                          truncate
                        >
                          {candidate.title}
                        </Text>
                        <Group gap={6} wrap="nowrap">
                          <Text size="11px" c="dimmed" truncate>
                            ID {candidate.musicId}
                            {candidate.type
                              ? ` · ${candidate.type.toUpperCase()}`
                              : ""}
                          </Text>
                          {candidate.matchedAlias && (
                            <Text size="11px" c="dimmed" truncate>
                              · 别名：{candidate.matchedAlias}
                            </Text>
                          )}
                        </Group>
                      </Stack>
                    </Group>
                  </UnstyledButton>
                );
              })}
            </Stack>
          </Popover.Dropdown>
        </Popover>

        {/* Separate Outlined Advanced Filter Button: exact standard Mantine size="xs" height & padding */}
        {isMobile ? (
          <Button
            size="xs"
            variant="default"
            onClick={onToggleFilters}
            aria-label="高级筛选"
            px={activeChipCount > 0 ? 9 : 8}
            styles={{
              root: {
                flexShrink: 0,
                borderColor: filtersOpen
                  ? "var(--mantine-color-blue-filled)"
                  : undefined,
                color: filtersOpen
                  ? "var(--mantine-color-blue-6)"
                  : undefined,
              },
            }}
          >
            <Group gap={5} wrap="nowrap" align="center">
              <IconFilter size={14} />
              {activeChipCount > 0 && (
                <Box
                  component="span"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    minWidth: 16,
                    height: 16,
                    padding: "0 4px",
                    borderRadius: 4,
                    backgroundColor: "var(--mantine-color-blue-light)",
                    color: "var(--mantine-color-blue-light-color)",
                    fontSize: 11,
                    fontWeight: 700,
                  }}
                >
                  {activeChipCount}
                </Box>
              )}
            </Group>
          </Button>
        ) : (
          <Button
            size="xs"
            variant="default"
            leftSection={<IconFilter size={14} />}
            rightSection={
              activeChipCount > 0 ? (
                <Box
                  component="span"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    minWidth: 16,
                    height: 16,
                    padding: "0 4px",
                    borderRadius: 4,
                    backgroundColor: "var(--mantine-color-blue-light)",
                    color: "var(--mantine-color-blue-light-color)",
                    fontSize: 11,
                    fontWeight: 700,
                  }}
                >
                  {activeChipCount}
                </Box>
              ) : undefined
            }
            onClick={onToggleFilters}
            styles={{
              root: {
                flexShrink: 0,
                borderColor: filtersOpen
                  ? "var(--mantine-color-blue-filled)"
                  : undefined,
                color: filtersOpen
                  ? "var(--mantine-color-blue-6)"
                  : undefined,
              },
            }}
          >
            高级筛选
          </Button>
        )}
      </Box>

      {/* Smoothly animated focus-only example strip (only when empty & unfiltered) */}
      <Collapse
        in={showExamples}
        transitionDuration={180}
        transitionTimingFunction="cubic-bezier(0.22, 1, 0.36, 1)"
      >
        <Group gap={6} wrap="wrap" align="center" pt={10}>
          <Text size="xs" c="dimmed" mr={2}>
            示例：
          </Text>
          {FOCUS_SUGGESTIONS.map((query) => (
            <UnstyledButton
              key={query}
              onMouseDown={(e) => {
                e.preventDefault();
                setDraft(query);
                handleSubmit(query);
              }}
              style={{
                padding: "3px 9px",
                borderRadius: 6,
                border: "1px solid var(--mantine-color-default-border)",
                backgroundColor: "var(--mantine-color-default-hover)",
                fontSize: 12,
                color: "var(--mantine-color-text)",
              }}
            >
              {query}
            </UnstyledButton>
          ))}
        </Group>
      </Collapse>
    </Box>
  );
});

type ColumnVisibilityState = {
  showCover: boolean;
  showTitle: boolean;
  showCategory: boolean;
  showVersion: boolean;
  showMusicVersion: boolean;
  showDifficulty: boolean;
  showDetailLevel: boolean;
  showDesigner: boolean;
  showScore: boolean;
  showRank: boolean;
  showFc: boolean;
  showFs: boolean;
  showDxScore: boolean;
  showRating: boolean;
  visibleColumnsCount: number;
};

type AllScoresTableSectionProps = {
  pageRows: UnifiedChartRow[];
  totalFilteredCount: number;
  validPage: number;
  totalPages: number;
  pageSize: number;
  loading: boolean;
  isStale: boolean;
  sortBy: ScoreViewSortBy;
  sortOrder: ScoreViewSortOrder;
  columns: ColumnVisibilityState;
  onSort: (col: ScoreViewSortBy) => void;
  onRowClick: (row: UnifiedChartRow) => void;
  onPageChange: (page: number) => void;
  onPageSizeChange: (size: number) => void;
};

/**
 * Memoized original difficulty-tinted table + pagination.
 * Isolates table DOM from filter-panel tab switching, search typing, and modal toggles.
 */
const AllScoresTableSection = memo(function AllScoresTableSection({
  pageRows,
  totalFilteredCount,
  validPage,
  totalPages,
  pageSize,
  loading,
  isStale,
  sortBy,
  sortOrder,
  columns,
  onSort,
  onRowClick,
  onPageChange,
  onPageSizeChange,
}: AllScoresTableSectionProps) {
  const {
    showCover,
    showTitle,
    showCategory,
    showVersion,
    showMusicVersion,
    showDifficulty,
    showDetailLevel,
    showDesigner,
    showScore,
    showRank,
    showFc,
    showFs,
    showDxScore,
    showRating,
    visibleColumnsCount,
  } = columns;

  return (
    <Box
      pos="relative"
      mih={200}
      className={isStale ? "msh-view-pending" : undefined}
    >
      <ScrollArea
        type="always"
        scrollbars="x"
        scrollbarSize={6}
        offsetScrollbars="x"
        styles={{
          scrollbar: { opacity: 1 },
        }}
      >
        <Table highlightOnHover horizontalSpacing={6} verticalSpacing={6}>
          <Table.Thead>
            <Table.Tr>
              {showCover && <Table.Th>封面</Table.Th>}
              {showTitle && (
                <SortableHeader
                  label="曲名"
                  sortKey="title"
                  currentSortKey={sortBy}
                  sortOrder={sortOrder}
                  onSort={onSort}
                />
              )}
              {showCategory && <Table.Th>分类</Table.Th>}
              {showVersion && <Table.Th>谱面类型</Table.Th>}
              {showMusicVersion && <Table.Th>谱面版本</Table.Th>}
              {showDifficulty && (
                <SortableHeader
                  label="难度"
                  sortKey="detailLevel"
                  currentSortKey={sortBy}
                  sortOrder={sortOrder}
                  onSort={onSort}
                />
              )}
              {showDetailLevel && (
                <SortableHeader
                  label="定数"
                  sortKey="detailLevel"
                  currentSortKey={sortBy}
                  sortOrder={sortOrder}
                  onSort={onSort}
                />
              )}
              {showDesigner && <Table.Th>谱师</Table.Th>}
              {showScore && (
                <SortableHeader
                  label="达成率"
                  sortKey="score"
                  currentSortKey={sortBy}
                  sortOrder={sortOrder}
                  onSort={onSort}
                />
              )}
              {showRank && (
                <SortableHeader
                  label="评级"
                  sortKey="score"
                  currentSortKey={sortBy}
                  sortOrder={sortOrder}
                  onSort={onSort}
                />
              )}
              {showFc && <Table.Th>FC</Table.Th>}
              {showFs && <Table.Th>FS</Table.Th>}
              {showDxScore && (
                <SortableHeader
                  label="DX分数"
                  sortKey="dxScore"
                  currentSortKey={sortBy}
                  sortOrder={sortOrder}
                  onSort={onSort}
                />
              )}
              {showRating && (
                <SortableHeader
                  label="Rating"
                  sortKey="rating"
                  currentSortKey={sortBy}
                  sortOrder={sortOrder}
                  onSort={onSort}
                />
              )}
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody key={validPage} className="msh-view-enter">
            {pageRows.map((row) => {
              const difficultyColor = LEVEL_COLORS[row.chartIndex] || "#888";
              const difficultyName =
                DIFFICULTY_NAMES[row.chartIndex] || row.difficulty || "Unknown";
              const detailLevelText =
                row.detailLevel != null ? row.detailLevel.toFixed(1) : "-";
              const rank =
                row.played && row.score != null
                  ? (getAchievementRank(row.score) ?? "D")
                  : null;
              const ratingValue = row.played ? Math.round(row.rating) : "-";

              return (
                <Table.Tr
                  key={row.key}
                  style={{
                    backgroundColor: `${difficultyColor}30`,
                    cursor: row.played ? "pointer" : "default",
                    opacity: row.played ? 1 : 0.72,
                  }}
                  onClick={() => onRowClick(row)}
                >
                  {showCover && (
                    <Table.Td style={{ padding: 4 }}>
                      <DeferredImage
                        src={getCoverUrl(row.musicId)}
                        alt={row.title}
                        h={40}
                        w={40}
                        fit="cover"
                        radius={COVER_TILE_RADIUS}
                        fallbackSrc={FALLBACK_COVER}
                      />
                    </Table.Td>
                  )}

                  {showTitle && (
                    <Table.Td>
                      <Stack gap={0}>
                        <Text fw={600} size="sm" lineClamp={1} title={row.title}>
                          {row.title}
                        </Text>
                        {row.artist && (
                          <Text size="xs" c="dimmed" lineClamp={1}>
                            {row.artist}
                          </Text>
                        )}
                      </Stack>
                    </Table.Td>
                  )}

                  {showCategory && (
                    <Table.Td>
                      <Text size="xs">{row.category || "-"}</Text>
                    </Table.Td>
                  )}

                  {showVersion && (
                    <Table.Td>
                      <Text size="xs" fw={600}>
                        {row.chartType}
                      </Text>
                    </Table.Td>
                  )}

                  {showMusicVersion && (
                    <Table.Td>
                      <Text size="xs">{row.version || "-"}</Text>
                    </Table.Td>
                  )}

                  {showDifficulty && (
                    <Table.Td>
                      <Box
                        style={{
                          display: "inline-block",
                          padding: "2px 8px",
                          borderRadius: 4,
                          backgroundColor: difficultyColor,
                          color: "white",
                          fontWeight: 600,
                          fontSize: 12,
                        }}
                      >
                        {difficultyName}
                      </Box>
                    </Table.Td>
                  )}

                  {showDetailLevel && (
                    <Table.Td>
                      <Group gap={4} wrap="nowrap">
                        <Text size="sm" fw={600}>
                          {row.level || "-"}
                        </Text>
                        <Text size="xs" c="dimmed">
                          ({detailLevelText})
                        </Text>
                      </Group>
                    </Table.Td>
                  )}

                  {showDesigner && (
                    <Table.Td>
                      <Text size="xs" lineClamp={1}>
                        {row.charter || "-"}
                      </Text>
                    </Table.Td>
                  )}

                  {showScore && (
                    <Table.Td>
                      {row.played ? (
                        <Text fw={700} size="sm">
                          {row.scoreText}
                        </Text>
                      ) : (
                        <Badge size="xs" variant="outline" color="gray">
                          未游玩
                        </Badge>
                      )}
                    </Table.Td>
                  )}

                  {showRank && (
                    <Table.Td>
                      {rank && (
                        <Text fw={700} size="sm">
                          {renderRank(rank, { compact: true, stroke: true })}
                        </Text>
                      )}
                    </Table.Td>
                  )}

                  {showFc && (
                    <Table.Td style={{ padding: 4 }}>
                      {row.played && row.rawScore?.fc ? (
                        renderScoreStatusIcon(row.rawScore.fc, { size: 24 })
                      ) : (
                        <Box
                          w={20}
                          h={20}
                          style={{
                            borderRadius: "50%",
                            backgroundColor: "white",
                            border: "1px solid #ccc",
                          }}
                        />
                      )}
                    </Table.Td>
                  )}

                  {showFs && (
                    <Table.Td style={{ padding: 4 }}>
                      {row.played && row.rawScore?.fs ? (
                        renderScoreStatusIcon(row.rawScore.fs, { size: 24 })
                      ) : (
                        <Box
                          w={20}
                          h={20}
                          style={{
                            borderRadius: "50%",
                            backgroundColor: "white",
                            border: "1px solid #ccc",
                          }}
                        />
                      )}
                    </Table.Td>
                  )}

                  {showDxScore && (
                    <Table.Td>
                      <Text size="sm" fw={600}>
                        {row.played ? row.rawScore?.dxScore || "-" : "-"}
                      </Text>
                    </Table.Td>
                  )}

                  {showRating && (
                    <Table.Td>
                      <Text fw={700} size="sm">
                        {ratingValue}
                      </Text>
                    </Table.Td>
                  )}
                </Table.Tr>
              );
            })}
            {totalFilteredCount === 0 && !loading && (
              <Table.Tr>
                <Table.Td colSpan={visibleColumnsCount}>
                  <Text c="dimmed" ta="center" py="md">
                    暂无成绩数据。
                  </Text>
                </Table.Td>
              </Table.Tr>
            )}
            {loading && (
              <TableRowsSkeleton rows={6} colSpan={visibleColumnsCount} />
            )}
          </Table.Tbody>
        </Table>
      </ScrollArea>

      {/* Original Pagination Footer */}
      <Group justify="space-between" py="sm" align="center" wrap="wrap" gap="sm">
        <Text size="sm" c="dimmed">
          {totalFilteredCount > 0 ? (validPage - 1) * pageSize + 1 : 0} -{" "}
          {Math.min(validPage * pageSize, totalFilteredCount)} / {totalFilteredCount}
        </Text>
        <Group gap="sm" align="center" wrap="wrap">
          <Pagination
            total={totalPages}
            value={validPage}
            onChange={onPageChange}
            size="sm"
            radius="md"
            disabled={loading || totalFilteredCount === 0}
          />
          <Group gap={6} align="center" wrap="nowrap">
            <Text size="sm" c="dimmed">
              每页
            </Text>
            <Select
              size="xs"
              value={String(pageSize)}
              onChange={(value) => onPageSizeChange(Number(value ?? "24"))}
              data={[
                { value: "12", label: "12" },
                { value: "24", label: "24" },
                { value: "60", label: "60" },
                { value: "120", label: "120" },
              ]}
              styles={{ input: { width: 72 } }}
            />
          </Group>
        </Group>
      </Group>
    </Box>
  );
});

type AllScoresCardSectionProps = {
  pageRows: UnifiedChartRow[];
  totalFilteredCount: number;
  validPage: number;
  totalPages: number;
  pageSize: number;
  loading: boolean;
  isStale: boolean;
  onRowClick: (row: UnifiedChartRow) => void;
  onPageChange: (page: number) => void;
  onPageSizeChange: (size: number) => void;
};

/**
 * Memoized B50-style horizontal score cards grid + matching pagination footer.
 */
const AllScoresCardSection = memo(function AllScoresCardSection({
  pageRows,
  totalFilteredCount,
  validPage,
  totalPages,
  pageSize,
  loading,
  isStale,
  onRowClick,
  onPageChange,
  onPageSizeChange,
}: AllScoresCardSectionProps) {
  const cardItems = useMemo<ScoreExportCardEntry[]>(
    () =>
      pageRows.map((row) => ({
        key: row.key,
        musicId: row.musicId,
        chartIndex: row.chartIndex,
        type: row.chartType.toLowerCase(),
        scoreText: row.played ? row.scoreText : null,
        dxScoreText:
          row.played && row.dxScore > 0
            ? row.maxDxScore > 0
              ? `${row.dxScore}/${row.maxDxScore}`
              : String(row.dxScore)
            : null,
        dxStar: row.played ? row.dxStars : null,
        rating: row.played ? row.rating : null,
        fc: row.played ? (row.rawScore?.fc ?? null) : null,
        fs: row.played ? (row.rawScore?.fs ?? null) : null,
        title: row.title,
        detailLevelText:
          row.detailLevel != null
            ? row.detailLevel.toFixed(1)
            : (row.level ?? "?"),
        played: row.played,
      })),
    [pageRows],
  );

  const handleCardClick = useCallback(
    (_item: ScoreExportCardEntry, idx: number) => {
      const row = pageRows[idx];
      if (row) {onRowClick(row);}
    },
    [pageRows, onRowClick],
  );

  return (
    <Box
      pos="relative"
      mih={200}
      className={isStale ? "msh-view-pending" : undefined}
    >
      {totalFilteredCount > 0 ? (
        <Box key={validPage} className="msh-view-enter">
          <ScoreExportCardGrid
            items={cardItems}
            eagerCount={12}
            onItemClick={handleCardClick}
          />
        </Box>
      ) : !loading ? (
        <Text c="dimmed" ta="center" py="xl">
          暂无成绩数据。
        </Text>
      ) : null}

      <Group justify="space-between" py="sm" align="center" wrap="wrap" gap="sm">
        <Text size="sm" c="dimmed">
          {totalFilteredCount > 0 ? (validPage - 1) * pageSize + 1 : 0} -{" "}
          {Math.min(validPage * pageSize, totalFilteredCount)} / {totalFilteredCount}
        </Text>
        <Group gap="sm" align="center" wrap="wrap">
          <Pagination
            total={totalPages}
            value={validPage}
            onChange={onPageChange}
            size="sm"
            radius="md"
            disabled={loading || totalFilteredCount === 0}
          />
          <Group gap={6} align="center" wrap="nowrap">
            <Text size="sm" c="dimmed">
              每页
            </Text>
            <Select
              size="xs"
              value={String(pageSize)}
              onChange={(value) => onPageSizeChange(Number(value ?? "24"))}
              data={[
                { value: "12", label: "12" },
                { value: "24", label: "24" },
                { value: "60", label: "60" },
                { value: "120", label: "120" },
              ]}
              styles={{ input: { width: 72 } }}
            />
          </Group>
        </Group>
      </Group>
    </Box>
  );
});

export function AllScoresTab({ scores, loading, error }: AllScoresTabProps) {
  const { token, offline } = useAuth();
  const { musics, musicMap, aliasMap, chartMap, ensureAliasesLoaded } = useMusic();
  const [searchParams, setSearchParams] = useSearchParams();
  const [isPending, startTransition] = useTransition();
  const isMobile = useMediaQuery("(max-width: 47.99em)");

  useEffect(() => {
    void ensureAliasesLoaded();
  }, [ensureAliasesLoaded]);

  // Search / AI state
  const [submittedQuery, setSubmittedQuery] = useState("");
  const [querySyncVersion, setQuerySyncVersion] = useState(0);
  const [activeFilter, setActiveFilter] = useState<ScoreViewFilter | null>(null);
  const [activeViewId, setActiveViewId] = useState<string | null>(null);
  const [parsing, setParsing] = useState(false);
  const [parseMeta, setParseMeta] = useState<string | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);

  const syncQueryInput = useCallback((nextText: string) => {
    setSubmittedQuery(nextText);
    setQuerySyncVersion((v) => v + 1);
  }, []);

  // Sorting & Pagination (multiples of lcm(2, 3, 4) = 12 so 2/3/4-col card rows align cleanly)
  const [sortBy, setSortBy] = useState<ScoreViewSortBy>("rating");
  const [sortOrder, setSortOrder] = useState<ScoreViewSortOrder>("desc");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(24);

  // Original column visibility toggles & defaults
  const [showCover, setShowCover] = useState(true);
  const [showTitle, setShowTitle] = useState(true);
  const [showCategory, setShowCategory] = useState(false);
  const [showVersion, setShowVersion] = useState(false);
  const [showMusicVersion, setShowMusicVersion] = useState(false);
  const [showDifficulty, setShowDifficulty] = useState(true);
  const [showDetailLevel, setShowDetailLevel] = useState(true);
  const [showDesigner, setShowDesigner] = useState(false);
  const [showScore, setShowScore] = useState(true);
  const [showRank, setShowRank] = useState(true);
  const [showFc, setShowFc] = useState(true);
  const [showFs, setShowFs] = useState(true);
  const [showDxScore, setShowDxScore] = useState(false);
  const [showRating, setShowRating] = useState(true);

  const visibleColumnsCount = [
    showCover,
    showTitle,
    showCategory,
    showVersion,
    showMusicVersion,
    showDifficulty,
    showDetailLevel,
    showDesigner,
    showScore,
    showRank,
    showFc,
    showFs,
    showDxScore,
    showRating,
  ].filter(Boolean).length;
  const canHideColumn = visibleColumnsCount > 1;

  // Saved & shared views + view mode (table vs B50 cards)
  const [displayMode, setDisplayMode] = useState<AllScoresDisplayMode>(
    readInitialDisplayMode,
  );
  const [savedViews, setSavedViews] = useState<SavedScoreView[]>(() =>
    readLocalSavedViews(),
  );
  const [sharedIncoming, setSharedIncoming] =
    useState<SharedScoreViewPayload | null>(null);
  const [viewMenuOpen, setViewMenuOpen] = useState(false);
  const [savePopoverOpen, setSavePopoverOpen] = useState(false);
  const [saveNameDraft, setSaveNameDraft] = useState("");
  const [savingView, setSavingView] = useState(false);
  const [shareCopied, setShareCopied] = useState(false);
  const shareCopiedTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (shareCopiedTimerRef.current != null) {
        window.clearTimeout(shareCopiedTimerRef.current);
      }
    };
  }, []);

  const handleDisplayModeChange = useCallback((next: AllScoresDisplayMode) => {
    setDisplayMode(next);
    persistDisplayMode(next);
  }, []);

  // Export modal & detail modal
  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [detailCard, setDetailCard] =
    useState<DetailedMusicScoreCardProps | null>(null);

  // Load cloud saved views when online & authenticated
  useEffect(() => {
    if (!token || offline) {return;}
    let alive = true;
    void listSavedScoreViews(token)
      .then((views) => {
        if (alive) {setSavedViews(views);}
      })
      .catch(() => {
        // Fallback silently to local cache
      });
    return () => {
      alive = false;
    };
  }, [token, offline]);

  // Hydrate incoming shared view from ?view=<base64url>
  const rawViewParam = searchParams.get("view");
  useEffect(() => {
    if (!rawViewParam) {return;}
    const decoded = decodeScoreViewShareParam(rawViewParam);
    if (!decoded) {return;}
    setSharedIncoming(decoded);
    setActiveFilter(decoded.filter);
    setActiveViewId(null);
    syncQueryInput(decoded.query ?? decoded.title);
    setSortBy(
      decoded.filter.sortBy ??
        (decoded.filter.played === false ? "detailLevel" : "rating"),
    );
    setSortOrder(decoded.filter.sortOrder ?? "desc");
    setParseMeta(`来自好友分享`);
    setParseError(null);
    setPage(1);
  }, [rawViewParam, syncQueryInput]);

  // Precompute unified chart rows (catalog + user scores)
  const unifiedRows = useMemo(
    () => buildUnifiedChartRows(musics, scores),
    [musics, scores],
  );

  // Search engine with aliases
  const searchEngine = useMemo(() => {
    const sources = musics.map((m) => ({
      musicId: String(m.id),
      title: m.title,
      type: m.type,
      aliases: aliasMap.get(String(m.id)) ?? [],
    }));
    return new ScoreSearchEngine(buildScoreSearchIndex(sources));
  }, [musics, aliasMap]);

  const filterCatalogOptions = useMemo(() => {
    const categories = new Set<string>();
    const versions = new Set<string>();
    const artists = new Set<string>();
    const charters = new Set<string>();
    for (const m of musics) {
      if (m.category) {categories.add(m.category);}
      if (m.version) {versions.add(m.version);}
      if (m.artist && m.artist.trim() && m.artist.trim() !== "-") {
        artists.add(m.artist.trim());
      }
      if (Array.isArray(m.charts)) {
        for (const c of m.charts) {
          const ch = c?.charter?.trim();
          if (ch && ch !== "-") {charters.add(ch);}
        }
      }
    }
    return {
      categories: Array.from(categories).sort(),
      versions: sortVersions(Array.from(versions)),
      artists: Array.from(artists).sort((a, b) => a.localeCompare(b)),
      charters: Array.from(charters).sort((a, b) => a.localeCompare(b)),
    };
  }, [musics]);

  const ratingFloors = useMemo(
    () => getRatingFloors(scores, musicMap),
    [scores, musicMap],
  );

  // Defer heavy 6000-row filtering & table re-rendering so pill clicks / inputs stay 0ms crisp!
  const deferredFilter = useDeferredValue(activeFilter);
  const deferredSortBy = useDeferredValue(sortBy);
  const deferredSortOrder = useDeferredValue(sortOrder);
  const isFilterStale =
    isPending ||
    deferredFilter !== activeFilter ||
    deferredSortBy !== sortBy ||
    deferredSortOrder !== sortOrder;

  // Evaluate filter deterministically (default includes unplayed unless filter.played === true)
  const evaluation = useMemo(
    () =>
      applyScoreViewFilter(unifiedRows, deferredFilter, {
        searchEngine,
        uiIncludeUnplayed: true,
        sortBy: deferredSortBy,
        sortOrder: deferredSortOrder,
      }),
    [unifiedRows, deferredFilter, searchEngine, deferredSortBy, deferredSortOrder],
  );

  const filteredRows = evaluation.rows;

  // Summary badges
  const summaryStats = useMemo(() => {
    const entries = filteredRows.map((r) => ({ score: r.rawScore }));
    return {
      rankSummary: summarizeRanks(entries),
      statusSummary: summarizeStatuses(entries),
      averageScore: calculateAverageScore(entries),
    };
  }, [filteredRows]);

  const totalPages = Math.max(1, Math.ceil(filteredRows.length / pageSize));
  const validPage = Math.min(page, totalPages);
  const pageRows = useMemo(
    () => filteredRows.slice((validPage - 1) * pageSize, validPage * pageSize),
    [filteredRows, validPage, pageSize],
  );

  const applyFilterState = useCallback(
    (
      next: ScoreViewFilter | null,
      meta?: {
        title?: string;
        queryText?: string | null;
        sourceLabel?: string;
        viewId?: string | null;
      },
    ) => {
      startTransition(() => {
        setActiveFilter(next);
        setActiveViewId(meta?.viewId ?? null);
        if (meta?.queryText !== undefined) {
          syncQueryInput(meta.queryText ?? "");
        }
        if (next?.sortBy) {
          setSortBy(next.sortBy);
          setSortOrder(next.sortOrder ?? "desc");
        } else if (next?.played === false) {
          setSortBy("detailLevel");
          setSortOrder(next.sortOrder ?? "desc");
        } else if (next?.sortOrder) {
          setSortOrder(next.sortOrder);
        }
        setParseMeta(meta?.sourceLabel ?? null);
        setParseError(null);
        setPage(1);
      });
    },
    [syncQueryInput],
  );

  const handleRunQuery = useCallback(
    async (explicitQuery?: string) => {
      const q = (explicitQuery ?? submittedQuery).trim();
      if (!q) {
        applyFilterState(null, { queryText: "", viewId: null });
        return;
      }
      syncQueryInput(q);
      setParseError(null);

      // 0ms local alias / fuzzy fast path for pure single-song searches
      const fast = tryLocalSongFastPath(q, searchEngine);
      if (fast) {
        recordAnalyticsEvent("all_quick_search", { kind: "local_fast" });
        applyFilterState(fast.filter, {
          sourceLabel: `本地直达 · 0ms`,
          viewId: null,
        });
        return;
      }

      if (!token || offline) {
        setParseError("离线模式下无法调用 AI 解析，请展开高级筛选或输入纯歌名/别名搜索");
        return;
      }

      setParsing(true);
      try {
        const res = await parseScoreViewNaturalLanguage(token, q);
        if (res.filter.unsupported) {
          recordAnalyticsEvent("all_ai_parse", { outcome: "unsupported" });
          setParseError("未识别为舞萌成绩筛选条件，请换个说法或展开高级筛选");
          return;
        }
        recordAnalyticsEvent("all_ai_parse", { outcome: "success" });
        const sourceText =
          res.source === "cache"
            ? "缓存"
            : res.source === "bailian_fallback"
              ? "云端兜底"
              : "AI 解析";
        applyFilterState(res.filter, {
          sourceLabel: `${sourceText} ${res.elapsedMs}ms`,
          viewId: null,
        });
      } catch (err) {
        recordAnalyticsEvent("all_ai_parse", { outcome: "failed" });
        setParseError(
          err instanceof Error ? err.message : "AI 解析失败，请稍后再试",
        );
      } finally {
        setParsing(false);
      }
    },
    [submittedQuery, searchEngine, token, offline, applyFilterState, syncQueryInput],
  );

  const clearAllFilters = useCallback(() => {
    setActiveFilter(null);
    setActiveViewId(null);
    syncQueryInput("");
    setParseMeta(null);
    setParseError(null);
    setSharedIncoming(null);
    setSortBy("rating");
    setSortOrder("desc");
    setPage(1);
    if (searchParams.has("view")) {
      const next = new URLSearchParams(searchParams);
      next.delete("view");
      setSearchParams(next, { replace: true });
    }
  }, [searchParams, setSearchParams, syncQueryInput]);

  const handleSubmitFromBar = useCallback(
    (q: string) => {
      void handleRunQuery(q);
    },
    [handleRunQuery],
  );

  const handleSelectSongFromBar = useCallback(
    (musicId: string, title: string) => {
      recordAnalyticsEvent("all_quick_search", { kind: "dropdown" });
      applyFilterState(
        {
          viewTitle: title.slice(0, 20),
          unsupported: false,
          songQueries: [musicId],
          sortBy: "detailLevel",
          sortOrder: "desc",
        },
        {
          title,
          queryText: title,
          sourceLabel: "曲目直达 · 0ms",
          viewId: null,
        },
      );
    },
    [applyFilterState],
  );

  const handleToggleFilters = useCallback(() => {
    setFiltersOpen((v) => !v);
  }, []);

  const handleCloseFilters = useCallback(() => {
    setFiltersOpen(false);
  }, []);

  const handleManualFilterChange = useCallback((next: ScoreViewFilter) => {
    const hasKeys = Object.keys(next).some(
      (k) => k !== "viewTitle" && k !== "unsupported",
    );
    if (hasKeys) {
      recordAnalyticsEvent("all_manual_filter");
    }
    setActiveFilter(hasKeys ? next : null);
    setActiveViewId(null);
    setPage(1);
  }, []);

  const handleRemoveChip = useCallback((key: keyof ScoreViewFilter) => {
    setActiveFilter((prev) => {
      if (!prev) {return null;}
      const next = { ...prev };
      delete next[key];
      if (key === "sortBy") {delete next.sortOrder;}
      const meaningfulKeys = Object.keys(next).filter(
        (k) => k !== "viewTitle" && k !== "unsupported",
      );
      return meaningfulKeys.length > 0 ? next : null;
    });
    if (key === "sortBy") {
      setSortBy("rating");
      setSortOrder("desc");
    }
    setActiveViewId(null);
    setPage(1);
  }, []);

  const handleSortHeader = useCallback(
    (col: ScoreViewSortBy) => {
      if (sortBy === col) {
        setSortOrder((prev) => (prev === "desc" ? "asc" : "desc"));
      } else {
        setSortBy(col);
        setSortOrder("desc");
      }
      setPage(1);
    },
    [sortBy],
  );

  // Build clean restrained Filter Chips (Option A: uniform light blue, subtle red only for exclusions)
  const chips = useMemo<ChipDescriptor[]>(() => {
    if (!activeFilter || activeFilter.unsupported) {return [];}
    const list: ChipDescriptor[] = [];
    const f = activeFilter;
    if (f.plate) {
      const st =
        f.plate.remaining === true
          ? "剩余"
          : f.plate.remaining === false
            ? "已完成"
            : "全范围";
      const diffScope = f.plate.confirmOnly
        ? f.plate.difficulties.includes("Re:Master")
          ? "仅紫+白"
          : "仅紫谱"
        : f.plate.difficulties.includes("Re:Master")
          ? "绿~白"
          : "绿~紫";
      list.push({
        key: "plate",
        label: `牌子: ${f.plate.name} (${st} · ${diffScope} · ${GOAL_LABEL[f.plate.goal] ?? f.plate.goal})`,
      });
    }
    if (f.collections?.length) {
      list.push({
        key: "collections",
        label: `曲群: ${f.collections.map((id) => SONG_COLLECTION_MAP.get(id)?.name ?? id).join(" / ")}`,
      });
    }
    if (f.songQueries?.length) {
      const txt = evaluation.resolvedSongs.length
        ? evaluation.resolvedSongs
            .map((r) => {
              const uniqueTitles = Array.from(new Set(r.titles));
              const hit = uniqueTitles.length
                ? uniqueTitles.length <= 2
                  ? uniqueTitles.join("/")
                  : `${uniqueTitles[0]} 等${uniqueTitles.length}首`
                : "未命中";
              return `${r.query}→${hit}${r.difficulty ? `[${r.difficulty}]` : ""}`;
            })
            .join("; ")
        : f.songQueries.join(", ");
      list.push({ key: "songQueries", label: `曲目: ${txt}` });
    }
    if (f.played === false) {list.push({ key: "played", label: "仅未游玩" });}
    else if (f.played === true) {list.push({ key: "played", label: "仅已游玩" });}
    if (f.levels?.length) {list.push({ key: "levels", label: `等级: ${f.levels.join(", ")}` });}
    if (f.levelMin) {list.push({ key: "levelMin", label: `等级 ≥ ${f.levelMin}` });}
    if (f.levelMax) {list.push({ key: "levelMax", label: `等级 ≤ ${f.levelMax}` });}
    if (f.detailLevelMin != null) {list.push({ key: "detailLevelMin", label: `定数 ≥ ${f.detailLevelMin}` });}
    if (f.detailLevelMax != null) {list.push({ key: "detailLevelMax", label: `定数 ≤ ${f.detailLevelMax}` });}
    if (f.difficulties?.length) {list.push({ key: "difficulties", label: `难度: ${f.difficulties.join(", ")}` });}
    if (f.excludeDifficulties?.length) {
      list.push({ key: "excludeDifficulties", label: `排除难度: ${f.excludeDifficulties.join(", ")}`, isExclude: true });
    }
    if (f.chartTypes?.length) {list.push({ key: "chartTypes", label: `谱型: ${f.chartTypes.join(", ")}` });}
    if (f.categories?.length) {list.push({ key: "categories", label: `分类: ${f.categories.join(", ")}` });}
    if (f.excludeCategories?.length) {
      list.push({ key: "excludeCategories", label: `排除分类: ${f.excludeCategories.join(", ")}`, isExclude: true });
    }
    if (f.musicVersions?.length) {
      list.push({
        key: "musicVersions",
        label: `版本: ${f.musicVersions.length > 4 ? `${f.musicVersions.length} 代` : f.musicVersions.join(", ")}`,
      });
    }
    if (f.excludeMusicVersions?.length) {
      list.push({
        key: "excludeMusicVersions",
        label: `排除版本: ${f.excludeMusicVersions.length > 4 ? `${f.excludeMusicVersions.length} 代` : f.excludeMusicVersions.join(", ")}`,
        isExclude: true,
      });
    }
    if (f.scoreMin != null) {list.push({ key: "scoreMin", label: `达成率 ≥ ${f.scoreMin}%` });}
    if (f.scoreMax != null) {list.push({ key: "scoreMax", label: `达成率 ≤ ${f.scoreMax}%` });}
    if (f.scoreMaxExclusive != null) {list.push({ key: "scoreMaxExclusive", label: `达成率 < ${f.scoreMaxExclusive}%` });}
    if (f.dxStarsMin != null) {list.push({ key: "dxStarsMin", label: `DX星 ≥ ★${f.dxStarsMin}` });}
    if (f.dxStarsMax != null) {list.push({ key: "dxStarsMax", label: `DX星 ≤ ★${f.dxStarsMax}` });}
    if (f.dxPercentMin != null) {list.push({ key: "dxPercentMin", label: `DX% ≥ ${f.dxPercentMin}%` });}
    if (f.dxPercentMax != null) {list.push({ key: "dxPercentMax", label: `DX% ≤ ${f.dxPercentMax}%` });}
    if (f.fcIn?.length) {list.push({ key: "fcIn", label: `FC: ${f.fcIn.join("/")}` });}
    if (f.fcNotIn?.length) {list.push({ key: "fcNotIn", label: `排除 FC: ${f.fcNotIn.join("/")}`, isExclude: true });}
    if (f.fsIn?.length) {list.push({ key: "fsIn", label: `FS: ${f.fsIn.join("/")}` });}
    if (f.fsNotIn?.length) {list.push({ key: "fsNotIn", label: `排除 FS: ${f.fsNotIn.join("/")}`, isExclude: true });}
    if (typeof f.isNew === "boolean") {list.push({ key: "isNew", label: f.isNew ? "仅新歌 (B15)" : "仅旧歌 (B35)" });}
    if (f.charterQueries?.length) {
      const sep = f.charterMatchMode === "all" ? " + " : " / ";
      const txt = evaluation.resolvedCharters.length
        ? evaluation.resolvedCharters
            .map((rc) => (rc.canonical && rc.canonical !== rc.query ? `${rc.query}→${rc.canonical}` : rc.query))
            .join(sep)
        : f.charterQueries.join(sep);
      list.push({ key: "charterQueries", label: `谱师: ${txt}` });
    }
    if (f.excludeCharterQueries?.length) {
      list.push({ key: "excludeCharterQueries", label: `排除谱师: ${f.excludeCharterQueries.join(" / ")}`, isExclude: true });
    }
    if (typeof f.charterCollab === "boolean") {
      list.push({ key: "charterCollab", label: f.charterCollab ? "仅合作谱" : "仅独写谱" });
    }
    if (f.artistQuery) {
      const ra = evaluation.resolvedArtist;
      const artistLabel =
        ra?.canonical && ra.canonical !== ra.query
          ? `${ra.query}→${ra.canonical}`
          : f.artistQuery;
      list.push({ key: "artistQuery", label: `曲师: ${artistLabel}` });
    }
    if (f.bpmMin != null) {list.push({ key: "bpmMin", label: `BPM ≥ ${f.bpmMin}` });}
    if (f.bpmMax != null) {list.push({ key: "bpmMax", label: `BPM ≤ ${f.bpmMax}` });}
    if (f.playCountMin != null) {list.push({ key: "playCountMin", label: `游玩 ≥ ${f.playCountMin}` });}
    if (f.playCountMax != null) {list.push({ key: "playCountMax", label: `游玩 ≤ ${f.playCountMax}` });}
    if (f.totalNotesMin != null) {list.push({ key: "totalNotesMin", label: `物量 ≥ ${f.totalNotesMin}` });}
    if (f.totalNotesMax != null) {list.push({ key: "totalNotesMax", label: `物量 ≤ ${f.totalNotesMax}` });}
    if (f.slideCountMin != null) {list.push({ key: "slideCountMin", label: `星星 ≥ ${f.slideCountMin}` });}
    if (f.breakCountMin != null) {list.push({ key: "breakCountMin", label: `绝赞 ≥ ${f.breakCountMin}` });}
    if (f.touchCountMin != null) {list.push({ key: "touchCountMin", label: `触屏 ≥ ${f.touchCountMin}` });}
    if (f.holdCountMin != null) {list.push({ key: "holdCountMin", label: `长条 ≥ ${f.holdCountMin}` });}
    if (f.sortBy) {
      const orderText = f.sortOrder === "asc" ? "升序" : "降序";
      list.push({
        key: "sortBy",
        label: `排序: ${SORT_FIELD_LABEL[f.sortBy] ?? f.sortBy} ${orderText}`,
      });
    }
    if (f.limit) {list.push({ key: "limit", label: `Top ${f.limit}` });}
    return list;
  }, [
    activeFilter,
    evaluation.resolvedSongs,
    evaluation.resolvedCharters,
    evaluation.resolvedArtist,
  ]);

  const isFiltered = chips.length > 0 || Boolean(parseMeta);
  const activeSavedView = useMemo(
    () => (activeViewId ? savedViews.find((v) => v.id === activeViewId) ?? null : null),
    [activeViewId, savedViews],
  );
  const currentViewTitle =
    activeSavedView?.name ||
    activeFilter?.viewTitle ||
    submittedQuery.trim() ||
    "全部成绩";

  // Save / Pin / Delete / Share / Export handlers
  const openSavePopover = () => {
    setSaveNameDraft(
      activeFilter?.viewTitle || submittedQuery.trim() || "自定义视图",
    );
    setViewMenuOpen(false);
    setSavePopoverOpen(true);
  };

  const handleSaveView = async (name: string) => {
    const trimmed = name.trim();
    if (!trimmed) {return;}
    const filterToSave: ScoreViewFilter = {
      ...(activeFilter ?? { viewTitle: trimmed }),
      viewTitle: trimmed.slice(0, 20),
      sortBy,
      sortOrder,
    };
    setSavingView(true);
    try {
      if (token && !offline) {
        const created = await createSavedScoreView(token, {
          name: trimmed,
          queryText: submittedQuery.trim() || null,
          filter: filterToSave,
        });
        const next = [created, ...savedViews];
        setSavedViews(next);
        setActiveViewId(created.id);
        writeLocalSavedViews(next);
      } else {
        const now = new Date().toISOString();
        const localView: SavedScoreView = {
          id: `local-${Date.now()}`,
          name: trimmed,
          queryText: submittedQuery.trim() || null,
          filter: filterToSave,
          pinned: false,
          sortOrder: savedViews.length,
          createdAt: now,
          updatedAt: now,
        };
        const next = [localView, ...savedViews];
        setSavedViews(next);
        setActiveViewId(localView.id);
        writeLocalSavedViews(next);
      }
      recordAnalyticsEvent("all_view_save");
      setSharedIncoming(null);
      setSavePopoverOpen(false);
      notifications.show({
        color: "teal",
        title: "已保存视图",
        message: `「${trimmed}」已保存到我的视图`,
      });
    } catch (err) {
      notifications.show({
        color: "red",
        title: "保存失败",
        message: err instanceof Error ? err.message : "请稍后再试",
      });
    } finally {
      setSavingView(false);
    }
  };

  const handleDeleteView = async (view: SavedScoreView) => {
    try {
      if (token && !offline && !view.id.startsWith("local-")) {
        await deleteSavedScoreView(token, view.id);
      }
      const next = savedViews.filter((v) => v.id !== view.id);
      setSavedViews(next);
      if (activeViewId === view.id) {setActiveViewId(null);}
      writeLocalSavedViews(next);
    } catch (err) {
      notifications.show({
        color: "red",
        title: "删除失败",
        message: err instanceof Error ? err.message : "请稍后再试",
      });
    }
  };

  const shareFilterAsLink = async (
    filterPayload: ScoreViewFilter,
    titleText: string,
    queryText?: string | null,
    inlineFeedback = false,
  ) => {
    const encoded = encodeScoreViewShareParam({
      v: 1,
      title: titleText.slice(0, 40),
      ...(queryText?.trim() ? { query: queryText.trim().slice(0, 80) } : {}),
      filter: filterPayload,
    });
    const url = `${window.location.origin}/app/scores?tab=all&view=${encoded}`;
    const ok = await copyTextToClipboard(url);
    if (ok && inlineFeedback) {
      setShareCopied(true);
      if (shareCopiedTimerRef.current != null) {
        window.clearTimeout(shareCopiedTimerRef.current);
      }
      shareCopiedTimerRef.current = window.setTimeout(() => {
        shareCopiedTimerRef.current = null;
        setShareCopied(false);
      }, 1800);
    }
    notifications.show({
      color: ok ? "teal" : "yellow",
      title: ok ? "分享链接已复制" : "请手动复制分享链接",
      message: ok
        ? "已复制到剪贴板，发给好友即可按这套筛选条件查看 TA 自己的成绩"
        : url,
    });
  };

  const handleShareViewLink = async () => {
    recordAnalyticsEvent("all_view_share");
    const filterToShare: ScoreViewFilter = {
      ...(activeFilter ?? { viewTitle: "自定义视图" }),
      sortBy,
      sortOrder,
    };
    const title =
      activeSavedView?.name ||
      filterToShare.viewTitle ||
      submittedQuery.trim() ||
      "自定义成绩视图";
    await shareFilterAsLink(filterToShare, title, submittedQuery, true);
  };

  const handleExportCustomView = async (opts: {
    viewTitle: string;
    maxItems: number;
    format: "jpeg" | "png";
  }) => {
    if (!token || offline) {
      notifications.show({
        color: "yellow",
        title: "离线不可导出",
        message: "请在线登录后导出图片",
      });
      return;
    }
    setExporting(true);
    try {
      const items = filteredRows.slice(0, opts.maxItems).map((r) => ({
        musicId: r.musicId,
        chartIndex: r.chartIndex,
      }));
      await exportCustomViewImage(token, {
        viewTitle: opts.viewTitle,
        filterSummary: summarizeScoreViewFilter(activeFilter) || undefined,
        items,
        totalMatched: evaluation.totalBeforeLimit,
        format: opts.format,
      });
      recordAnalyticsEvent("custom_view_export", { outcome: "success" });
      setExportModalOpen(false);
      notifications.show({
        color: "teal",
        title: "导出成功",
        message: `已导出「${opts.viewTitle}」（${items.length} 张谱面）`,
      });
    } catch (err) {
      recordAnalyticsEvent("custom_view_export", { outcome: "failed" });
      notifications.show({
        color: "red",
        title: "导出失败",
        message: err instanceof Error ? err.message : "请稍后再试",
      });
    } finally {
      setExporting(false);
    }
  };

  const openDetailForRow = useCallback(
    (row: UnifiedChartRow) => {
      if (!row.rawScore) {return;}
      const scoreObj = row.rawScore;
      const music = row.rawMusic ?? musicMap.get(row.musicId);
      const chart =
        (scoreObj.cid !== null && scoreObj.cid !== undefined
          ? chartMap.get(scoreObj.cid)
          : undefined) ??
        row.rawChart ??
        music?.charts?.[row.chartIndex];
      setDetailCard({
        musicId: row.musicId,
        chartIndex: row.chartIndex,
        type: scoreObj.type,
        rating: scoreObj.rating ?? null,
        score: scoreObj.score || null,
        fs: scoreObj.fs || null,
        fc: scoreObj.fc || null,
        dxScore: scoreObj.dxScore || null,
        playCount: scoreObj.playCount ?? null,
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
            : parseInt(String(music?.bpm ?? ""), 10) || null,
        noteDesigner: chart?.charter || row.charter || null,
        isNew: scoreObj.isNew ?? music?.isNew ?? null,
        ratingFloor: getRatingFloorByIsNew(
          scoreObj.isNew ?? music?.isNew ?? null,
          ratingFloors,
        ),
      });
    },
    [musicMap, chartMap, ratingFloors],
  );

  const handlePageSizeChange = useCallback((size: number) => {
    setPageSize(size);
    setPage(1);
  }, []);

  const columnVisibility = useMemo<ColumnVisibilityState>(
    () => ({
      showCover,
      showTitle,
      showCategory,
      showVersion,
      showMusicVersion,
      showDifficulty,
      showDetailLevel,
      showDesigner,
      showScore,
      showRank,
      showFc,
      showFs,
      showDxScore,
      showRating,
      visibleColumnsCount,
    }),
    [
      showCover,
      showTitle,
      showCategory,
      showVersion,
      showMusicVersion,
      showDifficulty,
      showDetailLevel,
      showDesigner,
      showScore,
      showRank,
      showFc,
      showFs,
      showDxScore,
      showRating,
      visibleColumnsCount,
    ],
  );

  const columnOptions = useMemo<ColumnToggleOption[]>(
    () => [
      { key: "cover", label: "封面", checked: showCover, disabled: showCover && !canHideColumn, onToggle: (v) => (canHideColumn || !showCover ? setShowCover(v) : undefined) },
      { key: "title", label: "曲名", checked: showTitle, disabled: showTitle && !canHideColumn, onToggle: (v) => (canHideColumn || !showTitle ? setShowTitle(v) : undefined) },
      { key: "category", label: "分类", checked: showCategory, disabled: showCategory && !canHideColumn, onToggle: (v) => (canHideColumn || !showCategory ? setShowCategory(v) : undefined) },
      { key: "version", label: "类型", checked: showVersion, disabled: showVersion && !canHideColumn, onToggle: (v) => (canHideColumn || !showVersion ? setShowVersion(v) : undefined) },
      { key: "musicVersion", label: "版本", checked: showMusicVersion, disabled: showMusicVersion && !canHideColumn, onToggle: (v) => (canHideColumn || !showMusicVersion ? setShowMusicVersion(v) : undefined) },
      { key: "difficulty", label: "难度", checked: showDifficulty, disabled: showDifficulty && !canHideColumn, onToggle: (v) => (canHideColumn || !showDifficulty ? setShowDifficulty(v) : undefined) },
      { key: "detailLevel", label: "定数", checked: showDetailLevel, disabled: showDetailLevel && !canHideColumn, onToggle: (v) => (canHideColumn || !showDetailLevel ? setShowDetailLevel(v) : undefined) },
      { key: "designer", label: "谱师", checked: showDesigner, disabled: showDesigner && !canHideColumn, onToggle: (v) => (canHideColumn || !showDesigner ? setShowDesigner(v) : undefined) },
      { key: "score", label: "达成率", checked: showScore, disabled: showScore && !canHideColumn, onToggle: (v) => (canHideColumn || !showScore ? setShowScore(v) : undefined) },
      { key: "rank", label: "评级", checked: showRank, disabled: showRank && !canHideColumn, onToggle: (v) => (canHideColumn || !showRank ? setShowRank(v) : undefined) },
      { key: "fc", label: "FC", checked: showFc, disabled: showFc && !canHideColumn, onToggle: (v) => (canHideColumn || !showFc ? setShowFc(v) : undefined) },
      { key: "fs", label: "FS", checked: showFs, disabled: showFs && !canHideColumn, onToggle: (v) => (canHideColumn || !showFs ? setShowFs(v) : undefined) },
      { key: "dxScore", label: "DX分数", checked: showDxScore, disabled: showDxScore && !canHideColumn, onToggle: (v) => (canHideColumn || !showDxScore ? setShowDxScore(v) : undefined) },
      { key: "rating", label: "Rating", checked: showRating, disabled: showRating && !canHideColumn, onToggle: (v) => (canHideColumn || !showRating ? setShowRating(v) : undefined) },
    ],
    [
      canHideColumn,
      showCover,
      showTitle,
      showCategory,
      showVersion,
      showMusicVersion,
      showDifficulty,
      showDetailLevel,
      showDesigner,
      showScore,
      showRank,
      showFc,
      showFs,
      showDxScore,
      showRating,
    ],
  );

  const filterSummaryText = useMemo(
    () => summarizeScoreViewFilter(activeFilter),
    [activeFilter],
  );

  return (
    <Stack gap="md">
      <ScoreDetailModal
        opened={Boolean(detailCard)}
        onClose={() => setDetailCard(null)}
        scoreData={detailCard}
      />

      {error && (
        <Alert
          color="red"
          icon={<IconAlertCircle size={18} />}
          title="拉取失败"
          variant="light"
          radius="md"
        >
          {error}
        </Alert>
      )}

      {/* Header Row: single-row on both desktop & mobile; long view title truncates with ellipsis */}
      <Group
        justify="space-between"
        align="center"
        gap={isMobile ? 6 : "xs"}
        wrap="nowrap"
        style={{ width: "100%" }}
      >
        <UnstyledButton
          onClick={() => setViewMenuOpen(true)}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: isMobile ? 6 : 8,
            padding: "4px 6px 4px 4px",
            marginLeft: -4,
            borderRadius: 8,
            transition: "background-color 120ms ease",
            flex: "0 1 auto",
            minWidth: 0,
            overflow: "hidden",
          }}
          onMouseEnter={(e) => {
            e.currentTarget.style.backgroundColor =
              "var(--mantine-color-default-hover)";
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.backgroundColor = "transparent";
          }}
        >
          <Title
            order={4}
            size="h5"
            style={{
              minWidth: 0,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {activeSavedView ? activeSavedView.name : "全部成绩"}
          </Title>
          {activeSavedView && !isMobile && (
            <Badge
              size="xs"
              variant="light"
              color="blue"
              radius="xl"
              style={{ flexShrink: 0 }}
            >
              已保存视图
            </Badge>
          )}
          <Box
            component="span"
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              width: 22,
              height: 22,
              borderRadius: 6,
              border: "1px solid var(--mantine-color-default-border)",
              backgroundColor: viewMenuOpen
                ? "var(--mantine-color-blue-light)"
                : "var(--mantine-color-default-hover)",
              color: viewMenuOpen
                ? "var(--mantine-color-blue-6)"
                : "var(--mantine-color-text)",
              flexShrink: 0,
              transition: "transform 140ms ease, background-color 120ms ease",
              transform: viewMenuOpen ? "rotate(180deg)" : "none",
            }}
          >
            <IconChevronDown size={14} stroke={2.2} />
          </Box>
        </UnstyledButton>

        {/* Right Controls: B50-style Card / Table SegmentedControl + Export Image */}
        <Group gap={isMobile ? 6 : "xs"} wrap="nowrap" style={{ flexShrink: 0 }}>
          <SegmentedControl
            size="xs"
            value={displayMode}
            onChange={(value) =>
              handleDisplayModeChange(value as AllScoresDisplayMode)
            }
            data={[
              {
                value: "cards",
                label: (
                  <Group gap={5} justify="center" wrap="nowrap">
                    <IconRectangle size={15} />
                    <span>卡片</span>
                  </Group>
                ),
              },
              {
                value: "table",
                label: (
                  <Group gap={5} justify="center" wrap="nowrap">
                    <IconTable size={15} />
                    <span>表格</span>
                  </Group>
                ),
              },
            ]}
          />
          <Button
            size="xs"
            radius="md"
            variant="default"
            leftSection={<IconDownload size={14} />}
            disabled={filteredRows.length === 0 || offline}
            onClick={() => setExportModalOpen(true)}
          >
            导出图片
          </Button>
        </Group>
      </Group>

      {/* Incoming shared link banner */}
      {sharedIncoming && (
        <Alert
          color="blue"
          variant="light"
          radius="md"
          icon={<IconShare size={16} />}
          withCloseButton
          onClose={() => setSharedIncoming(null)}
          title={`来自好友分享的视图：${sharedIncoming.title}`}
        >
          <Group justify="space-between" align="center" gap="xs" wrap="wrap">
            <Text size="xs">当前已套用这套筛选规则查看你的成绩。</Text>
            <Button
              size="compact-xs"
              variant="default"
              leftSection={<IconBookmark size={13} />}
              onClick={() => void handleSaveView(sharedIncoming.title)}
            >
              保存到我的视图
            </Button>
          </Group>
        </Alert>
      )}

      {/* Mock-Faithful First Card (uses AppCard compact to match ScoreSummaryCard border & padding 1:1) */}
      <AppCard compact>
        <Stack gap={10}>
          <AiQueryCommandBar
            externalValue={submittedQuery}
            externalVersion={querySyncVersion}
            parsing={parsing}
            filtersOpen={filtersOpen}
            isFiltered={isFiltered}
            activeChipCount={chips.length}
            isMobile={Boolean(isMobile)}
            searchEngine={searchEngine}
            onSubmit={handleSubmitFromBar}
            onSelectSong={handleSelectSongFromBar}
            onClear={clearAllFilters}
            onToggleFilters={handleToggleFilters}
          />

          {parseError && (
            <Alert color="red" variant="light" radius="md" py={6}>
              <Text size="xs">{parseError}</Text>
            </Alert>
          )}

          {/* Active Condition Strip (single scrollable chips strip + right-aligned actions) */}
          {isFiltered && (
            <Box
              pt={2}
              style={{
                display: "flex",
                flexDirection: isMobile ? "column" : "row",
                alignItems: isMobile ? "stretch" : "center",
                justifyContent: "space-between",
                gap: 8,
                minWidth: 0,
              }}
            >
              <Box className={classes.chipsScrollRow} style={{ flex: 1 }}>
                {!isMobile && (
                  <Text size="xs" c="dimmed" style={{ whiteSpace: "nowrap", flexShrink: 0 }}>
                    条件：
                  </Text>
                )}
                {chips.map((chip) => (
                  <Box
                    key={chip.key}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 5,
                      height: 24,
                      padding: "0 8px",
                      borderRadius: 6,
                      fontSize: 12,
                      fontWeight: 500,
                      whiteSpace: "nowrap",
                      flexShrink: 0,
                      border: `1px solid ${
                        chip.isExclude
                          ? "var(--mantine-color-red-3)"
                          : "var(--mantine-color-default-border)"
                      }`,
                      backgroundColor: chip.isExclude
                        ? "var(--mantine-color-red-light)"
                        : "var(--mantine-color-default-hover)",
                      color: chip.isExclude
                        ? "var(--mantine-color-red-light-color)"
                        : "var(--mantine-color-text)",
                    }}
                  >
                    <span>{chip.label}</span>
                    <ActionIcon
                      size={14}
                      variant="transparent"
                      color={chip.isExclude ? "red" : "gray"}
                      onClick={() => handleRemoveChip(chip.key)}
                      aria-label={`移除 ${chip.label}`}
                    >
                      <IconX size={11} />
                    </ActionIcon>
                  </Box>
                ))}
                {!isMobile && (
                  <Button
                    size="compact-xs"
                    variant="subtle"
                    color="red"
                    leftSection={<IconTrash size={13} />}
                    onClick={clearAllFilters}
                    style={{ flexShrink: 0 }}
                  >
                    清空
                  </Button>
                )}
              </Box>

              <Group
                justify={isMobile ? "space-between" : "flex-end"}
                align="center"
                gap={8}
                wrap="nowrap"
                w={isMobile ? "100%" : "auto"}
                style={{ flexShrink: 0 }}
              >
                <Group gap={6} align="center" wrap="nowrap">
                  <Text
                    size="xs"
                    c="dimmed"
                    style={{ fontVariantNumeric: "tabular-nums" }}
                  >
                    {filteredRows.length} 张
                  </Text>
                  {isMobile && (
                    <Button
                      size="compact-xs"
                      variant="subtle"
                      color="red"
                      leftSection={<IconTrash size={13} />}
                      onClick={clearAllFilters}
                    >
                      清空
                    </Button>
                  )}
                </Group>

                <Group gap={8} align="center" wrap="nowrap">
                  {/* Outlined Share Button: exact standard Mantine size="xs" height & padding */}
                  <Button
                    size="xs"
                    variant={shareCopied ? "light" : "default"}
                    color={shareCopied ? "teal" : undefined}
                    leftSection={
                      shareCopied ? (
                        <IconCheck size={14} />
                      ) : (
                        <IconShare size={14} />
                      )
                    }
                    onClick={() => void handleShareViewLink()}
                    styles={{
                      root: {
                        borderColor: shareCopied
                          ? "var(--mantine-color-teal-4)"
                          : undefined,
                      },
                    }}
                  >
                    {shareCopied ? "已复制" : "分享"}
                  </Button>

                  {/* Save View Modal Trigger (exact standard Mantine size="xs") */}
                  {activeSavedView ? (
                    <Badge
                      size="sm"
                      variant="light"
                      color="blue"
                      radius="sm"
                      leftSection={<IconBookmarkFilled size={12} />}
                      styles={{
                        root: {
                          height: 30,
                          textTransform: "none",
                          fontWeight: 600,
                        },
                      }}
                    >
                      已保存
                    </Badge>
                  ) : (
                    <Button
                      size="xs"
                      variant="default"
                      leftSection={<IconBookmark size={14} />}
                      onClick={openSavePopover}
                    >
                      保存视图
                    </Button>
                  )}
                </Group>
              </Group>
            </Box>
          )}
        </Stack>

        {/* Kept outside Stack so closed Collapse never adds a phantom bottom flex gap! */}
        <Collapse in={filtersOpen} mt={filtersOpen ? 10 : 0}>
          {filtersOpen && (
            <AllScoresFilterPanel
              filter={activeFilter ?? EMPTY_FILTER}
              onChange={handleManualFilterChange}
              availableCategories={filterCatalogOptions.categories}
              availableVersions={filterCatalogOptions.versions}
              availableArtists={filterCatalogOptions.artists}
              availableCharters={filterCatalogOptions.charters}
              totalMatchedBeforeLimit={evaluation.totalBeforeLimit}
              filteredCount={filteredRows.length}
              columnOptions={columnOptions}
              onReset={clearAllFilters}
              onClose={handleCloseFilters}
            />
          )}
        </Collapse>
      </AppCard>

      {/* Score Summary */}
      {filteredRows.length > 0 && (
        <ScoreSummaryCard
          rankSummary={summaryStats.rankSummary}
          statusSummary={summaryStats.statusSummary}
          averageScore={summaryStats.averageScore}
        />
      )}

      {/* Memoized Table OR B50-style Horizontal Cards View */}
      {displayMode === "cards" ? (
        <AllScoresCardSection
          pageRows={pageRows}
          totalFilteredCount={filteredRows.length}
          validPage={validPage}
          totalPages={totalPages}
          pageSize={pageSize}
          loading={loading}
          isStale={isFilterStale}
          onRowClick={openDetailForRow}
          onPageChange={setPage}
          onPageSizeChange={handlePageSizeChange}
        />
      ) : (
        <AllScoresTableSection
          pageRows={pageRows}
          totalFilteredCount={filteredRows.length}
          validPage={validPage}
          totalPages={totalPages}
          pageSize={pageSize}
          loading={loading}
          isStale={isFilterStale}
          sortBy={sortBy}
          sortOrder={sortOrder}
          columns={columnVisibility}
          onSort={handleSortHeader}
          onRowClick={openDetailForRow}
          onPageChange={setPage}
          onPageSizeChange={handlePageSizeChange}
        />
      )}

      {/* View Switcher Modal (fullScreen on mobile, matching VersionPlateModal) */}
      <Modal
        opened={viewMenuOpen}
        onClose={() => setViewMenuOpen(false)}
        title={
          <Text fw={700} size="md">
            切换视图
          </Text>
        }
        fullScreen={Boolean(isMobile)}
        size="md"
        radius={isMobile ? 0 : "lg"}
        centered
        padding="md"
      >
        <Stack gap="xs">
          <UnstyledButton
            onClick={() => {
              setViewMenuOpen(false);
              clearAllFilters();
            }}
            style={{
              width: "100%",
              padding: "10px 12px",
              borderRadius: 8,
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
              border: `1px solid ${
                !isFiltered
                  ? "var(--mantine-color-blue-5)"
                  : "var(--mantine-color-default-border)"
              }`,
              backgroundColor: !isFiltered
                ? "var(--mantine-color-blue-light)"
                : "var(--mantine-color-body)",
            }}
          >
            <Box style={{ minWidth: 0 }}>
              <Text size="sm" fw={600} c={!isFiltered ? "blue" : undefined}>
                全部成绩
              </Text>
              <Text size="xs" c="dimmed">
                不套用筛选 · 共 {unifiedRows.length} 张谱面
              </Text>
            </Box>
            {!isFiltered && (
              <IconCheck size={16} color="var(--mantine-color-blue-6)" />
            )}
          </UnstyledButton>

          {savedViews.map((view) => {
            const isActive = activeViewId === view.id;
            const summary = summarizeScoreViewFilter(view.filter);
            return (
              <Box
                key={view.id}
                style={{
                  width: "100%",
                  padding: "10px 12px",
                  borderRadius: 8,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
                  cursor: "pointer",
                  border: `1px solid ${
                    isActive
                      ? "var(--mantine-color-blue-5)"
                      : "var(--mantine-color-default-border)"
                  }`,
                  backgroundColor: isActive
                    ? "var(--mantine-color-blue-light)"
                    : "var(--mantine-color-body)",
                }}
                onClick={() => {
                  setViewMenuOpen(false);
                  applyFilterState(view.filter, {
                    title: view.name,
                    queryText: view.queryText,
                    sourceLabel: "已保存视图",
                    viewId: view.id,
                  });
                }}
              >
                <Box style={{ minWidth: 0, flex: 1 }}>
                  <Group gap={6} wrap="nowrap">
                    <Text
                      size="sm"
                      fw={600}
                      c={isActive ? "blue" : undefined}
                      lineClamp={1}
                    >
                      {view.name}
                    </Text>
                    {isActive && (
                      <IconCheck
                        size={14}
                        color="var(--mantine-color-blue-6)"
                        style={{ flexShrink: 0 }}
                      />
                    )}
                  </Group>
                  {summary && (
                    <Text size="xs" c="dimmed" lineClamp={1} mt={2}>
                      {summary}
                    </Text>
                  )}
                </Box>

                <Tooltip label="删除视图">
                  <ActionIcon
                    size={28}
                    variant="subtle"
                    color="red"
                    aria-label={`删除视图 ${view.name}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleDeleteView(view);
                    }}
                  >
                    <IconTrash size={15} />
                  </ActionIcon>
                </Tooltip>
              </Box>
            );
          })}

          {isFiltered && !activeSavedView && (
            <Button
              variant="light"
              size="xs"
              fullWidth
              mt={4}
              leftSection={<IconBookmark size={14} />}
              onClick={openSavePopover}
            >
              将当前筛选保存为新视图
            </Button>
          )}
        </Stack>
      </Modal>

      {/* Save View Modal */}
      <Modal
        opened={savePopoverOpen}
        onClose={() => setSavePopoverOpen(false)}
        title={
          <Text fw={700} size="md">
            保存自定义视图
          </Text>
        }
        centered
        size="sm"
        radius="lg"
        padding="md"
      >
        <Stack gap="sm">
          <TextInput
            label="视图名称"
            description="保存后可从顶部标题切换菜单一键打开"
            placeholder="如 辉代 14+ 未鸟"
            maxLength={40}
            value={saveNameDraft}
            onChange={(e) => setSaveNameDraft(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                void handleSaveView(saveNameDraft);
              }
            }}
            data-autofocus
          />
          <Group justify="flex-end" gap="xs">
            <Button
              variant="default"
              size="xs"
              onClick={() => setSavePopoverOpen(false)}
            >
              取消
            </Button>
            <Button
              size="xs"
              loading={savingView}
              disabled={!saveNameDraft.trim()}
              onClick={() => void handleSaveView(saveNameDraft)}
            >
              保存
            </Button>
          </Group>
        </Stack>
      </Modal>

      {/* Custom View Image Export Modal */}
      <CustomViewExportModal
        opened={exportModalOpen}
        onClose={() => setExportModalOpen(false)}
        defaultTitle={currentViewTitle}
        filterSummary={filterSummaryText}
        totalMatched={evaluation.totalBeforeLimit}
        exporting={exporting}
        onExport={handleExportCustomView}
      />
    </Stack>
  );
}
