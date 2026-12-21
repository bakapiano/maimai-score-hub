import { Button, Center, Group, Stack, Text } from "@mantine/core";
import {
  hasScoreHistoryKeyChange,
  type ScoreChange,
} from "@maimai-score-hub/shared";
import { IconDownload, IconSettings } from "@tabler/icons-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { apiUrl } from "../../api/baseUrl";
import {
  fetchScoreHistoryCalendar,
  fetchScoreHistoryFeed,
} from "../../api/scoreChanges";
import { BrandLoader } from "../../components/BrandLoader";
import { HistoryCardListSkeleton } from "../../components/LoadingPlaceholders";
import {
  DesktopFilterCard,
  MobileFilterModalButton,
} from "../../components/ResponsiveFilterPanel";
import { useAuth } from "../../providers/AuthContext";
import { useMusic } from "../../providers/MusicContext";
import type { MusicRow } from "../../types/music";
import type { SyncScore } from "../../types/syncScore";
import { downloadBlob } from "../../utils/downloadBlob";
import { recordAnalyticsEvent } from "../../utils/observability";
import {
  getDxStarForScore,
  getMaxDxScoreFromNotes,
  parseDxScore,
} from "../../utils/dxScore";
import { ScoreHistoryCards } from "./ScoreHistoryCards";
import {
  ScoreHistoryDateSelector,
  type ScoreHistoryDayOption,
} from "./ScoreHistoryDateSelector";
import { ScoreHistoryFilterPanel } from "./ScoreHistoryFilterPanel";
import { ScoreHistoryHeatmap } from "./ScoreHistoryHeatmap";
import {
  readCachedScoreHistoryCalendar,
  readScoreHistorySettings,
  resolveScoreHistoryTimeZone,
  saveScoreHistorySettings,
  writeCachedScoreHistoryCalendar,
} from "./scoreHistoryCalendarCache";
import classes from "./ScoreHistoryTab.module.css";
import {
  DEFAULT_SCORE_HISTORY_SETTINGS,
  businessDayRange,
  currentBusinessDayKey,
  historyDisplayItems,
  initialCalendarRange,
  previousCalendarYear,
  type ScoreHistoryDisplayItem,
  type ScoreHistorySettings,
} from "./scoreHistoryTime";

const MAX_AUTO_CALENDAR_BACKFILL = 2;

function mergeCalendarDays(
  current: ScoreHistoryDayOption[],
  incoming: ScoreHistoryDayOption[],
): ScoreHistoryDayOption[] {
  const map = new Map<string, number>();
  for (const item of current) {
    map.set(item.day, item.count);
  }
  for (const item of incoming) {
    map.set(item.day, Math.max(map.get(item.day) ?? 0, item.count));
  }
  return [...map.entries()]
    .map(([day, count]) => ({ day, count }))
    .sort((a, b) => b.day.localeCompare(a.day));
}

function pickDefaultDay(
  days: ScoreHistoryDayOption[],
  dayStartHour: number,
): string | null {
  const today = currentBusinessDayKey(dayStartHour);
  if (days.some((item) => item.day === today)) {
    return today;
  }
  return days[0]?.day ?? null;
}

async function fetchInitialCalendarWithBackfill(input: {
  token: string;
  dayStartHour: number;
  timeZone: string;
  signal: AbortSignal;
}) {
  let range = initialCalendarRange(input.dayStartHour);
  let result = await fetchScoreHistoryCalendar({
    token: input.token,
    from: range.from,
    to: range.to,
    timeZone: input.timeZone,
    dayStartHour: input.dayStartHour,
    signal: input.signal,
  });
  let days = mergeCalendarDays([], result.days);
  let hasEarlier = result.hasEarlier;
  let steps = 0;

  while (days.length === 0 && hasEarlier && steps < MAX_AUTO_CALENDAR_BACKFILL) {
    const prevFrom = previousCalendarYear(range.from);
    result = await fetchScoreHistoryCalendar({
      token: input.token,
      from: prevFrom,
      to: range.from,
      timeZone: input.timeZone,
      dayStartHour: input.dayStartHour,
      signal: input.signal,
    });
    range = { from: prevFrom, to: range.to };
    days = mergeCalendarDays(days, result.days);
    hasEarlier = result.hasEarlier;
    steps += 1;
  }

  return { days, hasEarlier, from: range.from };
}

