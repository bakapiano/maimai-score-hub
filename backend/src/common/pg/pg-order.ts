import { type AnyColumn, sql, type SQL } from 'drizzle-orm';

/**
 * Emits `column DESC NULLS LAST` to match Drizzle's default
 * `CREATE INDEX ... (column DESC NULLS LAST)` btree DDL.
 *
 * Plain Drizzle `desc(column)` emits `ORDER BY column DESC`, which PostgreSQL
 * interprets as `DESC NULLS FIRST`; because the pathkey does not match a
 * `DESC NULLS LAST` index, the planner can silently reject the intended index
 * and fall back to a much slower scan or sort.
 */
export function descNullsLast(column: AnyColumn | SQL): SQL {
  return sql`${column} DESC NULLS LAST`;
}
