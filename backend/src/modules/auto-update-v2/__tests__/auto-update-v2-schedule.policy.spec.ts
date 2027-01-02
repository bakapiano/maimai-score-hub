import { DAY_MS, MINUTE_MS } from '../auto-update-v2.config';
import {
  computeIdleProbeIntervalMs,
  computeProbePriority,
  getCstDateParts,
  getRatingIdleMultiplier,
  isHolidayOrWeekend,
  isSurgeMonitorWindow,
  resolveScheduleCurve,
} from '../services/auto-update-v2-schedule.policy';

describe('AutoUpdateV2SchedulePolicy', () => {
  it('distinguishes CST weekdays, weekends, 2027 official holidays, and makeup workdays', () => {
    // 2027-01-01 (Fri) is New Year official off day -> holiday_weekend
    expect(isHolidayOrWeekend(new Date('2027-01-01T04:00:00Z'))).toBe(true);
    // 2027-01-04 (Mon) normal workday
    expect(isHolidayOrWeekend(new Date('2027-01-04T04:00:00Z'))).toBe(false);
    // 2027-01-09 (Sat) normal weekend
    expect(isHolidayOrWeekend(new Date('2027-01-09T04:00:00Z'))).toBe(true);
    // 2027-01-31 (Sun) Spring Festival makeup workday -> weekday!
    expect(isHolidayOrWeekend(new Date('2027-01-31T04:00:00Z'))).toBe(false);
    // 2027-02-05 (Fri) Spring Festival off day -> holiday_weekend
    expect(isHolidayOrWeekend(new Date('2027-02-05T04:00:00Z'))).toBe(true);
    // 2027-09-26 (Sun) National Day makeup workday -> weekday
    expect(isHolidayOrWeekend(new Date('2027-09-26T04:00:00Z'))).toBe(false);
  });

  it('switches to holiday_weekend curve when boostDayActive or surgeLockedActive is set', () => {
    const mondayMorningCst = new Date('2027-01-04T02:30:00Z'); // 10:30 CST
    expect(getCstDateParts(mondayMorningCst).hour).toBe(10);
    expect(resolveScheduleCurve(mondayMorningCst)).toBe('weekday');
    expect(
      resolveScheduleCurve(mondayMorningCst, { boostDayActive: true }),
    ).toBe('holiday_weekend');
    expect(
      resolveScheduleCurve(mondayMorningCst, { surgeLockedActive: true }),
    ).toBe('holiday_weekend');

    const weekdayMorning = computeIdleProbeIntervalMs({
      now: mondayMorningCst,
      probeMode: 'map',
      rating: 15500,
    });
    const boostMorning = computeIdleProbeIntervalMs({
      now: mondayMorningCst,
      probeMode: 'map',
      rating: 15500,
      boostDayActive: true,
    });
    expect(weekdayMorning).toBe(30 * MINUTE_MS);
    expect(boostMorning).toBe(12 * MINUTE_MS);
  });

  it('applies dormancy decay (15-30d x1.5 cap 90m, >30d 120m) and Rating tier multipliers', () => {
    const peakCst = new Date('2027-01-04T09:00:00Z'); // Mon 17:00 CST
    expect(getRatingIdleMultiplier(16000)).toBe(1.0);
    expect(getRatingIdleMultiplier(14000)).toBe(1.15);
    expect(getRatingIdleMultiplier(12000)).toBe(1.5);

    expect(
      computeIdleProbeIntervalMs({
        now: peakCst,
        probeMode: 'map',
        rating: 15500,
        lastActivityAt: new Date(peakCst.getTime() - 2 * DAY_MS),
      }),
    ).toBe(10 * MINUTE_MS);

    expect(
      computeIdleProbeIntervalMs({
        now: peakCst,
        probeMode: 'map',
        rating: 12000,
        lastActivityAt: new Date(peakCst.getTime() - 2 * DAY_MS),
      }),
    ).toBe(15 * MINUTE_MS);

    expect(
      computeIdleProbeIntervalMs({
        now: peakCst,
        probeMode: 'map',
        rating: 15500,
        lastActivityAt: new Date(peakCst.getTime() - 20 * DAY_MS),
      }),
    ).toBe(15 * MINUTE_MS);

    expect(
      computeIdleProbeIntervalMs({
        now: peakCst,
        probeMode: 'map',
        rating: 15500,
        lastActivityAt: new Date(peakCst.getTime() - 31 * DAY_MS),
      }),
    ).toBe(120 * MINUTE_MS);

    // Night 04:00 CST with 15-30d dormancy caps at 90m
    const nightCst = new Date('2027-01-03T20:00:00Z');
    expect(
      computeIdleProbeIntervalMs({
        now: nightCst,
        probeMode: 'map',
        rating: 12000,
        lastActivityAt: new Date(nightCst.getTime() - 20 * DAY_MS),
      }),
    ).toBe(90 * MINUTE_MS);
  });

  it('orders QPS priority and identifies 10:00-15:00 CST surge window', () => {
    const peak = new Date('2027-01-04T04:00:00Z'); // 12:00 CST
    const night = new Date('2027-01-03T20:00:00Z'); // 04:00 CST
    expect(isSurgeMonitorWindow(peak)).toBe(true);
    expect(isSurgeMonitorWindow(night)).toBe(false);

    const pBurst = computeProbePriority({
      state: 'in_session',
      pllPhase: 'burst',
      now: peak,
    });
    const pBackoff = computeProbePriority({
      state: 'in_session',
      pllPhase: 'queue_backoff',
      now: peak,
    });
    const pIdlePeak = computeProbePriority({
      state: 'idle',
      pllPhase: null,
      now: peak,
    });
    const pIdleNight = computeProbePriority({
      state: 'idle',
      pllPhase: null,
      now: night,
    });
    expect(pBurst).toBeGreaterThan(pBackoff);
    expect(pBackoff).toBeGreaterThan(pIdlePeak);
    expect(pIdlePeak).toBeGreaterThan(pIdleNight);
  });
});
