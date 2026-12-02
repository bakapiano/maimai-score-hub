import { Button, Center, Group, Stack, Text } from "@mantine/core";
import {
  hasScoreHistoryKeyChange,
  type ScoreChange,
} from "@maimai-score-hub/shared";
import { IconDownload, IconSettings } from "@tabler/icons-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { apiUrl } from "../../api/baseUrl";
import {
  fetchScoreHistoryCalendar,
  fetchScoreHistoryFeed,
} from "../../api/scoreChanges";
import { BrandLoader } from "../../components/BrandLoader";
import {
  DesktopFilterCard,
  MobileFilterModalButton,
} from "../../components/ResponsiveFilterPanel";
import { useAuth } from "../../providers/AuthContext";
import { useMusic } from "../../providers/MusicContext";
import type { MusicRow } from "../../types/music";
import { downloadBlob } from "../../utils/downloadBlob";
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

const SETTINGS_KEY = "score_history_settings_v2";
const MAX_AUTO_CALENDAR_BACKFILL = 2;
const TIME_ZONE_PATTERN = /^[A-Za-z0-9_+\-/]+$/;

function resolveTimeZone() {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return tz && TIME_ZONE_PATTERN.test(tz) ? tz : "Etc/UTC";
}

function readSettings(): ScoreHistorySettings {
  try {
    const value = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "null") as
      | Partial<ScoreHistorySettings>
      | null;
    return {
      dayStartHour:
        typeof value?.dayStartHour === "number" &&
        value.dayStartHour >= 0 &&
        value.dayStartHour <= 23
          ? Math.floor(value.dayStartHour)
          : 6,
      mergeSameChart:
        typeof value?.mergeSameChart === "boolean"
          ? value.mergeSameChart
          : DEFAULT_SCORE_HISTORY_SETTINGS.mergeSameChart,
      keyChangesOnly:
        typeof value?.keyChangesOnly === "boolean"
          ? value.keyChangesOnly
          : DEFAULT_SCORE_HISTORY_SETTINGS.keyChangesOnly,
    };
  } catch {
    return DEFAULT_SCORE_HISTORY_SETTINGS;
  }
}

function saveSettings(settings: ScoreHistorySettings) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Ignore unavailable local storage.
  }
}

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
}: {
  loadingDay: boolean;
  error: string | null;
  selectedDay: string | null;
  rawItemCount: number;
  visibleItems: ScoreHistoryDisplayItem[];
  keyChangesOnly: boolean;
  musicMap: Map<string, MusicRow>;
}) {
  if (loadingDay) {
    return (
      <Center mih="30dvh">
        <BrandLoader compact />
      </Center>
    );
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
    <Stack gap="sm">
      <ScoreHistoryCards items={visibleItems} musicMap={musicMap} />
      {error ? <Text c="red">{error}</Text> : null}
    </Stack>
  );
}

export function ScoreHistoryTab() {
  const { token, offline } = useAuth();
  const { musicMap } = useMusic();
  const timeZone = useMemo(resolveTimeZone, []);

  const [settings, setSettings] = useState(readSettings);
  const [calendarDays, setCalendarDays] = useState<ScoreHistoryDayOption[]>([]);
  const [calendarFrom, setCalendarFrom] = useState(
    () => initialCalendarRange(settings.dayStartHour).from,
  );
  const [calendarHasEarlier, setCalendarHasEarlier] = useState(false);
  const [loadingCalendar, setLoadingCalendar] = useState(() =>
    Boolean(token && !offline),
  );
  const [loadingMoreCalendar, setLoadingMoreCalendar] = useState(false);

  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const [dayItemsCache, setDayItemsCache] = useState<
    Record<string, ScoreChange[]>
  >({});
  const [loadingDay, setLoadingDay] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const calendarRequest = useRef<AbortController | null>(null);
  const dayRequest = useRef<AbortController | null>(null);

  useEffect(() => {
    saveSettings(settings);
  }, [settings]);

  // 1. Load initial 1-year calendar window (and reset when dayStartHour changes)
  useEffect(() => {
    calendarRequest.current?.abort();
    setCalendarDays([]);
    setCalendarHasEarlier(false);
    setSelectedDay(null);
    setError(null);
    if (!token || offline) {
      setLoadingCalendar(false);
      return;
    }
    const controller = new AbortController();
    calendarRequest.current = controller;
    setLoadingCalendar(true);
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
        setSelectedDay(pickDefaultDay(result.days, settings.dayStartHour));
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
  }, [offline, settings.dayStartHour, timeZone, token]);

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
    const { from: start, to: end } = businessDayRange(
      selectedDay,
      settings.dayStartHour,
    );
    const params = new URLSearchParams({
      date: selectedDay,
      start: String(start),
      end: String(end),
      timeZone,
      dayStartHour: String(settings.dayStartHour),
      keyChangesOnly: String(settings.keyChangesOnly),
    });
    setExporting(true);
    setError(null);
    try {
      const response = await fetch(
        apiUrl(`/me/score-exports/history?${params}`),
        { headers: { Authorization: `Bearer ${token}` } },
      );
      if (!response.ok) {
        throw new Error(`导出失败 (HTTP ${response.status})`);
      }
      await downloadBlob(
        await response.blob(),
        `score-history-${selectedDay}.png`,
      );
    } catch (cause) {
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
      <div className={classes.toolbar}>
        <ScoreHistoryDateSelector
          days={calendarDays}
          selectedDay={selectedDay}
          onChange={setSelectedDay}
          hasEarlier={calendarHasEarlier}
          loadingMore={loadingMoreCalendar}
          loadedFromTimestamp={calendarFrom}
          onLoadMore={loadEarlierCalendar}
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
            disabled={!selectedDay || displayItems.length === 0}
            onClick={() => void exportSelectedDay()}
          >
            导出图片
          </Button>
        </Group>
      </div>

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
      />
    </Stack>
  );
}
