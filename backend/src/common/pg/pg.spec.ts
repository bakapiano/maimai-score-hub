import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool, PoolClient } from 'pg';

import { entityIdTimestamp, isEntityId, newEntityId } from './ids';
import { loadPgMigrations, runPgMigrations } from './pg-migrator';
import { buildPgRuntimeOptions, resolvePgConnectionUrl } from './pg.config';
import { PG_RETENTION_RULES, PgRetentionService } from './pg-retention.service';
import type { PgService } from './pg.service';
import {
  ensureScoreChangePartitions,
  scoreChangePartitionName,
} from './score-change-partitions';

function configOf(values: Record<string, string>) {
  return { get: <T>(key: string) => values[key] as T | undefined };
}

describe('common/pg', () => {
  it('generates sortable ObjectId-compatible ids', () => {
    const a = newEntityId(new Date('2026-12-13T00:00:00Z'));
    const b = newEntityId(new Date('2026-12-13T00:00:01Z'));
    expect(isEntityId(a)).toBe(true);
    expect(a).not.toEqual(b);
    expect(a < b).toBe(true);
    expect(entityIdTimestamp(a)?.toISOString()).toBe(
      '2026-12-13T00:00:00.000Z',
    );
    expect(isEntityId('not-an-id')).toBe(false);
  });

  it('names monthly score_changes partitions in UTC', () => {
    expect(scoreChangePartitionName(new Date(Date.UTC(2026, 6, 1)))).toBe(
      'score_changes_p2026_07',
    );
  });

  it('loads baseline + r1 + r2 + r3 migrations in lexical order', () => {
    const files = loadPgMigrations();
    expect(files[0]?.name).toBe('0001_initial.sql');
    expect(files[1]?.name).toBe('0002_redteam_r1.sql');
    expect(files[2]?.name).toBe('0003_redteam_r2.sql');
    expect(files[3]?.name).toBe('0004_redteam_r3.sql');
    const sql = files[0].sql;
    expect(sql).toContain('PARTITION BY RANGE ("observed_at")');
    expect(sql).toContain("WHERE status IN ('queued', 'processing')");
    expect(sql).toContain(
      '"user_scores_pkey" PRIMARY KEY("friend_code","music_id","chart_index")',
    );
    expect(files[0].checksum).toMatch(/^[0-9a-f]{64}$/);

    const r1 = files[1].sql;
    expect(r1).toContain('CREATE TABLE IF NOT EXISTS "sync_source_receipts"');
    expect(r1).toContain('ADD COLUMN IF NOT EXISTS "legacy_object_id"');
    expect(r1).toContain('ADD COLUMN IF NOT EXISTS "dau_score"');
    expect(r1).toContain(
      'CREATE TABLE IF NOT EXISTS "auto_update_fcfs_staged"',
    );
    expect(r1).toContain('ADD COLUMN IF NOT EXISTS "lease_expires_at"');
    expect(r1).toContain(
      `SET DEFAULT ARRAY['manual_update','qr_identity']::text[]`,
    );

    const r2 = files[2].sql;
    expect(r2).toContain(
      'ADD COLUMN IF NOT EXISTS "friends_snapshot_updated_at"',
    );
    expect(r2).toContain('auto_update_fcfs_staged_friend_code_idx');
    expect(r2).toContain('INSERT INTO "sync_source_receipts"');
    expect(r2).toContain('sdgb_jobs_failed_cleanup_pending_idx');
    expect(r2).toContain('jobs_pending_completion_idx');

    const r3 = files[3].sql;
    expect(r3).toContain('ADD COLUMN IF NOT EXISTS "has_unresolved_charts"');
    expect(r3).toContain('ADD COLUMN IF NOT EXISTS "changed_chart_count"');
    expect(r3).toContain('RAISE EXCEPTION');
    expect(r3).toContain(
      'ADD COLUMN IF NOT EXISTS "friend_profile_updated_at"',
    );
    expect(r3).toContain('CREATE TABLE IF NOT EXISTS "public"."catalog_meta"');
    expect(r3).toContain('auto_update_fcfs_staged_friend_code_fkey');
    expect(r3).toContain('ADD COLUMN IF NOT EXISTS "last_observed_rival_hash"');

    const calendarIdx = files.find(
      (f) => f.name === '0010_score_changes_calendar_idx.sql',
    );
    expect(calendarIdx).toBeDefined();
    expect(calendarIdx?.sql).toContain(
      'CREATE INDEX IF NOT EXISTS "score_changes_friend_calendar_idx"',
    );
    expect(calendarIdx?.sql).toContain(
      `WHERE "changed_fields" <> ARRAY['rating']::text[]`,
    );

    const dropLegacyIdx = files.find(
      (f) => f.name === '0011_drop_score_changes_legacy_timeline_idx.sql',
    );
    expect(dropLegacyIdx).toBeDefined();
    expect(dropLegacyIdx?.sql).toContain(
      'DROP INDEX IF EXISTS "public"."score_changes_friend_legacy_timeline_idx"',
    );
  });
});

