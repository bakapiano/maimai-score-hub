import { ActionIcon, Group, Text, Tooltip } from "@mantine/core";
import { IconChevronLeft, IconChevronRight } from "@tabler/icons-react";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from "react";

import type { ScoreHistoryDayOption } from "./ScoreHistoryDateSelector";
import classes from "./ScoreHistoryHeatmap.module.css";
import { currentBusinessDayKey } from "./scoreHistoryTime";

type ScoreHistoryHeatmapProps = {
  days: ScoreHistoryDayOption[];
  selectedDay?: string | null;
  dayStartHour: number;
  loadedFromTimestamp: number;
  hasEarlier?: boolean;
  loadingMore?: boolean;
  embedded?: boolean;
  readOnly?: boolean;
  hideFooter?: boolean;
  onSelectDay?: (day: string) => void;
  onLoadMore?: () => Promise<ScoreHistoryDayOption[] | null>;
  onNavigate?: () => void;
};

type HeatmapCell = {
  key: string;
  count: number;
  outside: boolean;
  year: number;
  month: number;
};

type WeekColumn = {
  index: number;
  cells: HeatmapCell[];
};

const CELL_GAP = 3;
const TARGET_PITCH = 14;
const MIN_WEEKS = 14;
const MAX_WEEKS = 53;

