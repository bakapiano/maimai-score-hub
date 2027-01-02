import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import type { PoolClient } from 'pg';

import { PgService } from './pg.service';

/**
 * Retention rules replacing the former MongoDB TTL indexes.
 * Each rule deletes in bounded batches using `ctid` + `FOR UPDATE SKIP LOCKED`
 * under a cross-replica PG session advisory lock so replicas never collide or
 * deadlock, and failures in one table never starve later tables.
 */
export interface PgRetentionRule {
  table: string;
  /** Primary-key column(s) retained for documentation/compatibility. */
  key: string;
  /** SQL predicate selecting expired rows. */
  where: string;
}

export const PG_RETENTION_RULES: readonly PgRetentionRule[] = [
  { table: 'auth_sessions', key: 'id', where: `expires_at < now()` },
  {
    table: 'qr_login_attempts',
    key: 'id',
    where: `created_at < now() - interval '24 hours'`,
  },
  {
    table: 'sdgb_jobs',
    key: 'id',
    where: `created_at < now() - interval '1 day' AND status IN ('completed', 'failed') AND executing = false AND cleanup_status IN ('not_required', 'succeeded')`,
  },
  {
    table: 'auto_update_tasks',
    key: 'id',
    where: `created_at < now() - interval '3 days' AND status IN ('completed', 'failed', 'canceled')`,
  },
  {
    table: 'jobs',
    key: 'id',
    where: `created_at < now() - interval '7 days' AND status IN ('completed', 'failed', 'canceled') AND completion_pending = false`,
  },
  {
    table: 'prober_export_jobs',
    key: 'id',
    where: `created_at < now() - interval '7 days' AND status IN ('completed', 'partial_failed', 'failed', 'skipped')`,
  },
  {
    table: 'auto_update_fcfs_staged',
    key: 'bucket_key,friend_code',
    where: `created_at < now() - interval '7 days'`,
  },
  {
    table: 'auto_update_runs',
    key: 'bucket_key',
    where: `triggered_at < now() - interval '30 days' AND status IN ('completed', 'failed')`,
  },
  {
    table: 'auto_update_v2_events',
    key: 'id',
    where: `created_at < now() - interval '7 days'`,
  },
];

const BATCH_SIZE = 5000;
const MAX_BATCHES_PER_RULE = 40;
const RETENTION_LOCK_KEY = 'pg_retention_purge';

@Injectable()
export class PgRetentionService {
  private readonly logger = new Logger(PgRetentionService.name);
  private running = false;

  constructor(private readonly pg: PgService) {}

  @Cron(CronExpression.EVERY_10_MINUTES, { name: 'pg-retention' })
  async scheduledPurge(): Promise<void> {
    if (!this.pg.runtimeOptions.retentionEnabled) {
      return;
    }
    await this.purgeExpired();
  }

  @Cron(CronExpression.EVERY_DAY_AT_3AM, { name: 'pg-score-change-partitions' })
  async scheduledPartitions(): Promise<void> {
    try {
      await this.pg.ensurePartitions();
    } catch (error) {
      this.logger.error(
        `score_changes partition maintenance failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /** Deletes expired rows for every rule; returns deleted counts per table. */
  async purgeExpired(): Promise<Record<string, number>> {
    if (this.running) {
      return {};
    }
    this.running = true;
    const deleted: Record<string, number> = {};
    let client: PoolClient | null = null;
    let lockHeld = false;
    let destroyClient = false;

    try {
      client = await this.pg.pool.connect();
      const { rows } = await client.query<{ locked: boolean }>(
        `SELECT pg_try_advisory_lock(hashtext($1)) AS locked`,
        [RETENTION_LOCK_KEY],
      );
      if (!rows[0]?.locked) {
        return {};
      }
      lockHeld = true;

      for (const rule of PG_RETENTION_RULES) {
        const count = await this.purgeRule(client, rule, () => {
          destroyClient = true;
        });
        if (count > 0) {
          deleted[rule.table] = count;
        }
        if (destroyClient) {
          break;
        }
      }
      if (Object.keys(deleted).length > 0) {
        this.logger.log(`PG retention purged ${JSON.stringify(deleted)}`);
      }
    } catch (error) {
      destroyClient = true;
      this.logger.error(
        `PG retention purge failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    } finally {
      if (client) {
        if (lockHeld && !destroyClient) {
          try {
            await client.query(`SELECT pg_advisory_unlock(hashtext($1))`, [
              RETENTION_LOCK_KEY,
            ]);
          } catch {
            destroyClient = true;
          }
        }
        client.release(destroyClient);
      }
      this.running = false;
    }
    return deleted;
  }

  private async purgeRule(
    client: PoolClient,
    rule: PgRetentionRule,
    markDestroy: () => void,
  ): Promise<number> {
    let total = 0;
    try {
      for (let batch = 0; batch < MAX_BATCHES_PER_RULE; batch += 1) {
        await client.query('BEGIN');
        try {
          await client.query('SET LOCAL statement_timeout = 0');
          const result = await client.query(
            `DELETE FROM ${rule.table}
              WHERE ctid IN (
                SELECT ctid FROM ${rule.table}
                 WHERE ${rule.where}
                 LIMIT ${BATCH_SIZE}
                 FOR UPDATE SKIP LOCKED
              )`,
          );
          await client.query('COMMIT');
          const count = result.rowCount ?? 0;
          total += count;
          if (count < BATCH_SIZE) {
            break;
          }
        } catch (batchErr) {
          try {
            await client.query('ROLLBACK');
          } catch {
            markDestroy();
          }
          throw batchErr;
        }
      }
    } catch (error) {
      this.logger.error(
        `PG retention rule failed for ${rule.table}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    return total;
  }
}
