import { resolveAutoUpdateCohort } from '../services/auto-update-cohort.router';

describe('AutoUpdateCohortRouter', () => {
  it('enforces precedence: enabled=false > denylist > allowlist > rolloutPercent', () => {
    const base = {
      enabled: true,
      allowlist: new Set(['fc-allow']),
      denylist: new Set(['fc-deny', 'fc-allow']),
      rolloutPercent: 100,
    };
    expect(
      resolveAutoUpdateCohort('fc-allow', { ...base, enabled: false }),
    ).toBe('v1');
    expect(resolveAutoUpdateCohort('fc-deny', base)).toBe('v1');
    // denylist beats allowlist
    expect(resolveAutoUpdateCohort('fc-allow', base)).toBe('v1');
    expect(
      resolveAutoUpdateCohort('fc-allow', {
        ...base,
        denylist: new Set(),
        rolloutPercent: 0,
      }),
    ).toBe('v2');
  });

  it('deterministically assigns ~10% and ~50% buckets across 5000 friendCodes', () => {
    const fcs = Array.from({ length: 5000 }, (_, i) => `100000000${10000 + i}`);
    const count = (pct: number) =>
      fcs.filter(
        (fc) =>
          resolveAutoUpdateCohort(fc, {
            enabled: true,
            allowlist: new Set(),
            denylist: new Set(),
            rolloutPercent: pct,
          }) === 'v2',
      ).length;

    const c10 = count(10);
    const c50 = count(50);
    expect(c10).toBeGreaterThan(400);
    expect(c10).toBeLessThan(600);
    expect(c50).toBeGreaterThan(2300);
    expect(c50).toBeLessThan(2700);
  });
});
