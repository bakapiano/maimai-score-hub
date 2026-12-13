import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';

import { PgService } from './pg.service';

/**
 * Retention rules replacing the former MongoDB TTL indexes.
 * Each rule deletes in bounded batches to keep lock time and WAL small.
 */
export interface PgRetentionRule {
  table: string;
  /** Primary-key column(s) used for batched deletes. */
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
    where: `created_at < now() - interval '1 day'`,
  },
  {
    table: 'auto_update_tasks',
    key: 'id',
    where: `created_at < now() - interval '3 days'`,
  },
  { table: 'jobs', key: 'id', where: `created_at < now() - interval '7 days'` },
  {
    table: 'prober_export_jobs',
    key: 'id',
    where: `created_at < now() - interval '7 days'`,
  },
  {
    table: 'auto_update_runs',
    key: 'bucket_key',
    where: `triggered_at < now() - interval '30 days'`,
  },
];

const BATCH_SIZE = 5000;
const MAX_BATCHES_PER_RULE = 40;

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
    try {
      for (const rule of PG_RETENTION_RULES) {
        let total = 0;
        for (let batch = 0; batch < MAX_BATCHES_PER_RULE; batch += 1) {
          const result = await this.pg.pool.query(
            `DELETE FROM ${rule.table}
              WHERE ${rule.key} IN (
                SELECT ${rule.key} FROM ${rule.table}
                 WHERE ${rule.where}
                 LIMIT ${BATCH_SIZE}
              )`,
          );
          const count = result.rowCount ?? 0;
          total += count;
          if (count < BATCH_SIZE) {
            break;
          }
        }
        if (total > 0) {
          deleted[rule.table] = total;
        }
      }
      if (Object.keys(deleted).length > 0) {
        this.logger.log(`PG retention purged ${JSON.stringify(deleted)}`);
      }
    } catch (error) {
      this.logger.error(
        `PG retention purge failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    } finally {
      this.running = false;
    }
    return deleted;
  }
}
