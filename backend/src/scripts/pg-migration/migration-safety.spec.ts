import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool, PoolClient } from 'pg';

import {
  DXNET_V2_CUTOVER_KEY,
  runDeployReadiness,
} from '../migrate-dxnet-routing-indexes';
import {
  MONGO_TO_PG_CUTOVER_KEY,
  parseMigrateArgs,
} from '../migrate-mongo-to-pg';
import {
  applyWinningSyncOverrides,
  parseBulkCliArgs,
  preflightBulkArchiveLoad,
} from './bulk-copy-loader';
import { parseLoadtestArgs } from './loadtest-pg';
import { StreamingUserScoresDigest } from './transform';

function makeReadinessFakePool(opts: {
  hasCutoverMarker: boolean;
  hasV2Marker: boolean;
  activeLegacyJobs: number;
  onlineBots: string[];
}) {
  const queries: string[] = [];
  const handleQuery = (sql: string, params?: unknown[]) => {
    queries.push(sql.replace(/\s+/g, ' ').trim());
    if (
      sql.includes('pg_try_advisory_lock') ||
      sql.includes('pg_try_advisory_xact_lock')
    ) {
      return Promise.resolve({ rows: [{ locked: true }] });
    }
    if (sql.includes('FROM pg_schema_migrations')) {
      return Promise.resolve({ rows: [] });
    }
    if (sql.includes('FROM pg_inherits')) {
      return Promise.resolve({ rows: [] });
    }
    if (sql.includes('to_regclass')) {
      return Promise.resolve({ rows: [{ oid: null }] });
    }
    if (sql.includes('FROM schema_migrations WHERE key IN')) {
      return Promise.resolve({
        rows: opts.hasCutoverMarker
          ? [
              {
                key: MONGO_TO_PG_CUTOVER_KEY,
                details: { mode: 'archive-copy', verified: true },
              },
            ]
          : [],
      });
    }
    if (sql.includes('SELECT count(*)::text AS cnt FROM')) {
      return Promise.resolve({ rows: [{ cnt: '0' }] });
    }
    if (
      sql.includes('FROM schema_migrations WHERE key = $1') &&
      params?.[0] === DXNET_V2_CUTOVER_KEY
    ) {
      return Promise.resolve({
        rows: opts.hasV2Marker ? [{ key: DXNET_V2_CUTOVER_KEY }] : [],
      });
    }
    if (
      sql.includes('SELECT count(*)::int AS cnt') &&
      sql.includes('FROM jobs')
    ) {
      return Promise.resolve({ rows: [{ cnt: opts.activeLegacyJobs }] });
    }
    if (sql.includes('FROM bot_statuses')) {
      return Promise.resolve({
        rows: opts.onlineBots.map((fc) => ({ friend_code: fc })),
      });
    }
    if (sql.includes('UPDATE jobs')) {
      return Promise.resolve({ rowCount: opts.activeLegacyJobs, rows: [] });
    }
    return Promise.resolve({ rows: [], rowCount: 0 });
  };
  const client = {
    query: jest.fn(handleQuery),
    release: jest.fn(),
  } as unknown as PoolClient;
  const pool = {
    connect: jest.fn(() => Promise.resolve(client)),
    query: jest.fn(handleQuery),
  } as unknown as Pool;
  return { pool, queries };
}

