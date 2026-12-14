/**
 * Verification, PG digest, and footprint helpers extracted from
 * `bulk-copy-loader.ts` to keep each module focused and concise.
 */
import type { Pool } from 'pg';

import { BULK_COPY_TABLES, type BulkTableName } from './bulk-copy-mappers';

const BULK_SOURCE_KEY_OVERRIDES: Record<string, string> = {
  users: 'userentities',
  sync_states: 'syncs',
};

export async function computeBulkPgDigest(pool: Pool): Promise<string> {
  const { rows } = await pool.query<{ cnt: string; hi: string; lo: string }>(`
    SELECT count(*)::text AS cnt,
           lpad(to_hex(COALESCE(bit_xor(('x' || substr(h, 1, 16))::bit(64)::bigint), 0)), 16, '0') AS hi,
           lpad(to_hex(COALESCE(bit_xor(('x' || substr(h, 17, 16))::bit(64)::bigint), 0)), 16, '0') AS lo
      FROM (
        SELECT md5(
          friend_code || '|' || music_id || '|' || chart_index::text || '|' ||
          coalesce(score, '') || '|' || coalesce(dx_score, '') || '|' ||
          coalesce(fc, '') || '|' || coalesce(fs, '')
        ) AS h
        FROM user_scores
      ) t
  `);
  return `${rows[0].cnt}:${rows[0].hi}${rows[0].lo}`;
}

export async function collectBulkFootprint(pool: Pool) {
  const { rows: dbSizeRows } = await pool.query<{
    size_pretty: string;
    size_mb: string;
  }>(`
    SELECT pg_size_pretty(pg_database_size(current_database())) AS size_pretty,
           round(pg_database_size(current_database()) / 1048576.0, 1)::text AS size_mb
  `);
  const { rows: topTables } = await pool.query<{
    table_name: string;
    total_mb: string;
    table_mb: string;
    index_mb: string;
    est_rows: string;
  }>(`
    SELECT c.relname AS table_name,
           round(pg_total_relation_size(c.oid) / 1048576.0, 1)::text AS total_mb,
           round(pg_relation_size(c.oid) / 1048576.0, 1)::text AS table_mb,
           round(pg_indexes_size(c.oid) / 1048576.0, 1)::text AS index_mb,
           c.reltuples::bigint::text AS est_rows
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind = 'r'
     ORDER BY pg_total_relation_size(c.oid) DESC
     LIMIT 15
  `);
  return {
    dbSizePretty: dbSizeRows[0]?.size_pretty,
    dbSizeMB: Number(dbSizeRows[0]?.size_mb ?? 0),
    topTables,
  };
}

export async function verifyBulkPgCounts(
  pool: Pool,
  sourceCounts: Record<string, number>,
  skippedOrphans: { auth_sessions: number; passkey_credentials: number },
  skippedEphemeralQueues: Record<string, number>,
  duplicateSyncDocs: number,
  rejectedScoreChanges: number,
  expectedUserScores: number,
): Promise<Record<string, number>> {
  const pgCounts: Record<string, number> = {};
  const tables = [
    ...(Object.keys(BULK_COPY_TABLES) as BulkTableName[]),
    'dxnet_routing_control',
  ];
  for (const table of tables) {
    const { rows } = await pool.query<{ c: string }>(
      `SELECT count(*)::text AS c FROM "${table}"`,
    );
    pgCounts[table] = Number(rows[0].c);
  }

  const mismatches: string[] = [];
  for (const table of Object.keys(BULK_COPY_TABLES) as BulkTableName[]) {
    let expected: number;
    if (table === 'user_scores') {
      expected = expectedUserScores;
    } else if (table === 'sync_states') {
      expected = (sourceCounts.syncs ?? 0) - duplicateSyncDocs;
    } else {
      const srcKey = BULK_SOURCE_KEY_OVERRIDES[table] ?? table;
      expected = sourceCounts[srcKey] ?? 0;
      if (table === 'score_changes') {
        expected -= rejectedScoreChanges;
      } else if (table === 'auth_sessions') {
        expected -= skippedOrphans.auth_sessions;
      } else if (table === 'passkey_credentials') {
        expected -= skippedOrphans.passkey_credentials;
      } else if (skippedEphemeralQueues[table]) {
        expected -= skippedEphemeralQueues[table];
      }
    }
    if (pgCounts[table] !== expected) {
      mismatches.push(
        `${table}: expected=${expected} actual=${pgCounts[table]}`,
      );
    }
  }
  // A-R4-08: Verify canonical dxnet_routing_control singleton row exists.
  if (pgCounts.dxnet_routing_control !== 1) {
    mismatches.push(
      `dxnet_routing_control: expected=1 actual=${pgCounts.dxnet_routing_control}`,
    );
  }
  if (mismatches.length > 0) {
    throw new Error(
      `Archive migration PG row-count mismatch: ${mismatches.join(', ')}`,
    );
  }
  return pgCounts;
}
