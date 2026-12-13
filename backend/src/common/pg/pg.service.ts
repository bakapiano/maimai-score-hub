import {
  Injectable,
  Logger,
  OnApplicationShutdown,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool, type PoolClient, type QueryResultRow } from 'pg';

import { buildPgRuntimeOptions, type PgRuntimeOptions } from './pg.config';
import { runPgMigrations } from './pg-migrator';
import { pgSchema, type PgSchema } from './schema';
import { ensureScoreChangePartitions } from './score-change-partitions';

export type PgDatabase = NodePgDatabase<PgSchema>;

/** Transaction handle passed to `withTransaction` callbacks (same API as `db`). */
export type PgTransaction = Parameters<
  Parameters<PgDatabase['transaction']>[0]
>[0];

/** Either the root db or an open transaction — accept this in repository helpers. */
export type PgExecutor = PgDatabase | PgTransaction;

export type PgIsolationLevel =
  | 'read committed'
  | 'repeatable read'
  | 'serializable';

export interface WithTransactionOptions {
  isolationLevel?: PgIsolationLevel;
  /**
   * Retries on serialization_failure (40001) / deadlock_detected (40P01).
   * Default 3 for `serializable` / `repeatable read`, 1 otherwise.
   */
  maxAttempts?: number;
}

const RETRYABLE_SQLSTATES = new Set(['40001', '40P01']);

function sqlState(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && code.length === 5) {
      return code;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/** True when the error is a PG unique_violation (23505). */
export function isPgUniqueViolation(error: unknown): boolean {
  return sqlState(error) === '23505';
}

/**
 * Process-wide PostgreSQL access (node-postgres pool + Drizzle).
 *
 * - `db`              typed Drizzle database (`PgSchema`)
 * - `pool`            raw pg pool for hand-written SQL / COPY
 * - `withTransaction` ACID unit of work with optional isolation + retry
 * - `ping()`          health probe
 *
 * On init it applies pending SQL migrations (`PG_AUTO_MIGRATE`, default on)
 * and pre-creates `score_changes` monthly partitions.
 */
@Injectable()
export class PgService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(PgService.name);
  private readonly options: PgRuntimeOptions;
  readonly pool: Pool;
  readonly db: PgDatabase;

  constructor(config: ConfigService) {
    this.options = buildPgRuntimeOptions(config);
    this.pool = new Pool(this.options.pool);
    this.pool.on('error', (error) => {
      this.logger.error(`PG idle client error: ${error.message}`);
    });
    this.db = drizzle(this.pool, { schema: pgSchema });
  }

  get runtimeOptions(): Readonly<PgRuntimeOptions> {
    return this.options;
  }

  async onModuleInit(): Promise<void> {
    await this.ping();
    this.logger.log(
      `Connected to PostgreSQL at ${this.options.redactedTarget}`,
    );
    if (this.options.autoMigrate) {
      const result = await runPgMigrations(this.pool);
      if (result.applied.length > 0) {
        this.logger.log(`Applied PG migrations: ${result.applied.join(', ')}`);
      }
    }
    await this.ensurePartitions();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end().catch((error: unknown) => {
      this.logger.warn(
        `PG pool shutdown failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
  }

  /** `SELECT 1` round-trip; returns latency in ms. Throws when unreachable. */
  async ping(): Promise<number> {
    const started = Date.now();
    await this.pool.query('SELECT 1');
    return Date.now() - started;
  }

  async ensurePartitions(now = new Date()): Promise<string[]> {
    const { created } = await ensureScoreChangePartitions(this.pool, {
      now,
      monthsAhead: this.options.partitionMonthsAhead,
    });
    if (created.length > 0) {
      this.logger.log(
        `Created score_changes partitions: ${created.join(', ')}`,
      );
    }
    return created;
  }

  /**
   * Runs `fn` inside one transaction. Commits on resolve, rolls back on throw.
   * Retries the whole callback on serialization failures / deadlocks, so the
   * callback must be free of non-idempotent side effects (do Redis/NATS
   * publishing after this resolves).
   */
  async withTransaction<T>(
    fn: (tx: PgTransaction) => Promise<T>,
    options: WithTransactionOptions = {},
  ): Promise<T> {
    const isolationLevel = options.isolationLevel ?? 'read committed';
    const maxAttempts = Math.max(
      1,
      options.maxAttempts ?? (isolationLevel === 'read committed' ? 1 : 3),
    );
    let attempt = 0;
    for (;;) {
      attempt += 1;
      try {
        return await this.db.transaction(fn, { isolationLevel });
      } catch (error) {
        const code = sqlState(error);
        if (attempt < maxAttempts && code && RETRYABLE_SQLSTATES.has(code)) {
          this.logger.warn(
            `PG transaction retry ${attempt}/${maxAttempts} after SQLSTATE ${code}`,
          );
          continue;
        }
        throw error;
      }
    }
  }

  /** Raw parameterized query on the pool. */
  async query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    params: unknown[] = [],
  ): Promise<R[]> {
    const result = await this.pool.query<R>(text, params);
    return result.rows;
  }

  /** Borrow a dedicated client (e.g. COPY / LISTEN). Caller MUST release it. */
  async connect(): Promise<PoolClient> {
    return this.pool.connect();
  }
}
