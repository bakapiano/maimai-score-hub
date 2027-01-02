import { DAY_MS, HOUR_MS, MINUTE_MS } from '../auto-update-v2.config';
import { CN_HOLIDAYS_2027 } from '../data/cn-holidays-2027';

export type ScheduleCurveKind = 'weekday' | 'holiday_weekend';

const CST_OFFSET_MS = 8 * HOUR_MS;

/**
 * 24-hour CST IDLE base interval curves (in minutes).
 * Sweet-spot defaults from docs/specs/auto-update-v2/README.md §5.2:
 * - weekday: low-value 00:00-09:59 at 60-75m, transition 20-30m, peak 12:00-21:59 at 10m
 * - holiday_weekend: early ramp from 10:00 at 10-12m through 21:59, 22:00-23:59 at 20m
 */
export const WEEKDAY_IDLE_MINUTES: readonly number[] = [
  60, // 00
  60, // 01
  75, // 02
  75, // 03
  75, // 04
  75, // 05
  75, // 06
  75, // 07
  60, // 08
  60, // 09
  30, // 10
  20, // 11
  10, // 12
  10, // 13
  10, // 14
  10, // 15
  10, // 16
  10, // 17
  10, // 18
  10, // 19
  10, // 20
  10, // 21
  20, // 22
  30, // 23
];

export const HOLIDAY_WEEKEND_IDLE_MINUTES: readonly number[] = [
  60, // 00
  60, // 01
  75, // 02
  75, // 03
  75, // 04
  75, // 05
  75, // 06
  75, // 07
  60, // 08
  60, // 09
  12, // 10
  10, // 11
  10, // 12
  10, // 13
  10, // 14
  10, // 15
  10, // 16
  10, // 17
  10, // 18
  10, // 19
  10, // 20
  10, // 21
  20, // 22
  30, // 23
];

export interface CstDateParts {
  dateKey: string; // YYYY-MM-DD in CST
  hour: number; // 0..23
  minute: number; // 0..59
  dayOfWeek: number; // 0 = Sun .. 6 = Sat
}

export function getCstDateParts(now: Date): CstDateParts {
  const shifted = new Date(now.getTime() + CST_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const day = String(shifted.getUTCDate()).padStart(2, '0');
  return {
    dateKey: `${year}-${month}-${day}`,
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    dayOfWeek: shifted.getUTCDay(),
  };
}

export function getNextCstMidnight(now: Date): Date {
  const shifted = new Date(now.getTime() + CST_OFFSET_MS);
  const nextMidnightShifted = Date.UTC(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth(),
    shifted.getUTCDate() + 1,
    0,
    0,
    0,
    0,
  );
  return new Date(nextMidnightShifted - CST_OFFSET_MS);
}

export function isHolidayOrWeekend(
  now: Date,
  options?: {
    boostDayActive?: boolean;
    surgeLockedActive?: boolean;
    holidays?: Readonly<Record<string, boolean>>;
  },
): boolean {
  if (options?.boostDayActive || options?.surgeLockedActive) {
    return true;
  }
  const { dateKey, dayOfWeek } = getCstDateParts(now);
  const holidays = options?.holidays ?? CN_HOLIDAYS_2027;
  if (Object.prototype.hasOwnProperty.call(holidays, dateKey)) {
    return Boolean(holidays[dateKey]);
  }
  return dayOfWeek === 0 || dayOfWeek === 6;
}

export function resolveScheduleCurve(
  now: Date,
  options?: {
    boostDayActive?: boolean;
    surgeLockedActive?: boolean;
    holidays?: Readonly<Record<string, boolean>>;
  },
): ScheduleCurveKind {
  return isHolidayOrWeekend(now, options) ? 'holiday_weekend' : 'weekday';
}

export function getRatingIdleMultiplier(
  rating: number | null | undefined,
): number {
  if (typeof rating !== 'number' || !Number.isFinite(rating)) {
    return 1.0;
  }
  if (rating >= 15000) {
    return 1.0;
  }
  if (rating >= 13000) {
    return 1.15;
  }
  return 1.5;
}

export interface IdleIntervalInput {
  now: Date;
  probeMode: 'map' | 'rival';
  lastActivityAt?: Date | null;
  rating?: number | null;
  boostDayActive?: boolean;
  surgeLockedActive?: boolean;
  holidays?: Readonly<Record<string, boolean>>;
}

/**
 * Pure IDLE interval calculator.
 * - Uses dual 24h CST curves (weekday vs holiday_weekend)
 * - Applies dormancy decay: 15-30d -> x1.5 (cap 90m), >30d -> 120m
 * - Applies Rating tier multiplier ONLY in IDLE state
 * - Deliberately applies NO post-session cooldown penalty (18.4% return within 12h)
 */
export function computeIdleProbeIntervalMs(input: IdleIntervalInput): number {
  const { now, probeMode, lastActivityAt, rating } = input;

  if (lastActivityAt) {
    const inactiveMs = now.getTime() - lastActivityAt.getTime();
    if (inactiveMs > 30 * DAY_MS) {
      return 120 * MINUTE_MS;
    }
  }

  const curve = resolveScheduleCurve(now, {
    boostDayActive: input.boostDayActive,
    surgeLockedActive: input.surgeLockedActive,
    holidays: input.holidays,
  });
  const { hour } = getCstDateParts(now);
  const table =
    curve === 'holiday_weekend'
      ? HOLIDAY_WEEKEND_IDLE_MINUTES
      : WEEKDAY_IDLE_MINUTES;
  const baseMinutes = table[hour] ?? 60;

  let intervalMs = baseMinutes * MINUTE_MS;
  intervalMs = Math.round(intervalMs * getRatingIdleMultiplier(rating));

  if (lastActivityAt) {
    const inactiveMs = now.getTime() - lastActivityAt.getTime();
    if (inactiveMs >= 15 * DAY_MS && inactiveMs <= 30 * DAY_MS) {
      intervalMs = Math.min(90 * MINUTE_MS, Math.round(intervalMs * 1.5));
    }
  }

  const floorMs = probeMode === 'map' ? 9 * MINUTE_MS : 8 * MINUTE_MS;
  return Math.max(floorMs, intervalMs);
}

/**
 * Priority score for SDGB QPS budget arbitration. Higher runs first.
 * Order: burst/syncing > queue_backoff > cooling > IDLE peak > IDLE night.
 */
export function computeProbePriority(input: {
  state: 'idle' | 'in_session' | 'cooling';
  pllPhase: 'dead_zone' | 'syncing' | 'burst' | 'queue_backoff' | null;
  now: Date;
}): number {
  if (input.state === 'in_session') {
    if (input.pllPhase === 'burst' || input.pllPhase === 'syncing') {
      return 100;
    }
    if (input.pllPhase === 'queue_backoff') {
      return 80;
    }
    return 70;
  }
  if (input.state === 'cooling') {
    return 50;
  }
  const { hour } = getCstDateParts(input.now);
  return hour >= 10 && hour <= 22 ? 30 : 10;
}

export function isSurgeMonitorWindow(now: Date): boolean {
  const { hour } = getCstDateParts(now);
  return hour >= 10 && hour < 15;
}