describe('migration preflight & CLI URL safety (A02, A05, A18)', () => {
  it('A02: preflightBulkArchiveLoad rejects unconfirmed truncate, missing archive, and bad psql BEFORE touching PG', async () => {
    const query = jest.fn();
    const fakePool = { query } as unknown as Pool;

    await expect(
      preflightBulkArchiveLoad(
        {
          archivePath: '/nonexistent.archive.gz',
          pgUrl: 'postgres://u:p@127.0.0.1:5432/db',
          truncate: true,
          confirmTruncate: false,
        },
        'psql',
        fakePool,
      ),
    ).rejects.toThrow(/--confirm-truncate/);
    expect(query).not.toHaveBeenCalled();

    await expect(
      preflightBulkArchiveLoad(
        {
          archivePath: '/nonexistent.archive.gz',
          pgUrl: 'postgres://u:p@127.0.0.1:5432/db',
          truncate: true,
          confirmTruncate: true,
        },
        'psql',
        fakePool,
      ),
    ).rejects.toThrow(/archive not found/i);
    expect(query).not.toHaveBeenCalled();

    const tempDir = mkdtempSync(join(tmpdir(), 'preflight-test-'));
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const bson = require('bson') as {
        serialize: (doc: Record<string, unknown>) => Uint8Array;
        Long: { fromBigInt: (v: bigint) => unknown };
      };
      const magic = Buffer.alloc(4);
      magic.writeUInt32LE(0x8199e26d, 0);
      const term = Buffer.alloc(4);
      term.writeInt32LE(-1, 0);
      const archivePath = join(tempDir, 'valid-prelude.archive');
      writeFileSync(
        archivePath,
        Buffer.concat([
          magic,
          Buffer.from(bson.serialize({ version: '0.1' })),
          Buffer.from(
            bson.serialize({ db: 'maimai', collection: 'musics', size: 0 }),
          ),
          term,
          Buffer.from(
            bson.serialize({
              db: 'maimai',
              collection: 'musics',
              EOF: true,
              CRC: bson.Long.fromBigInt(0n),
            }),
          ),
          term,
        ]),
      );

      await expect(
        preflightBulkArchiveLoad(
          {
            archivePath,
            pgUrl: 'postgres://u:p@127.0.0.1:5432/db',
            truncate: true,
            confirmTruncate: true,
            allowEmptySource: true,
          },
          join(tempDir, 'nonexistent-psql-binary'),
          fakePool,
        ),
      ).rejects.toThrow(/psql binary unavailable/);
      expect(query).not.toHaveBeenCalled();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('A05: migration CLIs ignore empty DATABASE_URL="" from Compose and use discrete PG_* env', () => {
    const prev = { ...process.env };
    try {
      process.env.DATABASE_URL = '';
      process.env.PG_URL = '   ';
      process.env.PG_HOST = 'postgres';
      process.env.PG_PORT = '5432';
      process.env.PG_DB = 'maimai_web';
      process.env.PG_USER = 'maimai';
      process.env.PG_PASSWORD = 'secret';

      const mig = parseMigrateArgs(['--from-sample', 's.jsonl']);
      expect(mig.pgUrl).toBe(
        'postgres://maimai:secret@postgres:5432/maimai_web',
      );

      const bulk = parseBulkCliArgs(['--archive', 'dump.archive.gz']);
      expect(bulk.pgUrl).toBe(
        'postgres://maimai:secret@postgres:5432/maimai_web',
      );
    } finally {
      for (const k of [
        'DATABASE_URL',
        'PG_URL',
        'PG_HOST',
        'PG_PORT',
        'PG_DB',
        'PG_USER',
        'PG_PASSWORD',
      ]) {
        if (prev[k] === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = prev[k];
        }
      }
    }
  });
});

describe('loadtest target safety guard (A18)', () => {
  it('A18: loadtest-pg refuses to inherit DATABASE_URL and requires explicit LOADTEST_DATABASE_URL or --pg-url', () => {
    expect(() =>
      parseLoadtestArgs([], {
        DATABASE_URL: 'postgres://maimai:prod@db:5432/maimai_web',
      }),
    ).toThrow(/refusing to inherit DATABASE_URL/);

    const fromEnv = parseLoadtestArgs([], {
      LOADTEST_DATABASE_URL:
        'postgres://maimai:dev@127.0.0.1:55432/maimai_bench',
    });
    expect(fromEnv.pgUrl).toContain('maimai_bench');
    expect(fromEnv.allowMutatingTarget).toBe(false);

    const fromFlag = parseLoadtestArgs([
      '--pg-url',
      'postgres://maimai:dev@127.0.0.1:55432/maimai_bench',
      '--allow-mutating-target',
    ]);
    expect(fromFlag.allowMutatingTarget).toBe(true);
  });
});

describe('transactional duplicate sync override (A07)', () => {
  it('leaves scoreDigest untouched and rolls back when replacement insert fails', async () => {
    const executed: string[] = [];
    const client = {
      query: jest.fn((input: string | { text?: string }) => {
        const sql = typeof input === 'string' ? input : (input.text ?? '');
        executed.push(sql.trim());
        if (sql.includes('insert into "sync_states"')) {
          return Promise.reject(new Error('duplicate sync_states.id'));
        }
        return Promise.resolve({ rows: [], rowCount: 0 });
      }),
      release: jest.fn(),
    } as unknown as PoolClient;
    const fakePool = {
      connect: jest.fn(() => Promise.resolve(client)),
    } as unknown as Pool;

    const digest = new StreamingUserScoresDigest();
    digest.add({
      friendCode: '111',
      musicId: '100',
      chartIndex: 3,
      score: '100.0000%',
      dxScore: null,
      fc: null,
      fs: null,
    });
    const before = digest.digest();

    const overrides = new Map([
      [
        '111',
        {
          state: { friendCode: '111', id: 'dup-id', scoreVersion: 2 },
          scores: [],
        },
      ],
    ]);

    let caught: unknown;
    try {
      await applyWinningSyncOverrides(fakePool, overrides, digest);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(String((caught as Error & { cause?: unknown }).cause)).toMatch(
      /duplicate sync_states\.id/,
    );
    expect(executed).toContain('BEGIN');
    expect(executed).toContain('ROLLBACK');
    expect(digest.digest()).toBe(before);
  });
});

describe('deploy readiness cutover gates (A01, A17)', () => {
  it('A01: blocks rollout without mongo-to-pg-cutover marker unless ALLOW_FRESH_PG_BOOTSTRAP=true', async () => {
    const noCutover = makeReadinessFakePool({
      hasCutoverMarker: false,
      hasV2Marker: true,
      activeLegacyJobs: 0,
      onlineBots: [],
    });
    await expect(runDeployReadiness(noCutover.pool, {})).rejects.toThrow(
      /mongo-to-pg-cutover/,
    );

    const freshBoot = makeReadinessFakePool({
      hasCutoverMarker: false,
      hasV2Marker: true,
      activeLegacyJobs: 0,
      onlineBots: [],
    });
    const freshRes = await runDeployReadiness(freshBoot.pool, {
      ALLOW_FRESH_PG_BOOTSTRAP: 'true',
    });
    expect(freshRes.cutoverMode).toBe('fresh_bootstrap');
  });

  it('A17: enforces DXNET_V2_CUTOVER_CONFIRMED and online-worker check under advisory lock tx', async () => {
    const unconfirmed = makeReadinessFakePool({
      hasCutoverMarker: true,
      hasV2Marker: false,
      activeLegacyJobs: 3,
      onlineBots: [],
    });
    await expect(
      runDeployReadiness(unconfirmed.pool, {
        DXNET_V2_CUTOVER_CONFIRMED: 'false',
      }),
    ).rejects.toThrow(/DXNET_V2_CUTOVER_CONFIRMED=true/);
    expect(unconfirmed.queries).toContain('ROLLBACK');

    const onlineWorkers = makeReadinessFakePool({
      hasCutoverMarker: true,
      hasV2Marker: false,
      activeLegacyJobs: 2,
      onlineBots: ['848172199864100'],
    });
    await expect(
      runDeployReadiness(onlineWorkers.pool, {
        DXNET_V2_CUTOVER_CONFIRMED: 'true',
      }),
    ).rejects.toThrow(/still report online.*848172199864100/);

    const confirmed = makeReadinessFakePool({
      hasCutoverMarker: true,
      hasV2Marker: false,
      activeLegacyJobs: 2,
      onlineBots: [],
    });
    const okRes = await runDeployReadiness(confirmed.pool, {
      DXNET_V2_CUTOVER_CONFIRMED: 'true',
    });
    expect(okRes.canceledLegacyJobs).toBe(2);
    expect(okRes.dxnetV2CutoverRecordedNow).toBe(true);
    expect(
      confirmed.queries.some((q) => q.includes('pg_advisory_xact_lock')),
    ).toBe(true);
  });
});