describe('common/pg config & retention rules', () => {
  it('builds pool options from discrete env, ignores empty DATABASE_URL, and redacts URLs (A05)', () => {
    const discrete = buildPgRuntimeOptions(
      configOf({
        DATABASE_URL: '   ',
        PG_URL: '',
        PG_HOST: 'db',
        PG_PORT: '6543',
        PG_PASSWORD: 'secret',
      }),
    );
    expect(discrete.pool.connectionString).toBeUndefined();
    expect(discrete.pool.host).toBe('db');
    expect(discrete.pool.port).toBe(6543);
    expect(discrete.redactedTarget).not.toContain('secret');

    expect(
      resolvePgConnectionUrl({
        DATABASE_URL: '',
        PG_URL: '  ',
        PG_HOST: 'postgres',
        PG_PORT: '5432',
        PG_DB: 'maimai_web',
        PG_USER: 'maimai',
        PG_PASSWORD: 'p@ss',
      }),
    ).toBe('postgres://maimai:p%40ss@postgres:5432/maimai_web');

    const url = buildPgRuntimeOptions(
      configOf({
        DATABASE_URL: '  postgres://u:topsecret@h:5432/d  ',
        PG_AUTO_MIGRATE: 'false',
      }),
    );
    expect(url.pool.connectionString).toBe('postgres://u:topsecret@h:5432/d');
    expect(url.redactedTarget).toBe('postgres://u:***@h:5432/d');
    expect(url.autoMigrate).toBe(false);
  });

  it('covers every TTL + FCFS staging table with terminal-state retention guards (A14)', () => {
    expect(PG_RETENTION_RULES.map((r) => r.table).sort()).toEqual(
      [
        'auth_sessions',
        'auto_update_fcfs_staged',
        'auto_update_runs',
        'auto_update_tasks',
        'auto_update_v2_events',
        'jobs',
        'prober_export_jobs',
        'qr_login_attempts',
        'sdgb_jobs',
      ].sort(),
    );
    const byTable = new Map(PG_RETENTION_RULES.map((r) => [r.table, r.where]));
    expect(byTable.get('sdgb_jobs')).toContain(
      `status IN ('completed', 'failed')`,
    );
    expect(byTable.get('sdgb_jobs')).toContain(`executing = false`);
    expect(byTable.get('sdgb_jobs')).toContain(
      `cleanup_status IN ('not_required', 'succeeded')`,
    );
    expect(byTable.get('jobs')).toContain(
      `status IN ('completed', 'failed', 'canceled')`,
    );
    expect(byTable.get('jobs')).toContain(`completion_pending = false`);
    expect(byTable.get('auto_update_tasks')).toContain(
      `status IN ('completed', 'failed', 'canceled')`,
    );
    expect(byTable.get('prober_export_jobs')).toContain(
      `status IN ('completed', 'partial_failed', 'failed', 'skipped')`,
    );
  });
});

