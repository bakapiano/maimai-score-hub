import {
  ActionIcon,
  Button,
  Popover,
  Text,
  Tooltip,
} from "@mantine/core";
import {
  IconCalendar,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
} from "@tabler/icons-react";
import { useMemo, useState } from "react";

import classes from "./ScoreHistoryDateSelector.module.css";

export type ScoreHistoryDayOption = {
  day: string;
  count: number;
};

type ScoreHistoryDateSelectorProps = {
  days: ScoreHistoryDayOption[];
  selectedDay: string | null;
  onChange: (day: string) => void;
  hasEarlier: boolean;
  loadingMore: boolean;
  loadedFromTimestamp: number;
  onLoadMore: () => Promise<ScoreHistoryDayOption[] | null>;
};

const WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"];
const WEEKDAY_LABELS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

function parseDayKey(day: string) {
  const [year, month, date] = day.split("-").map(Number);
  return { year, month, date };
}

function formatTriggerLabel(day: string | null) {
  if (!day) {
    return "暂无出勤记录";
  }
  const { year, month, date } = parseDayKey(day);
  const currentYear = new Date().getFullYear();
  const weekday = WEEKDAY_LABELS[new Date(year, month - 1, date, 12).getDay()];
  const mm = String(month).padStart(2, "0");
  const dd = String(date).padStart(2, "0");
  return year === currentYear
    ? `${month}月${dd}日 ${weekday}`
    : `${year}/${mm}/${dd} ${weekday}`;
}

function formatQuickPillLabel(day: string) {
  const { year, month, date } = parseDayKey(day);
  const currentYear = new Date().getFullYear();
  const mm = String(month).padStart(2, "0");
  const dd = String(date).padStart(2, "0");
  return year === currentYear
    ? `${mm}/${dd}`
    : `${String(year).slice(2)}/${mm}/${dd}`;
}

function heatClass(count: number) {
  if (count <= 0) {
    return "";
  }
  if (count <= 6) {
    return classes.heat1;
  }
  if (count <= 14) {
    return classes.heat2;
  }
  return classes.heat3;
}

function buildMonthCells(year: number, monthIndex: number) {
  const firstDow = new Date(year, monthIndex, 1).getDay();
  const leadingEmpty = (firstDow + 6) % 7;
  const daysInMonth = new Date(year, monthIndex + 1, 0).getDate();
  const cells: Array<{ key: string; date: number } | null> = [];
  for (let i = 0; i < leadingEmpty; i += 1) {
    cells.push(null);
  }
  const mm = String(monthIndex + 1).padStart(2, "0");
  for (let d = 1; d <= daysInMonth; d += 1) {
    const dd = String(d).padStart(2, "0");
    cells.push({ key: `${year}-${mm}-${dd}`, date: d });
  }
  return cells;
}

function initialMonthState(selectedDay: string | null) {
  if (selectedDay) {
    const { year, month } = parseDayKey(selectedDay);
    return { year, monthIndex: month - 1 };
  }
  const now = new Date();
  return { year: now.getFullYear(), monthIndex: now.getMonth() };
}

function CalendarMonthView({
  viewYear,
  viewMonthIndex,
  dayCountMap,
  selectedDay,
  recentDays,
  hasEarlier,
  loadingMore,
  canGoNextMonth,
  onPrevMonth,
  onNextMonth,
  onSelectDay,
  onLoadMore,
}: {
  viewYear: number;
  viewMonthIndex: number;
  dayCountMap: Map<string, number>;
  selectedDay: string | null;
  recentDays: ScoreHistoryDayOption[];
  hasEarlier: boolean;
  loadingMore: boolean;
  canGoNextMonth: boolean;
  onPrevMonth: () => void;
  onNextMonth: () => void;
  onSelectDay: (day: string) => void;
  onLoadMore: () => void;
}) {
  const cells = useMemo(
    () => buildMonthCells(viewYear, viewMonthIndex),
    [viewYear, viewMonthIndex],
  );
  const monthStats = useMemo(() => {
    let playDays = 0;
    let totalChanges = 0;
    for (const cell of cells) {
      if (!cell) {
        continue;
      }
      const cnt = dayCountMap.get(cell.key) ?? 0;
      if (cnt > 0) {
        playDays += 1;
        totalChanges += cnt;
      }
    }
    return { playDays, totalChanges };
  }, [cells, dayCountMap]);

  return (
    <div className={classes.popoverContent}>
      <div className={classes.calHeader}>
        <ActionIcon
          variant="default"
          size="sm"
          radius="md"
          aria-label="上个月"
          loading={loadingMore}
          onClick={onPrevMonth}
        >
          <IconChevronLeft size={14} />
        </ActionIcon>
        <div className={classes.calTitleWrap}>
          <Text size="sm" fw={700}>
            {viewYear}年{viewMonthIndex + 1}月
          </Text>
          <Text size="xs" c="dimmed">
            出勤 {monthStats.playDays} 天
          </Text>
        </div>
        <ActionIcon
          variant="default"
          size="sm"
          radius="md"
          aria-label="下个月"
          disabled={!canGoNextMonth}
          onClick={onNextMonth}
        >
          <IconChevronRight size={14} />
        </ActionIcon>
      </div>

      <div className={classes.calWeekdays}>
        {WEEKDAYS.map((wk) => (
          <span key={wk} className={classes.calWeekday}>
            {wk}
          </span>
        ))}
      </div>

      <div className={classes.calGrid}>
        {cells.map((cell, index) => {
          if (!cell) {
            return (
              <span
                key={`empty-${index}`}
                className={`${classes.calCell} ${classes.calCellEmpty}`}
              />
            );
          }
          const count = dayCountMap.get(cell.key) ?? 0;
          const isSelected = cell.key === selectedDay;
          const cellClass = [
            classes.calCell,
            count > 0 ? classes.calCellPlayable : classes.calCellMuted,
            heatClass(count),
            isSelected ? classes.calCellSelected : "",
          ]
            .filter(Boolean)
            .join(" ");

          if (count <= 0) {
            return (
              <button
                key={cell.key}
                type="button"
                disabled
                className={cellClass}
              >
                <span>{cell.date}</span>
              </button>
            );
          }

          return (
            <Tooltip
              key={cell.key}
              label={`${cell.key} · ${count} 条推分记录`}
              openDelay={180}
              withArrow
            >
              <button
                type="button"
                className={cellClass}
                onClick={() => onSelectDay(cell.key)}
              >
                <span>{cell.date}</span>
                <span className={classes.calCellCount}>{count}</span>
              </button>
            </Tooltip>
          );
        })}
      </div>

      {recentDays.length > 0 ? (
        <div className={classes.quickRecent}>
          <Text
            size="xs"
            c="dimmed"
            style={{ alignSelf: "center", marginRight: 2 }}
          >
            最近
          </Text>
          {recentDays.map((item) => (
            <Button
              key={item.day}
              size="compact-xs"
              radius="sm"
              variant={item.day === selectedDay ? "filled" : "light"}
              color={item.day === selectedDay ? "blue" : "gray"}
              onClick={() => onSelectDay(item.day)}
            >
              {formatQuickPillLabel(item.day)}
            </Button>
          ))}
        </div>
      ) : null}

      <div className={classes.calFooter}>
        {hasEarlier ? (
          <Button
            size="compact-xs"
            variant="subtle"
            loading={loadingMore}
            onClick={onLoadMore}
          >
            加载更早年份
          </Button>
        ) : (
          <Text size="xs" c="dimmed">
            本月 {monthStats.totalChanges} 条推分记录
          </Text>
        )}
        <span className={classes.legend}>
          少
          <span className={`${classes.legendSq} ${classes.heat1}`} />
          <span className={`${classes.legendSq} ${classes.heat2}`} />
          <span className={`${classes.legendSq} ${classes.heat3}`} />
          多
        </span>
      </div>
    </div>
  );
}