function formatLocalKey(date: Date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function parseDayToMidday(key: string) {
  const [year, month, day] = key.split("-").map(Number);
  return new Date(year, month - 1, day, 12);
}

function heatClass(count: number) {
  if (count <= 0) {
    return classes.heat0;
  }
  if (count <= 5) {
    return classes.heat1;
  }
  if (count <= 14) {
    return classes.heat2;
  }
  if (count <= 29) {
    return classes.heat3;
  }
  return classes.heat4;
}

function buildWeekColumns(
  days: ScoreHistoryDayOption[],
  dayStartHour: number,
  loadedFromTimestamp: number,
) {
  const countMap = new Map<string, number>();
  let totalChanges = 0;
  for (const item of days) {
    countMap.set(item.day, item.count);
    totalChanges += item.count;
  }

  const todayKey = currentBusinessDayKey(dayStartHour);
  const endDate = parseDayToMidday(todayKey);
  const fromDateRaw = new Date(loadedFromTimestamp);
  const startDate = new Date(
    fromDateRaw.getFullYear(),
    fromDateRaw.getMonth(),
    fromDateRaw.getDate(),
    12,
  );

  const startDow = (startDate.getDay() + 6) % 7;
  const gridStart = new Date(startDate);
  gridStart.setDate(gridStart.getDate() - startDow);

  const endDow = (endDate.getDay() + 6) % 7;
  const gridEnd = new Date(endDate);
  gridEnd.setDate(gridEnd.getDate() + (6 - endDow));

  const startKey = formatLocalKey(startDate);
  const weeks: WeekColumn[] = [];
  const dayToWeek = new Map<string, number>();

  const cursor = new Date(gridStart);
  let weekIndex = 0;
  while (cursor.getTime() <= gridEnd.getTime()) {
    const cells: HeatmapCell[] = [];
    for (let dow = 0; dow < 7; dow += 1) {
      const key = formatLocalKey(cursor);
      const outside = key < startKey || key > todayKey;
      const count = outside ? 0 : (countMap.get(key) ?? 0);
      cells.push({
        key,
        count,
        outside,
        year: cursor.getFullYear(),
        month: cursor.getMonth(),
      });
      if (!outside) {
        dayToWeek.set(key, weekIndex);
      }
      cursor.setDate(cursor.getDate() + 1);
    }
    weeks.push({ index: weekIndex, cells });
    weekIndex += 1;
  }

  return {
    weeks,
    dayToWeek,
    activeDays: days.length,
    totalChanges,
  };
}

function buildMonthLabels(visibleWeeks: WeekColumn[]) {
  const labels = new Map<number, string>();
  let lastMonthKey = "";
  let lastMarkedIdx = -99;

  for (let i = 0; i < visibleWeeks.length; i += 1) {
    const firstActive = visibleWeeks[i].cells.find((cell) => !cell.outside);
    if (!firstActive) {
      continue;
    }
    const monthKey = `${firstActive.year}-${firstActive.month}`;
    if (monthKey !== lastMonthKey) {
      if (i - lastMarkedIdx >= 3) {
        labels.set(
          i,
          firstActive.month === 0
            ? `${firstActive.year}`
            : `${firstActive.month + 1}月`,
        );
        lastMarkedIdx = i;
      }
      lastMonthKey = monthKey;
    }
  }
  return labels;
}

function computeLayout(
  hostWidth: number,
  totalWeeks: number,
  embedded: boolean,
) {
  const gap = embedded ? 2 : CELL_GAP;
  const maxCell = embedded ? (hostWidth < 400 ? 9 : 11) : 13;
  const minCell = embedded ? 7 : 9;
  const pitch = embedded ? maxCell + gap : TARGET_PITCH;
  const usableWidth = Math.max(hostWidth - 2, 180);
  const fitWeeks = Math.max(
    MIN_WEEKS,
    Math.min(MAX_WEEKS, Math.floor((usableWidth + gap) / pitch)),
  );
  const visibleCount = Math.min(totalWeeks, fitWeeks);
  const cellSize = Math.max(
    minCell,
    Math.min(
      maxCell,
      Math.floor(
        (usableWidth - (Math.max(visibleCount, 1) - 1) * gap) /
          Math.max(visibleCount, 1),
      ),
    ),
  );
  return { visibleCount, cellSize, gap };
}

function renderGridCell(
  cell: HeatmapCell,
  selectedDay: string | null,
  readOnly: boolean,
  onSelectDay?: (day: string) => void,
) {
  if (cell.outside) {
    return (
      <span
        key={cell.key}
        className={`${classes.cell} ${classes.cellOutside}`}
      />
    );
  }
  if (readOnly) {
    return (
      <span
        key={cell.key}
        title={
          cell.count > 0
            ? `${cell.key} · ${cell.count} 条推分记录`
            : `${cell.key} · 无记录`
        }
        className={`${classes.cell} ${heatClass(cell.count)}`}
      />
    );
  }
  if (cell.count <= 0) {
    return (
      <span
        key={cell.key}
        title={`${cell.key} · 无记录`}
        className={`${classes.cell} ${classes.heat0}`}
      />
    );
  }
  const isSelected = cell.key === selectedDay;
  const cls = [
    classes.cell,
    heatClass(cell.count),
    classes.cellPlayable,
    isSelected ? classes.cellSelected : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <Tooltip
      key={cell.key}
      label={`${cell.key} · ${cell.count} 条推分记录`}
      openDelay={120}
      withArrow
    >
      <button
        type="button"
        data-day={cell.key}
        className={cls}
        aria-label={`${cell.key}，${cell.count} 条推分记录`}
        onClick={() => onSelectDay?.(cell.key)}
      />
    </Tooltip>
  );
}

function HeatmapFooter({
  activeDays,
  totalChanges,
  showPager,
  canPageEarlier,
  canPageNewer,
  loadingMore,
  onPageEarlier,
  onPageNewer,
}: {
  activeDays: number;
  totalChanges: number;
  showPager: boolean;
  canPageEarlier: boolean;
  canPageNewer: boolean;
  loadingMore: boolean;
  onPageEarlier: () => void;
  onPageNewer: () => void;
}) {
  return (
    <div className={classes.footer}>
      <div className={classes.titleGroup}>
        <Text size="xs" fw={600}>
          出勤 {activeDays} 天
        </Text>
        <Text size="xs" c="dimmed">
          {totalChanges} 条推分记录
        </Text>
      </div>

      <div className={classes.rightGroup}>
        <span className={classes.legend}>
          少
          <span className={`${classes.legendSq} ${classes.heat0}`} />
          <span className={`${classes.legendSq} ${classes.heat1}`} />
          <span className={`${classes.legendSq} ${classes.heat2}`} />
          <span className={`${classes.legendSq} ${classes.heat3}`} />
          <span className={`${classes.legendSq} ${classes.heat4}`} />
          多
        </span>

        {showPager ? (
          <Group gap={4} wrap="nowrap">
            <Tooltip label="查看更早" openDelay={300}>
              <ActionIcon
                size="xs"
                variant="default"
                radius="sm"
                aria-label="查看更早热力图"
                disabled={!canPageEarlier}
                loading={loadingMore}
                onClick={onPageEarlier}
              >
                <IconChevronLeft size={12} />
              </ActionIcon>
            </Tooltip>
            <Tooltip label="查看较新" openDelay={300}>
              <ActionIcon
                size="xs"
                variant="default"
                radius="sm"
                aria-label="查看较新热力图"
                disabled={!canPageNewer}
                onClick={onPageNewer}
              >
                <IconChevronRight size={12} />
              </ActionIcon>
            </Tooltip>
          </Group>
        ) : null}
      </div>
    </div>
  );
}

export function ScoreHistoryHeatmap({
  days,
  selectedDay = null,
  dayStartHour,
  loadedFromTimestamp,
  hasEarlier = false,
  loadingMore = false,
  embedded = false,
  readOnly = false,
  hideFooter = false,
  onSelectDay,
  onLoadMore,
  onNavigate,
}: ScoreHistoryHeatmapProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [hostWidth, setHostWidth] = useState(760);
  const [manualAnchor, setManualAnchor] = useState<{
    forDay: string | null;
    endWeek: number;
  } | null>(null);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) {
      return;
    }
    const update = () => {
      const next = Math.floor(el.getBoundingClientRect().width);
      if (next > 0) {
        setHostWidth(next);
      }
    };
    update();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", update);
      return () => window.removeEventListener("resize", update);
    }
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const data = useMemo(
    () => buildWeekColumns(days, dayStartHour, loadedFromTimestamp),
    [dayStartHour, days, loadedFromTimestamp],
  );

  const totalWeeks = data.weeks.length;
  const { visibleCount, cellSize, gap } = computeLayout(
    hostWidth,
    totalWeeks,
    embedded,
  );

  const defaultEndWeek = useMemo(() => {
    const maxEnd = Math.max(0, totalWeeks - 1);
    if (readOnly || !selectedDay) {
      return maxEnd;
    }
    const selectedWeek = data.dayToWeek.get(selectedDay);
    if (selectedWeek === undefined || selectedWeek >= totalWeeks - visibleCount) {
      return maxEnd;
    }
    return Math.min(
      maxEnd,
      Math.max(visibleCount - 1, selectedWeek + Math.floor(visibleCount / 2)),
    );
  }, [data.dayToWeek, readOnly, selectedDay, totalWeeks, visibleCount]);

  const rawEndWeek =
    !readOnly && manualAnchor && manualAnchor.forDay === selectedDay
      ? manualAnchor.endWeek
      : defaultEndWeek;
  const endWeek = Math.max(
    Math.min(visibleCount - 1, Math.max(0, totalWeeks - 1)),
    Math.min(Math.max(0, totalWeeks - 1), rawEndWeek),
  );
  const startWeek = Math.max(0, endWeek - visibleCount + 1);

  const visibleWeeks = useMemo(
    () => data.weeks.slice(startWeek, endWeek + 1),
    [data.weeks, endWeek, startWeek],
  );
  const monthLabels = useMemo(
    () => buildMonthLabels(visibleWeeks),
    [visibleWeeks],
  );

  const canPageEarlier = startWeek > 0 || hasEarlier;
  const canPageNewer = endWeek < totalWeeks - 1;
  const showPager = !readOnly && (totalWeeks > visibleCount || hasEarlier);

  const handlePageEarlier = async () => {
    const step = Math.max(4, Math.floor(visibleCount * 0.75));
    if (startWeek > 0) {
      setManualAnchor({
        forDay: selectedDay,
        endWeek: Math.max(visibleCount - 1, endWeek - step),
      });
      return;
    }
    if (hasEarlier && !loadingMore && onLoadMore) {
      const prevTotal = totalWeeks;
      await onLoadMore();
      setManualAnchor({
        forDay: selectedDay,
        endWeek: Math.max(
          visibleCount - 1,
          prevTotal > 0 ? 52 : visibleCount - 1,
        ),
      });
    }
  };

  const handlePageNewer = () => {
    const step = Math.max(4, Math.floor(visibleCount * 0.75));
    setManualAnchor({
      forDay: selectedDay,
      endWeek: Math.min(totalWeeks - 1, endWeek + step),
    });
  };

  const handleEmbeddedKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!onNavigate) {
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onNavigate();
    }
  };

  const isClickableRoot = readOnly && Boolean(onNavigate);

  return (
    <div
      className={embedded ? classes.embedded : classes.card}
      role={isClickableRoot ? "button" : undefined}
      tabIndex={isClickableRoot ? 0 : undefined}
      onClick={isClickableRoot ? onNavigate : undefined}
      onKeyDown={isClickableRoot ? handleEmbeddedKeyDown : undefined}
    >
      <div
        className={classes.body}
        style={
          {
            "--hm-cell": `${cellSize}px`,
            "--hm-gap": `${gap}px`,
            "--hm-weeks": String(Math.max(visibleWeeks.length, 1)),
          } as CSSProperties
        }
      >
        <div className={classes.weekdayAxis} aria-hidden="true">
          <span />
          <span className={classes.weekdayLabel}>一</span>
          <span />
          <span className={classes.weekdayLabel}>三</span>
          <span />
          <span className={classes.weekdayLabel}>五</span>
          <span />
          <span className={classes.weekdayLabel}>日</span>
        </div>

        <div className={classes.gridHost} ref={hostRef}>
          <div className={classes.monthsRow}>
            {visibleWeeks.map((week, idx) => (
              <span key={week.index} className={classes.monthLabel}>
                {monthLabels.get(idx) ?? ""}
              </span>
            ))}
          </div>

          <div className={classes.grid}>
            {visibleWeeks.flatMap((week) =>
              week.cells.map((cell) =>
                renderGridCell(cell, selectedDay, readOnly, onSelectDay),
              ),
            )}
          </div>
        </div>
      </div>

      {!hideFooter ? (
        <HeatmapFooter
          activeDays={data.activeDays}
          totalChanges={data.totalChanges}
          showPager={showPager}
          canPageEarlier={canPageEarlier}
          canPageNewer={canPageNewer}
          loadingMore={loadingMore}
          onPageEarlier={() => void handlePageEarlier()}
          onPageNewer={handlePageNewer}
        />
      ) : null}
    </div>
  );
}
