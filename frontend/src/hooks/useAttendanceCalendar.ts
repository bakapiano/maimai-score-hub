import { useCallback, useEffect, useMemo, useState } from "react";

import { fetchScoreHistoryCalendar } from "../api/scoreChanges";
import type { ScoreHistoryDayOption } from "../pages/score/ScoreHistoryDateSelector";
import {
  readCachedScoreHistoryCalendar,
  readScoreHistorySettings,
  resolveScoreHistoryTimeZone,
  writeCachedScoreHistoryCalendar,
} from "../pages/score/scoreHistoryCalendarCache";
import { initialCalendarRange } from "../pages/score/scoreHistoryTime";

const STALE_MS = 30_000;

type LoadedCalendarState = {
  friendCode: string;
  days: ScoreHistoryDayOption[];
  from: number;
};

export function useAttendanceCalendar(input: {
  token: string | null;
  offline: boolean;
  friendCode?: string | null;
}) {
  const { token, offline, friendCode } = input;
  const timeZone = useMemo(() => resolveScoreHistoryTimeZone(), []);
  const dayStartHour = useMemo(
    () => readScoreHistorySettings().dayStartHour,
    [],
  );
  const initialRange = useMemo(
    () => initialCalendarRange(dayStartHour),
    [dayStartHour],
  );

  const cached = useMemo(
    () => readCachedScoreHistoryCalendar(friendCode, dayStartHour, timeZone),
    [dayStartHour, friendCode, timeZone],
  );

  const [loaded, setLoaded] = useState<LoadedCalendarState | null>(null);
  const [refreshSeq, setRefreshSeq] = useState(0);

  useEffect(() => {
    if (!token || offline || !friendCode) {
      return;
    }
    const existing = readCachedScoreHistoryCalendar(
      friendCode,
      dayStartHour,
      timeZone,
    );
    if (
      refreshSeq === 0 &&
      existing &&
      Date.now() - existing.updatedAt < STALE_MS
    ) {
      return;
    }

    const controller = new AbortController();
    const range = initialCalendarRange(dayStartHour);
    void fetchScoreHistoryCalendar({
      token,
      from: range.from,
      to: range.to,
      timeZone,
      dayStartHour,
      signal: controller.signal,
    })
      .then((result) => {
        const sorted = [...result.days].sort((a, b) =>
          b.day.localeCompare(a.day),
        );
        setLoaded({ friendCode, days: sorted, from: range.from });
        writeCachedScoreHistoryCalendar({
          friendCode,
          dayStartHour,
          timeZone,
          from: range.from,
          days: sorted,
          hasEarlier: result.hasEarlier,
          updatedAt: Date.now(),
        });
      })
      .catch(() => {
        // Non-critical dashboard decoration; keep cached data or stay hidden.
      });

    return () => controller.abort();
  }, [dayStartHour, friendCode, offline, refreshSeq, timeZone, token]);

  const refresh = useCallback(() => {
    setRefreshSeq((value) => value + 1);
  }, []);

  const activeLoaded =
    loaded && loaded.friendCode === friendCode ? loaded : null;
  const days = activeLoaded?.days ?? cached?.days ?? [];
  const from = activeLoaded?.from ?? cached?.from ?? initialRange.from;

  return { days, from, dayStartHour, refresh };
}
