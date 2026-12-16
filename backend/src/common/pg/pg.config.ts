import type { PoolConfig } from 'pg';

type ConfigReader = {
  get<T = string>(key: string): T | undefined;
};

function readInt(config: ConfigReader, key: string, fallback: number): number {
  const raw = config.get<string | number>(key);
  if (raw === null || raw === undefined || raw === '') {
    return fallback;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

function readBool(
  config: ConfigReader,
  key: string,
  fallback: boolean,
): boolean {
  const raw = config.get<string | boolean>(key);
  if (raw === null || raw === undefined || raw === '') {
    return fallback;
  }
  if (typeof raw === 'boolean') {
    return raw;
  }
  return ['1', 'true', 'yes', 'on'].includes(String(raw).toLowerCase());
}

export interface PgRuntimeOptions {
  pool: PoolConfig;
  /** Apply pending SQL migrations on module init (default true). */
  autoMigrate: boolean;
  /** Months of score_changes partitions to pre-create ahead of now. */
  partitionMonthsAhead: number;
  /** Run retention purges (TTL replacement) on this replica. */
  retentionEnabled: boolean;
  /** Human-readable target for logs (never includes the password). */
  redactedTarget: string;
}

/**
 * Builds the node-postgres pool configuration.
 *
 * Supported env (first match wins):
 *   - `DATABASE_URL` / `PG_URL` (postgres://user:pass@host:port/db)
 *   - `PG_HOST`, `PG_PORT`, `PG_DB`, `PG_USER`, `PG_PASSWORD`
 *
 * Tuning: `PG_POOL_MAX` (20), `PG_POOL_MIN` (2), `PG_IDLE_TIMEOUT_MS` (30000),
 * `PG_CONNECT_TIMEOUT_MS` (10000), `PG_STATEMENT_TIMEOUT_MS` (15000),
 * `PG_IDLE_IN_TX_TIMEOUT_MS` (30000), `PG_SSL` (false),
 * `PG_AUTO_MIGRATE` (true), `PG_PARTITION_MONTHS_AHEAD` (2),
 * `PG_RETENTION_ENABLED` (true).
 */
function readNonEmpty(config: ConfigReader, key: string): string | undefined {
  const raw = config.get<string>(key);
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asConfigReader(
  source?: ConfigReader | NodeJS.ProcessEnv,
): ConfigReader {
  if (!source) {
    return {
      get: <T>(key: string) => process.env[key] as T | undefined,
    };
  }
  if (typeof (source as ConfigReader).get === 'function') {
    return source as ConfigReader;
  }
  const env = source as NodeJS.ProcessEnv;
  return {
    get: <T>(key: string) => env[key] as T | undefined,
  };
}

export interface PgUrlDefaults {
  host?: string;
  port?: number;
  database?: string;
  user?: string;
  password?: string;
}

/**
 * Shared PostgreSQL connection URL resolver used by both NestJS runtime and
 * CLI migration/ops scripts (A05).
 *
 * Normalizes empty / whitespace-only `DATABASE_URL` and `PG_URL` (e.g.
 * `DATABASE_URL=""` injected by Docker Compose) so discrete `PG_*` variables
 * are honored consistently everywhere.
 */
export function resolvePgConnectionUrl(
  source?: ConfigReader | NodeJS.ProcessEnv,
  defaults: PgUrlDefaults = {},
): string {
  const config = asConfigReader(source);
  const direct =
    readNonEmpty(config, 'DATABASE_URL') || readNonEmpty(config, 'PG_URL');
  if (direct) {
    return direct;
  }
  const host = readNonEmpty(config, 'PG_HOST') || defaults.host || 'localhost';
  const port = readInt(config, 'PG_PORT', defaults.port ?? 5432);
  const database =
    readNonEmpty(config, 'PG_DB') || defaults.database || 'maimai_web';
  const user = readNonEmpty(config, 'PG_USER') || defaults.user || 'maimai';
  const rawPassword = config.get<string>('PG_PASSWORD');
  const password =
    rawPassword !== undefined && rawPassword !== ''
      ? rawPassword
      : defaults.password;
  const auth =
    password !== undefined && password !== ''
      ? `${encodeURIComponent(user)}:${encodeURIComponent(password)}`
      : encodeURIComponent(user);
  return `postgres://${auth}@${host}:${port}/${encodeURIComponent(database)}`;
}

export function buildPgRuntimeOptions(config: ConfigReader): PgRuntimeOptions {
  const url =
    readNonEmpty(config, 'DATABASE_URL') || readNonEmpty(config, 'PG_URL');
  const statementTimeout = readInt(config, 'PG_STATEMENT_TIMEOUT_MS', 15000);
  const idleInTxTimeout = readInt(config, 'PG_IDLE_IN_TX_TIMEOUT_MS', 30000);
  const ssl = readBool(config, 'PG_SSL', false);

  const base: PoolConfig = {
    max: readInt(config, 'PG_POOL_MAX', 20),
    min: readInt(config, 'PG_POOL_MIN', 2),
    idleTimeoutMillis: readInt(config, 'PG_IDLE_TIMEOUT_MS', 30000),
    connectionTimeoutMillis: readInt(config, 'PG_CONNECT_TIMEOUT_MS', 10000),
    statement_timeout: statementTimeout > 0 ? statementTimeout : undefined,
    idle_in_transaction_session_timeout:
      idleInTxTimeout > 0 ? idleInTxTimeout : undefined,
    application_name:
      readNonEmpty(config, 'PG_APPLICATION_NAME') ||
      `maimai-backend:${process.env.HOSTNAME ?? 'local'}`,
    ssl: ssl ? { rejectUnauthorized: false } : undefined,
  };

  let pool: PoolConfig;
  let redactedTarget: string;
  if (url) {
    pool = { ...base, connectionString: url };
    redactedTarget = url.replace(/\/\/([^:@/]+):([^@/]*)@/, '//$1:***@');
  } else {
    const host = readNonEmpty(config, 'PG_HOST') || 'localhost';
    const port = readInt(config, 'PG_PORT', 5432);
    const database = readNonEmpty(config, 'PG_DB') || 'maimai_web';
    const user = readNonEmpty(config, 'PG_USER') || 'maimai';
    const password = config.get<string>('PG_PASSWORD') ?? undefined;
    pool = { ...base, host, port, database, user, password };
    redactedTarget = `postgres://${user}:***@${host}:${port}/${database}`;
  }

  return {
    pool,
    autoMigrate: readBool(config, 'PG_AUTO_MIGRATE', true),
    partitionMonthsAhead: readInt(config, 'PG_PARTITION_MONTHS_AHEAD', 2),
    retentionEnabled: readBool(config, 'PG_RETENTION_ENABLED', true),
    redactedTarget,
  };
}