export function ScoreHistoryDateSelector({
  days,
  selectedDay,
  onChange,
  hasEarlier,
  loadingMore,
  loadedFromTimestamp,
  onLoadMore,
}: ScoreHistoryDateSelectorProps) {
  const [opened, setOpened] = useState(false);
  const [viewMonth, setViewMonth] = useState(() =>
    initialMonthState(selectedDay),
  );

  const dayCountMap = useMemo(
    () => new Map(days.map((item) => [item.day, item.count])),
    [days],
  );
  const recentDays = useMemo(() => days.slice(0, 4), [days]);

  const now = new Date();
  const canGoNextMonth =
    viewMonth.year < now.getFullYear() ||
    (viewMonth.year === now.getFullYear() &&
      viewMonth.monthIndex < now.getMonth());

  const handlePrevMonth = () => {
    const targetMonthIndex =
      viewMonth.monthIndex === 0 ? 11 : viewMonth.monthIndex - 1;
    const targetYear =
      viewMonth.monthIndex === 0 ? viewMonth.year - 1 : viewMonth.year;
    setViewMonth({ year: targetYear, monthIndex: targetMonthIndex });

    const monthStartTs = new Date(targetYear, targetMonthIndex, 1).getTime();
    if (monthStartTs < loadedFromTimestamp && hasEarlier && !loadingMore) {
      void onLoadMore();
    }
  };

  const handleNextMonth = () => {
    if (!canGoNextMonth) {
      return;
    }
    const targetMonthIndex =
      viewMonth.monthIndex === 11 ? 0 : viewMonth.monthIndex + 1;
    const targetYear =
      viewMonth.monthIndex === 11 ? viewMonth.year + 1 : viewMonth.year;
    setViewMonth({ year: targetYear, monthIndex: targetMonthIndex });
  };

  const handleSelectDay = (day: string) => {
    onChange(day);
    setOpened(false);
  };

  return (
    <div className={classes.root}>
      <Popover
        opened={opened}
        onChange={setOpened}
        position="bottom-start"
        shadow="md"
        radius="md"
        withinPortal
      >
        <Popover.Target>
          <Button
            size="xs"
            variant="default"
            className={classes.trigger}
            leftSection={<IconCalendar size={14} />}
            rightSection={<IconChevronDown size={13} />}
            onClick={() => {
              if (!opened && selectedDay) {
                const { year, month } = parseDayKey(selectedDay);
                setViewMonth({ year, monthIndex: month - 1 });
              }
              setOpened((value) => !value);
            }}
          >
            <span className={classes.triggerLabel}>
              {formatTriggerLabel(selectedDay)}
            </span>
          </Button>
        </Popover.Target>
        <Popover.Dropdown p="sm">
          <CalendarMonthView
            viewYear={viewMonth.year}
            viewMonthIndex={viewMonth.monthIndex}
            dayCountMap={dayCountMap}
            selectedDay={selectedDay}
            recentDays={recentDays}
            hasEarlier={hasEarlier}
            loadingMore={loadingMore}
            canGoNextMonth={canGoNextMonth}
            onPrevMonth={handlePrevMonth}
            onNextMonth={handleNextMonth}
            onSelectDay={handleSelectDay}
            onLoadMore={() => void onLoadMore()}
          />
        </Popover.Dropdown>
      </Popover>
    </div>
  );
}
