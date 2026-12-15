/**
 * Shared PostgreSQL E2E database isolation & safety guard (A-R3-11, B-R3-01, C-R3-01).
 *
 * Prevents destructive E2E suites from inheriting ambient `DATABASE_URL` / `PG_URL`
 * environment variables pointing at non-test databases (such as `maimai_web` or
 * production/staging instances), and verifies `SELECT current_database()` plus
 * production-cutover marker absence before any `TRUNCATE` or `DROP`.
 */

import {
  E2E_DISPOSABLE_DB_MARKER_KEY,
  isSafeTestDatabaseName,
  MONGO_TO_PG_CUTOVER_KEY,
  PG_MIGRATION_IN_PROGRESS_KEY,
} from '../src/scripts/pg-migration/migration-safety';

export { E2E_DISPOSABLE_DB_MARKER_KEY, isSafeTestDatabaseName };

const PROD_CUTOVER_MARKER_KEY = MONGO_TO_PG_CUTOVER_KEY;

export interface QueryablePool {
  query: <T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ) => Promise<{ rows: T[] }>;
}

export interface ConfigureIsolatedE2ePgOptions {
  /** Dedicated connection URL env var name to check before falling back to `PG_TEST_URL`. */
  urlEnvKey?: string;
  /** Database name env var to check when building a local URL (default: `PG_TEST_DB`). */
  dbEnvKey?: string;
  /** Explicit env object override (defaults to `process.env`, useful for unit tests). */
  env?: NodeJS.ProcessEnv;
}

export interface IsolatedE2ePgConfig {
  expectedDatabase: string;
  connectionUrl: string;
  host: string;
  port: string;
  user: string;
}

export interface AssertSafeTestDatabaseOptions {
  /**
   * When true, require `schema_migrations` to contain `e2e-disposable-db`
   * before mutating an existing database (e.g. sample migration E2E).
   */
  requireDisposableMarker?: boolean;
}

let lastConfiguredDatabase: string | null = null;

function assertSafeTestDbNameOrThrow(dbName: string, source: string): string {
  const trimmed = dbName.trim();
  if (!isSafeTestDatabaseName(trimmed)) {
    throw new Error(
      `Refusing to run destructive E2E suite against non-test PostgreSQL database ` +
        `'${trimmed}' (from ${source}). Use a dedicated test/e2e/sample database name ` +
        `(e.g. 'maimai_test', 'maimai_migration_e2e', 'maimai_sample') via PG_TEST_URL or PG_TEST_DB.`,
    );
  }
  return trimmed;
}

function parsePgUrlComponents(
  rawUrl: string,
  source: string,
): {
  database: string;
  host: string;
  port: string;
  user: string;
  password: string;
} {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (error) {
    throw new Error(
      `Invalid PostgreSQL test URL from ${source}: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(
      `Unsupported protocol '${parsed.protocol}' in ${source}; expected postgres:// or postgresql://`,
    );
  }
  const rawDb = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
  const database = assertSafeTestDbNameOrThrow(rawDb, source);
  return {
    database,
    host: parsed.hostname || '127.0.0.1',
    port: parsed.port || '5432',
    user: decodeURIComponent(parsed.username || 'maimai'),
    password: decodeURIComponent(parsed.password || ''),
  };
}

function buildIsolatedPgTargetFromDiscreteEnv(
  env: NodeJS.ProcessEnv,
  defaultDb: string,
  dbEnvKey: string,
): IsolatedE2ePgConfig & { password: string } {
  const configuredDb = env[dbEnvKey]?.trim();
  const expectedDatabase = assertSafeTestDbNameOrThrow(
    configuredDb || defaultDb,
    configuredDb ? dbEnvKey : 'defaultDb',
  );
  const host = env.PG_TEST_HOST?.trim() || env.PG_HOST?.trim() || '127.0.0.1';
  const port = env.PG_TEST_PORT?.trim() || env.PG_PORT?.trim() || '55432';
  const user = env.PG_TEST_USER?.trim() || env.PG_USER?.trim() || 'maimai';
  const password =
    env.PG_TEST_PASSWORD ?? env.PG_PASSWORD ?? 'maimai-local-dev';
  const auth =
    password !== ''
      ? `${encodeURIComponent(user)}:${encodeURIComponent(password)}`
      : encodeURIComponent(user);
  const connectionUrl = `postgres://${auth}@${host}:${port}/${encodeURIComponent(expectedDatabase)}`;
  return { expectedDatabase, connectionUrl, host, port, user, password };
}

/**
 * Strips any inherited `DATABASE_URL` / `PG_URL` from the environment and
 * configures an isolated test PostgreSQL target (`PG_TEST_URL` or discrete
 * local test env vars pointing at `defaultDb`).
 *
 * Always call this BEFORE creating the NestJS `TestingModule` / `PgService`.
 */
