import type { ScoreHistoryDayOption } from "./ScoreHistoryDateSelector";
import {
  DEFAULT_SCORE_HISTORY_SETTINGS,
  type ScoreHistorySettings,
} from "./scoreHistoryTime";

const SETTINGS_KEY = "score_history_settings_v2";
const LEGACY_CALENDAR_CACHE_KEY = "score_history_calendar_cache_v1";
const CALENDAR_CACHE_KEY = "score_history_calendar_cache_v2";
const TIME_ZONE_PATTERN = /^[A-Za-z0-9_+\-/]+$/;

export type CachedScoreHistoryCalendar = {
  friendCode: string;
  dayStartHour: number;
  timeZone: string;
  from: number;
  days: ScoreHistoryDayOption[];
  hasEarlier: boolean;
  updatedAt: number;
};

let memoryCalendarCache: CachedScoreHistoryCalendar | null = null;

export function resolveScoreHistoryTimeZone() {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return tz && TIME_ZONE_PATTERN.test(tz) ? tz : "Etc/UTC";
}

export function readScoreHistorySettings(): ScoreHistorySettings {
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

export function saveScoreHistorySettings(settings: ScoreHistorySettings) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Ignore unavailable local storage.
  }
}

function matchesCacheKey(
  entry: CachedScoreHistoryCalendar | null,
  friendCode: string,
  dayStartHour: number,
  timeZone: string,
) {
  return (
    entry !== null &&
    entry.friendCode === friendCode &&
    entry.dayStartHour === dayStartHour &&
    entry.timeZone === timeZone
  );
}

export function readCachedScoreHistoryCalendar(
  friendCode: string | null | undefined,
  dayStartHour: number,
  timeZone: string,
): CachedScoreHistoryCalendar | null {
  if (!friendCode) {
    return null;
  }
  if (matchesCacheKey(memoryCalendarCache, friendCode, dayStartHour, timeZone)) {
    return memoryCalendarCache;
  }
  try {
    localStorage.removeItem(LEGACY_CALENDAR_CACHE_KEY);
    const parsed = JSON.parse(
      localStorage.getItem(CALENDAR_CACHE_KEY) ?? "null",
    ) as CachedScoreHistoryCalendar | null;
    if (
      parsed &&
      Array.isArray(parsed.days) &&
      typeof parsed.from === "number" &&
      matchesCacheKey(parsed, friendCode, dayStartHour, timeZone)
    ) {
      memoryCalendarCache = parsed;
      return parsed;
    }
  } catch {
    // Ignore invalid storage data.
  }
  return null;
}

export function writeCachedScoreHistoryCalendar(
  entry: CachedScoreHistoryCalendar,
) {
  memoryCalendarCache = entry;
  try {
    localStorage.removeItem(LEGACY_CALENDAR_CACHE_KEY);
    localStorage.setItem(CALENDAR_CACHE_KEY, JSON.stringify(entry));
  } catch {
    // Ignore storage quota errors.
  }
}