function isKeyChange(
  change: ScoreChange,
  musicMap: Map<string, MusicRow>,
) {
  const chart = musicMap.get(change.musicId)?.charts?.[change.chartIndex];
  const maxDxScore = getMaxDxScoreFromNotes(chart?.notes);
  return hasScoreHistoryKeyChange({
    before: change.before,
    after: change.after,
    beforeDxStar: getDxStarForScore(
      parseDxScore(change.before.dxScore),
      maxDxScore,
    ),
    afterDxStar: getDxStarForScore(
      parseDxScore(change.after.dxScore),
      maxDxScore,
    ),
  });
}

function HistoryResults({
  loadingDay,
  error,
  selectedDay,
  rawItemCount,
  visibleItems,
  keyChangesOnly,
  musicMap,
  playCountMap,
}: {
  loadingDay: boolean;
  error: string | null;
  selectedDay: string | null;
  rawItemCount: number;
  visibleItems: ScoreHistoryDisplayItem[];
  keyChangesOnly: boolean;
  musicMap: Map<string, MusicRow>;
  playCountMap: Map<string, number>;
}) {
  if (loadingDay) {
    return <HistoryCardListSkeleton count={3} />;
  }
  if (error && visibleItems.length === 0) {
    return (
      <Text c="red" ta="center" py="xl">
        {error}
      </Text>
    );
  }
  if (!selectedDay) {
    return (
      <Text c="dimmed" ta="center" py="xl">
        暂无成绩历史记录
      </Text>
    );
  }
  if (visibleItems.length === 0) {
    return (
      <Text c="dimmed" ta="center" py="xl">
        {keyChangesOnly && rawItemCount > 0
          ? "当日暂无关键变化，可在设置中关闭「仅显示关键变化」查看全部记录"
          : "所选日期没有成绩历史"}
      </Text>
    );
  }
  return (
    <Stack key={selectedDay} gap="sm" className="msh-view-enter">
      <ScoreHistoryCards
        items={visibleItems}
        musicMap={musicMap}
        playCountMap={playCountMap}
      />
      {error ? <Text c="red">{error}</Text> : null}
    </Stack>
  );
}

async function downloadDayHistoryImage(input: {
  token: string;
  selectedDay: string;
  dayStartHour: number;
  timeZone: string;
  keyChangesOnly: boolean;
}) {
  const { from: start, to: end } = businessDayRange(
    input.selectedDay,
    input.dayStartHour,
  );
  const params = new URLSearchParams({
    date: input.selectedDay,
    start: String(start),
    end: String(end),
    timeZone: input.timeZone,
    dayStartHour: String(input.dayStartHour),
    keyChangesOnly: String(input.keyChangesOnly),
  });
  const response = await fetch(apiUrl(`/me/score-exports/history?${params}`), {
    headers: { Authorization: `Bearer ${input.token}` },
  });
  if (!response.ok) {
    throw new Error(`导出失败 (HTTP ${response.status})`);
  }
  await downloadBlob(
    await response.blob(),
    `score-history-${input.selectedDay}.png`,
  );
}