export function configureIsolatedE2ePgEnv(
  defaultDb: string,
  options: ConfigureIsolatedE2ePgOptions = {},
): IsolatedE2ePgConfig {
  const env = options.env ?? process.env;
  const dbEnvKey = options.dbEnvKey ?? 'PG_TEST_DB';

  // Never inherit ambient DATABASE_URL / PG_URL from the caller shell.
  delete env.DATABASE_URL;
  delete env.PG_URL;

  const dedicatedUrlSource =
    options.urlEnvKey && env[options.urlEnvKey]?.trim()
      ? options.urlEnvKey
      : env.PG_TEST_URL?.trim()
        ? 'PG_TEST_URL'
        : null;

  let target: IsolatedE2ePgConfig & { password: string };
  if (dedicatedUrlSource) {
    const connectionUrl = env[dedicatedUrlSource]!.trim();
    const parts = parsePgUrlComponents(connectionUrl, dedicatedUrlSource);
    target = {
      expectedDatabase: parts.database,
      connectionUrl,
      host: parts.host,
      port: parts.port,
      user: parts.user,
      password: parts.password,
    };
  } else {
    target = buildIsolatedPgTargetFromDiscreteEnv(env, defaultDb, dbEnvKey);
  }

  // Pin both DATABASE_URL and discrete PG_* vars to the verified test target.
  env.DATABASE_URL = target.connectionUrl;
  delete env.PG_URL;
  env.PG_HOST = target.host;
  env.PG_PORT = target.port;
  env.PG_DB = target.expectedDatabase;
  env.PG_USER = target.user;
  env.PG_PASSWORD = target.password;

  if (env === process.env) {
    lastConfiguredDatabase = target.expectedDatabase;
  }

  return {
    expectedDatabase: target.expectedDatabase,
    connectionUrl: target.connectionUrl,
    host: target.host,
    port: target.port,
    user: target.user,
  };
}

/**
 * Verifies the live PostgreSQL connection targets an allowlisted disposable
 * test database before executing any `TRUNCATE`, `DROP`, or synthetic write.
 */
export async function assertSafeTestDatabase(
  pool: QueryablePool,
  expectedDatabase?: string,
  options: AssertSafeTestDatabaseOptions = {},
): Promise<string> {
  const { rows } = await pool.query<{ db: string }>(
    `SELECT current_database() AS db`,
  );
  const actualDb = String(rows[0]?.db ?? '').trim();
  assertSafeTestDbNameOrThrow(actualDb, 'SELECT current_database()');

  const expected = expectedDatabase?.trim() || lastConfiguredDatabase;
  if (expected && actualDb !== expected) {
    throw new Error(
      `Connected PostgreSQL database '${actualDb}' does not match expected E2E ` +
        `test database '${expected}'. Aborting before destructive operation.`,
    );
  }

  const regRes = await pool.query<{ reg: string | null }>(
    `SELECT to_regclass('public.schema_migrations')::text AS reg`,
  );
  const hasSchemaMigrations = Boolean(regRes.rows[0]?.reg);
  if (hasSchemaMigrations) {
    const markerRes = await pool.query<{ key: string }>(
      `SELECT key FROM public.schema_migrations WHERE key IN ($1, $2, $3)`,
      [
        PROD_CUTOVER_MARKER_KEY,
        PG_MIGRATION_IN_PROGRESS_KEY,
        E2E_DISPOSABLE_DB_MARKER_KEY,
      ],
    );
    const keys = new Set(markerRes.rows.map((r) => r.key));
    if (keys.has(PROD_CUTOVER_MARKER_KEY)) {
      throw new Error(
        `Refusing to mutate PostgreSQL database '${actualDb}': found production ` +
          `cutover certificate '${PROD_CUTOVER_MARKER_KEY}' in schema_migrations.`,
      );
    }
    if (keys.has(PG_MIGRATION_IN_PROGRESS_KEY)) {
      throw new Error(
        `Refusing to mutate PostgreSQL database '${actualDb}': found interrupted/active ` +
          `migration marker '${PG_MIGRATION_IN_PROGRESS_KEY}' in schema_migrations.`,
      );
    }
    if (
      options.requireDisposableMarker &&
      !keys.has(E2E_DISPOSABLE_DB_MARKER_KEY)
    ) {
      throw new Error(
        `Refusing to mutate PostgreSQL database '${actualDb}': missing required ` +
          `disposable marker '${E2E_DISPOSABLE_DB_MARKER_KEY}' in schema_migrations.`,
      );
    }
  } else if (options.requireDisposableMarker) {
    throw new Error(
      `Refusing to mutate PostgreSQL database '${actualDb}': public.schema_migrations ` +
        `does not exist and disposable marker '${E2E_DISPOSABLE_DB_MARKER_KEY}' is required.`,
    );
  }

  return actualDb;
}