describe('common/pg hardening', () => {
  it('disables statement_timeout in runPgMigrations and destroys client on rollback failure', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'pg-mig-test-'));
    try {
      writeFileSync(join(tmpDir, '0001_fail.sql'), 'CREATE TABLE x (id int);');
      const queries: string[] = [];
      const release = jest.fn();
      const fakeClient = {
        query: jest.fn((sql: string) => {
          queries.push(sql.trim());
          if (sql.includes('pg_try_advisory_lock')) {
            return Promise.resolve({ rows: [{ locked: true }] });
          }
          if (sql.includes('CREATE TABLE x')) {
            return Promise.reject(new Error('DDL syntax boom'));
          }
          if (sql.trim() === 'ROLLBACK') {
            return Promise.reject(new Error('connection terminated'));
          }
          return Promise.resolve({ rows: [] });
        }),
        release,
      };
      const fakePool = {
        connect: jest.fn(() => Promise.resolve(fakeClient)),
      } as unknown as Pool;

      await expect(runPgMigrations(fakePool, tmpDir)).rejects.toThrow(
        /DDL syntax boom/,
      );
      expect(queries).toContain('SET LOCAL statement_timeout = 0');
      // Client must be destroyed (release(true)) when ROLLBACK fails, and unlock skipped
      expect(release).toHaveBeenCalledWith(true);
      expect(queries.some((q) => q.includes('pg_advisory_unlock'))).toBe(false);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('polls pg_try_advisory_lock until acquired and times out cleanly when held (A15)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'pg-mig-lock-'));
    try {
      writeFileSync(join(tmpDir, '0001_ok.sql'), 'SELECT 1;');
      let attempts = 0;
      const client = {
        query: jest.fn((sql: string) => {
          if (sql.includes('pg_try_advisory_lock')) {
            attempts += 1;
            return Promise.resolve({ rows: [{ locked: attempts >= 3 }] });
          }
          return Promise.resolve({ rows: [] });
        }),
        release: jest.fn(),
      };
      const pool = {
        connect: jest.fn(() => Promise.resolve(client)),
      } as unknown as Pool;

      const res = await runPgMigrations(pool, tmpDir, {
        lockTimeoutMs: 2000,
        pollIntervalMs: 5,
      });
      expect(attempts).toBe(3);
      expect(res.applied).toEqual(['0001_ok.sql']);

      // Always busy -> fails with bounded timeout error
      const busyClient = {
        query: jest.fn(() => Promise.resolve({ rows: [{ locked: false }] })),
        release: jest.fn(),
      };
      const busyPool = {
        connect: jest.fn(() => Promise.resolve(busyClient)),
      } as unknown as Pool;
      await expect(
        runPgMigrations(busyPool, tmpDir, {
          lockTimeoutMs: 30,
          pollIntervalMs: 5,
        }),
      ).rejects.toThrow(/Timed out waiting for pg_schema_migrations/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('skips retention when advisory lock is held and isolates per-rule failures', async () => {
    const releaseBusy = jest.fn();
    const busyClient = {
      query: jest.fn(() => Promise.resolve({ rows: [{ locked: false }] })),
      release: releaseBusy,
    } as unknown as PoolClient;
    const svcBusy = new PgRetentionService({
      pool: { connect: jest.fn(() => Promise.resolve(busyClient)) },
    } as unknown as PgService);
    expect(await svcBusy.purgeExpired()).toEqual({});
    expect(releaseBusy).toHaveBeenCalledWith(false);
  });
});

describe('common/pg retention per-rule isolation', () => {
  it('isolates per-rule failures and uses ctid + FOR UPDATE SKIP LOCKED', async () => {
    const executedSql: string[] = [];
    const releaseOk = jest.fn();
    const okClient = {
      query: jest.fn((sql: string) => {
        executedSql.push(sql);
        if (sql.includes('pg_try_advisory_lock')) {
          return Promise.resolve({ rows: [{ locked: true }] });
        }
        if (sql.includes('DELETE FROM auth_sessions')) {
          return Promise.reject(new Error('simulated lock timeout'));
        }
        if (sql.includes('DELETE FROM')) {
          return Promise.resolve({ rowCount: 3 });
        }
        return Promise.resolve({ rows: [] });
      }),
      release: releaseOk,
    } as unknown as PoolClient;
    const svc = new PgRetentionService({
      pool: { connect: jest.fn(() => Promise.resolve(okClient)) },
    } as unknown as PgService);

    const purged = await svc.purgeExpired();
    expect(purged.auth_sessions).toBeUndefined();
    expect(purged.jobs).toBe(3);
    expect(purged.prober_export_jobs).toBe(3);
    expect(
      executedSql.some(
        (s) => s.includes('FOR UPDATE SKIP LOCKED') && s.includes('ctid'),
      ),
    ).toBe(true);
    expect(
      executedSql.some((s) => s.includes('SET LOCAL statement_timeout = 0')),
    ).toBe(true);
    expect(executedSql.some((s) => s.includes('pg_advisory_unlock'))).toBe(
      true,
    );
    expect(releaseOk).toHaveBeenCalledWith(false);
  });
});

describe('common/pg score-change-partitions drain', () => {
  it('locks parent before default child, uses ATTACH PARTITION + strict reinsert, and retries lock timeout (A11/A12)', async () => {
    const executed: string[] = [];
    const release = jest.fn();
    let lockAttempts = 0;
    const client = {
      query: jest.fn((sql: string) => {
        const norm = sql.replace(/\s+/g, ' ').trim();
        executed.push(norm);
        if (sql.includes('FROM pg_inherits')) {
          return Promise.resolve({ rows: [] });
        }
        if (sql.includes('to_regclass')) {
          return Promise.resolve({ rows: [{ oid: null }] });
        }
        if (sql.includes('LOCK TABLE public.score_changes_default')) {
          lockAttempts += 1;
          if (lockAttempts === 1) {
            return Promise.reject(
              Object.assign(
                new Error('canceling statement due to lock timeout'),
                {
                  code: '55P03',
                },
              ),
            );
          }
          return Promise.resolve({ rows: [] });
        }
        if (sql.includes('DELETE FROM public.score_changes_default')) {
          return Promise.resolve({ rowCount: 2, rows: [] });
        }
        if (sql.includes('FROM public.score_changes_default')) {
          return Promise.resolve({ rows: [{ found: 1 }] });
        }
        if (sql.includes('HAVING count(*) > 1')) {
          return Promise.resolve({ rows: [] });
        }
        if (
          sql.includes(
            'INSERT INTO public.score_changes_p2030_05 SELECT * FROM _sc_default_drain',
          )
        ) {
          return Promise.resolve({ rowCount: 2, rows: [] });
        }
        return Promise.resolve({ rows: [], rowCount: 0 });
      }),
      release,
    } as unknown as PoolClient;
    const pool = {
      connect: jest.fn(() => Promise.resolve(client)),
    } as unknown as Pool;

    const res = await ensureScoreChangePartitions(pool, {
      from: new Date('2030-05-01T00:00:00Z'),
      to: new Date('2030-05-01T00:00:00Z'),
      lockTimeoutMs: 1500,
      retryDelayMs: 5,
    });
    expect(lockAttempts).toBe(2);
    expect(res.created).toEqual(['score_changes_p2030_05']);
    expect(res.drainedFromDefault).toBe(2);

    const parentLockIdx = executed.lastIndexOf(
      'LOCK TABLE ONLY public.score_changes IN SHARE UPDATE EXCLUSIVE MODE',
    );
    const childLockIdx = executed.lastIndexOf(
      'LOCK TABLE public.score_changes_default IN ACCESS EXCLUSIVE MODE',
    );
    expect(parentLockIdx).toBeGreaterThan(-1);
    expect(childLockIdx).toBeGreaterThan(parentLockIdx);
    expect(executed).toContain(`SET LOCAL lock_timeout = '1500ms'`);
    expect(
      executed.some((s) =>
        s.includes(
          'ALTER TABLE public.score_changes ATTACH PARTITION public.score_changes_p2030_05',
        ),
      ),
    ).toBe(true);
    expect(
      executed.some((s) =>
        s.includes(
          'CREATE TABLE public.score_changes_p2030_05 (LIKE public.score_changes',
        ),
      ),
    ).toBe(true);
    expect(executed.some((s) => s.includes("AND n.nspname = 'public'"))).toBe(
      true,
    );
    expect(executed.some((s) => s.includes('ON CONFLICT DO NOTHING'))).toBe(
      false,
    );
    expect(release).toHaveBeenCalledWith(false);
  });
});

describe('common/pg score-change-partitions conflict rollback (A11)', () => {
  it('aborts and rolls back when drained rows have conflicting source keys (A11)', async () => {
    const executed: string[] = [];
    const client = {
      query: jest.fn((sql: string) => {
        executed.push(sql.replace(/\s+/g, ' ').trim());
        if (sql.includes('FROM pg_inherits')) {
          return Promise.resolve({ rows: [] });
        }
        if (sql.includes('to_regclass')) {
          return Promise.resolve({ rows: [{ oid: null }] });
        }
        if (sql.includes('DELETE FROM public.score_changes_default')) {
          return Promise.resolve({ rowCount: 2, rows: [] });
        }
        if (sql.includes('FROM public.score_changes_default')) {
          return Promise.resolve({ rows: [{ found: 1 }] });
        }
        if (sql.includes('HAVING count(*) > 1')) {
          return Promise.resolve({
            rows: [
              {
                source_type: 'dxnet_update_score',
                source_id: 'job-1',
                music_id: '100',
                chart_index: 3,
                cnt: '2',
              },
            ],
          });
        }
        return Promise.resolve({ rows: [], rowCount: 0 });
      }),
      release: jest.fn(),
    } as unknown as PoolClient;
    const pool = {
      connect: jest.fn(() => Promise.resolve(client)),
    } as unknown as Pool;

    await expect(
      ensureScoreChangePartitions(pool, {
        from: new Date('2030-05-01T00:00:00Z'),
        to: new Date('2030-05-01T00:00:00Z'),
      }),
    ).rejects.toThrow(/dxnet_update_score\/job-1\/100:3/);
    expect(executed).toContain('ROLLBACK');
  });

  it('rejects a detached standalone table with the same partition name (A-R2-21)', async () => {
    const client = {
      query: jest.fn((sql: string) => {
        if (sql.includes('FROM pg_inherits')) {
          return Promise.resolve({ rows: [] });
        }
        if (sql.includes('to_regclass')) {
          return Promise.resolve({ rows: [{ oid: '99999' }] });
        }
        return Promise.resolve({ rows: [], rowCount: 0 });
      }),
      release: jest.fn(),
    } as unknown as PoolClient;
    const pool = {
      connect: jest.fn(() => Promise.resolve(client)),
    } as unknown as Pool;

    await expect(
      ensureScoreChangePartitions(pool, {
        from: new Date('2030-05-01T00:00:00Z'),
        to: new Date('2030-05-01T00:00:00Z'),
      }),
    ).rejects.toThrow(/Detached relation public\.score_changes_p2030_05/);
  });
});