function ScoreHistoryToolbar({
  calendarDays,
  selectedDay,
  calendarHasEarlier,
  loadingMoreCalendar,
  calendarFrom,
  filterActive,
  exporting,
  exportDisabled,
  filterPanel,
  onSelectDay,
  onLoadMore,
  onExport,
}: {
  calendarDays: ScoreHistoryDayOption[];
  selectedDay: string | null;
  calendarHasEarlier: boolean;
  loadingMoreCalendar: boolean;
  calendarFrom: number;
  filterActive: boolean;
  exporting: boolean;
  exportDisabled: boolean;
  filterPanel: ReactNode;
  onSelectDay: (day: string) => void;
  onLoadMore: () => Promise<ScoreHistoryDayOption[] | null>;
  onExport: () => void;
}) {
  return (
    <div className={classes.toolbar}>
      <ScoreHistoryDateSelector
        days={calendarDays}
        selectedDay={selectedDay}
        onChange={onSelectDay}
        hasEarlier={calendarHasEarlier}
        loadingMore={loadingMoreCalendar}
        loadedFromTimestamp={calendarFrom}
        onLoadMore={onLoadMore}
      />
      <Group gap={6} wrap="nowrap" style={{ flex: "0 0 auto" }}>
        <MobileFilterModalButton
          active={filterActive}
          title="成绩历史设置"
          label="设置"
          icon={<IconSettings size={15} />}
        >
          {filterPanel}
        </MobileFilterModalButton>
        <Button
          size="xs"
          variant="default"
          leftSection={<IconDownload size={14} />}
          loading={exporting}
          disabled={exportDisabled}
          onClick={onExport}
        >
          导出图片
        </Button>
      </Group>
    </div>
  );
}

