import { loadPgMigrations } from './pg-migrator';
import { buildPgRuntimeOptions } from './pg.config';
import { entityIdTimestamp, isEntityId, newEntityId } from './ids';
import { PG_RETENTION_RULES } from './pg-retention.service';
import { scoreChangePartitionName } from './score-change-partitions';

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
