import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool, PoolClient } from 'pg';

import { entityIdTimestamp, isEntityId, newEntityId } from './ids';
import { loadPgMigrations, runPgMigrations } from './pg-migrator';
import { buildPgRuntimeOptions } from './pg.config';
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

  it('loads the baseline migration with partitioned score_changes', () => {
    const files = loadPgMigrations();
    expect(files[0]?.name).toBe('0001_initial.sql');
    const sql = files[0].sql;
    expect(sql).toContain('PARTITION BY RANGE ("observed_at")');
    expect(sql).toContain("WHERE status IN ('queued', 'processing')");
    expect(sql).toContain(
      '"user_scores_pkey" PRIMARY KEY("friend_code","music_id","chart_index")',
    );
    expect(files[0].checksum).toMatch(/^[0-9a-f]{64}$/);
  });

  it('builds pool options from discrete env and redacts DATABASE_URL', () => {
    const discrete = buildPgRuntimeOptions(
      configOf({ PG_HOST: 'db', PG_PORT: '6543', PG_PASSWORD: 'secret' }),
    );
    expect(discrete.pool.host).toBe('db');
    expect(discrete.pool.port).toBe(6543);
    expect(discrete.redactedTarget).not.toContain('secret');

    const url = buildPgRuntimeOptions(
      configOf({
        DATABASE_URL: 'postgres://u:topsecret@h:5432/d',
        PG_AUTO_MIGRATE: 'false',
      }),
    );
    expect(url.pool.connectionString).toContain('topsecret');
    expect(url.redactedTarget).toBe('postgres://u:***@h:5432/d');
    expect(url.autoMigrate).toBe(false);
  });

  it('covers every former Mongo TTL collection with a retention rule', () => {
    expect(PG_RETENTION_RULES.map((r) => r.table).sort()).toEqual(
      [
        'auth_sessions',
        'auto_update_runs',
        'auto_update_tasks',
        'jobs',
        'prober_export_jobs',
        'qr_login_attempts',
        'sdgb_jobs',
      ].sort(),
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

    // Per-rule isolation: first table throws, remaining tables still purge using SKIP LOCKED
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
  it('drains stray score_changes_default rows before creating a monthly partition', async () => {
    const executed: string[] = [];
    const release = jest.fn();
    const client = {
      query: jest.fn((sql: string) => {
        executed.push(sql.replace(/\s+/g, ' ').trim());
        if (sql.includes('FROM pg_inherits')) {
          return Promise.resolve({ rows: [] });
        }
        if (sql.includes('to_regclass')) {
          return Promise.resolve({ rows: [{ oid: null }] });
        }
        if (sql.includes('FROM score_changes_default')) {
          if (sql.includes('DELETE FROM score_changes_default')) {
            return Promise.resolve({ rowCount: 2, rows: [] });
          }
          return Promise.resolve({ rows: [{ found: 1 }] });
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
    });
    expect(res.created).toEqual(['score_changes_p2030_05']);
    expect(res.drainedFromDefault).toBe(2);
    expect(
      executed.some((s) =>
        s.includes('LOCK TABLE score_changes_default IN ACCESS EXCLUSIVE MODE'),
      ),
    ).toBe(true);
    expect(
      executed.some((s) => s.includes('DELETE FROM score_changes_default')),
    ).toBe(true);
    expect(
      executed.some((s) =>
        s.includes('INSERT INTO score_changes SELECT * FROM _sc_default_drain'),
      ),
    ).toBe(true);
    expect(release).toHaveBeenCalledWith(false);
  });
});