export function ScoreHistoryTab({ scores = [] }: { scores?: SyncScore[] }) {
  const { token, offline, profile } = useAuth();
  const { musicMap } = useMusic();
  const timeZone = useMemo(() => resolveScoreHistoryTimeZone(), []);
  const playCountMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const s of scores) {
      if (typeof s.playCount === "number" && s.playCount > 0) {
        map.set(`${s.musicId}::${s.chartIndex}`, s.playCount);
      }
    }
    return map;
  }, [scores]);

  const [settings, setSettings] = useState(readScoreHistorySettings);
  const initialCache = useMemo(
    () =>
      readCachedScoreHistoryCalendar(
        profile?.friendCode,
        settings.dayStartHour,
        timeZone,
      ),
    [profile?.friendCode, settings.dayStartHour, timeZone],
  );
  const [calendarDays, setCalendarDays] = useState<ScoreHistoryDayOption[]>(
    () => initialCache?.days ?? [],
  );
  const [calendarFrom, setCalendarFrom] = useState(
    () => initialCache?.from ?? initialCalendarRange(settings.dayStartHour).from,
  );
  const [calendarHasEarlier, setCalendarHasEarlier] = useState(
    () => initialCache?.hasEarlier ?? false,
  );
  const [loadingCalendar, setLoadingCalendar] = useState(() =>
    Boolean(token && !offline && !initialCache),
  );
  const [loadingMoreCalendar, setLoadingMoreCalendar] = useState(false);

  const [selectedDay, setSelectedDay] = useState<string | null>(() =>
    initialCache
      ? pickDefaultDay(initialCache.days, settings.dayStartHour)
      : null,
  );
  const [dayItemsCache, setDayItemsCache] = useState<
    Record<string, ScoreChange[]>
  >({});
  const [loadingDay, setLoadingDay] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const calendarRequest = useRef<AbortController | null>(null);
  const dayRequest = useRef<AbortController | null>(null);

  useEffect(() => {
    recordAnalyticsEvent("score_history_view");
  }, []);

  useEffect(() => {
    saveScoreHistorySettings(settings);
  }, [settings]);

  // 1. Load initial 1-year calendar window (hydrating immediately from shared cache if fresh)
  useEffect(() => {
    calendarRequest.current?.abort();
    setError(null);
    if (!token || offline) {
      setLoadingCalendar(false);
      return;
    }
    const cached = readCachedScoreHistoryCalendar(
      profile?.friendCode,
      settings.dayStartHour,
      timeZone,
    );
    if (cached && cached.days.length > 0 && Date.now() - cached.updatedAt < 30_000) {
      setCalendarDays(cached.days);
      setCalendarFrom(cached.from);
      setCalendarHasEarlier(cached.hasEarlier);
      setSelectedDay((current) =>
        current && cached.days.some((d) => d.day === current)
          ? current
          : pickDefaultDay(cached.days, settings.dayStartHour),
      );
      setLoadingCalendar(false);
      return;
    }
    if (!cached) {
      setCalendarDays([]);
      setCalendarHasEarlier(false);
      setSelectedDay(null);
      setLoadingCalendar(true);
    }
    const controller = new AbortController();
    calendarRequest.current = controller;
    void fetchInitialCalendarWithBackfill({
      token,
      dayStartHour: settings.dayStartHour,
      timeZone,
      signal: controller.signal,
    })
      .then((result) => {
        setCalendarDays(result.days);
        setCalendarFrom(result.from);
        setCalendarHasEarlier(result.hasEarlier);
        setSelectedDay((current) =>
          current && result.days.some((d) => d.day === current)
            ? current
            : pickDefaultDay(result.days, settings.dayStartHour),
        );
        if (profile?.friendCode) {
          writeCachedScoreHistoryCalendar({
            friendCode: profile.friendCode,
            dayStartHour: settings.dayStartHour,
            timeZone,
            from: result.from,
            days: result.days,
            hasEarlier: result.hasEarlier,
            updatedAt: Date.now(),
          });
        }
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) {
          setError(cause instanceof Error ? cause.message : "请求失败");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoadingCalendar(false);
        }
      });
    return () => controller.abort();
  }, [offline, profile?.friendCode, settings.dayStartHour, timeZone, token]);

  const cacheKey = selectedDay
    ? `${settings.dayStartHour}:${selectedDay}`
    : null;
  const cachedItems = cacheKey ? dayItemsCache[cacheKey] : undefined;

  // 2. Lazy-load ONLY the selected business day when not yet cached
  useEffect(() => {
    dayRequest.current?.abort();
    if (!token || offline || !selectedDay || !cacheKey) {
      setLoadingDay(false);
      return;
    }
    if (cachedItems !== undefined) {
      setLoadingDay(false);
      return;
    }
    const controller = new AbortController();
    dayRequest.current = controller;
    const range = businessDayRange(selectedDay, settings.dayStartHour);
    setLoadingDay(true);
    setError(null);
    void fetchScoreHistoryFeed({
      token,
      start: range.from,
      end: range.to,
      signal: controller.signal,
    })
      .then((result) => {
        setDayItemsCache((prev) => ({ ...prev, [cacheKey]: result.items }));
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) {
          setError(cause instanceof Error ? cause.message : "请求失败");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoadingDay(false);
        }
      });
    return () => controller.abort();
  }, [cacheKey, cachedItems, offline, selectedDay, settings.dayStartHour, token]);

  const loadEarlierCalendar = useCallback(async () => {
    if (!token || loadingMoreCalendar || !calendarHasEarlier) {
      return null;
    }
    const prevFrom = previousCalendarYear(calendarFrom);
    setLoadingMoreCalendar(true);
    setError(null);
    try {
      const result = await fetchScoreHistoryCalendar({
        token,
        from: prevFrom,
        to: calendarFrom,
        timeZone,
        dayStartHour: settings.dayStartHour,
      });
      const merged = mergeCalendarDays(calendarDays, result.days);
      setCalendarDays(merged);
      setCalendarFrom(prevFrom);
      setCalendarHasEarlier(result.hasEarlier);
      return merged;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "加载更早记录失败");
      return null;
    } finally {
      setLoadingMoreCalendar(false);
    }
  }, [
    calendarDays,
    calendarFrom,
    calendarHasEarlier,
    loadingMoreCalendar,
    settings.dayStartHour,
    timeZone,
    token,
  ]);

  const rawItems = useMemo(() => cachedItems ?? [], [cachedItems]);
  const isDayPending = Boolean(
    token && !offline && selectedDay && cachedItems === undefined && !error,
  );
  const candidateItems = useMemo(
    () => historyDisplayItems(rawItems, settings),
    [rawItems, settings],
  );
  const displayItems = useMemo(
    () =>
      settings.keyChangesOnly
        ? candidateItems.filter((item) => isKeyChange(item.change, musicMap))
        : candidateItems,
    [candidateItems, musicMap, settings.keyChangesOnly],
  );

  const updateSettings = (patch: Partial<ScoreHistorySettings>) => {
    setSettings((current) => ({ ...current, ...patch }));
  };

  const exportSelectedDay = async () => {
    if (!token || !selectedDay || exporting) {
      return;
    }
    setExporting(true);
    setError(null);
    try {
      await downloadDayHistoryImage({
        token,
        selectedDay,
        dayStartHour: settings.dayStartHour,
        timeZone,
        keyChangesOnly: settings.keyChangesOnly,
      });
      recordAnalyticsEvent("history_export", {
        outcome: "success",
        keyChangesOnly: settings.keyChangesOnly,
      });
    } catch (cause) {
      recordAnalyticsEvent("history_export", {
        outcome: "failed",
        keyChangesOnly: settings.keyChangesOnly,
      });
      setError(cause instanceof Error ? cause.message : "导出失败");
    } finally {
      setExporting(false);
    }
  };

  const filterActive =
    settings.dayStartHour !== DEFAULT_SCORE_HISTORY_SETTINGS.dayStartHour ||
    settings.mergeSameChart !== DEFAULT_SCORE_HISTORY_SETTINGS.mergeSameChart ||
    settings.keyChangesOnly !== DEFAULT_SCORE_HISTORY_SETTINGS.keyChangesOnly;

  const filterPanel = (
    <ScoreHistoryFilterPanel
      settings={settings}
      onSettingsChange={updateSettings}
    />
  );

  if (offline || !token) {
    return <Text c="dimmed">离线模式下无法读取成绩历史。</Text>;
  }

  if (loadingCalendar && calendarDays.length === 0) {
    return (
      <Center mih="30dvh">
        <BrandLoader compact />
      </Center>
    );
  }

  return (
    <Stack gap="md">
      <ScoreHistoryToolbar
        calendarDays={calendarDays}
        selectedDay={selectedDay}
        calendarHasEarlier={calendarHasEarlier}
        loadingMoreCalendar={loadingMoreCalendar}
        calendarFrom={calendarFrom}
        filterActive={filterActive}
        exporting={exporting}
        exportDisabled={!selectedDay || displayItems.length === 0}
        filterPanel={filterPanel}
        onSelectDay={setSelectedDay}
        onLoadMore={loadEarlierCalendar}
        onExport={() => void exportSelectedDay()}
      />

      {calendarDays.length > 0 || calendarHasEarlier ? (
        <ScoreHistoryHeatmap
          days={calendarDays}
          selectedDay={selectedDay}
          dayStartHour={settings.dayStartHour}
          loadedFromTimestamp={calendarFrom}
          hasEarlier={calendarHasEarlier}
          loadingMore={loadingMoreCalendar}
          onSelectDay={setSelectedDay}
          onLoadMore={loadEarlierCalendar}
        />
      ) : null}

      <DesktopFilterCard>{filterPanel}</DesktopFilterCard>

      <HistoryResults
        loadingDay={loadingDay || isDayPending}
        error={error}
        selectedDay={selectedDay}
        rawItemCount={rawItems.length}
        visibleItems={displayItems}
        keyChangesOnly={settings.keyChangesOnly}
        musicMap={musicMap}
        playCountMap={playCountMap}
      />
    </Stack>
  );
}
