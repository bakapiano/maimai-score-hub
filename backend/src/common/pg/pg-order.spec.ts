import { PgDialect } from 'drizzle-orm/pg-core';

import { loadPgMigrations } from './pg-migrator';
import { descNullsLast } from './pg-order';
import { jobs, scoreChanges } from './schema';

describe('descNullsLast and empty partition pruning migration', () => {
  const dialect = new PgDialect();

  it('compiles DESC NULLS LAST matching Drizzle btree index pathkeys', () => {
    expect(dialect.sqlToQuery(descNullsLast(scoreChanges.observedAt)).sql).toBe(
      '"score_changes"."observed_at" DESC NULLS LAST',
    );
    expect(dialect.sqlToQuery(descNullsLast(scoreChanges.id)).sql).toBe(
      '"score_changes"."id" DESC NULLS LAST',
    );
    expect(dialect.sqlToQuery(descNullsLast(jobs.createdAt)).sql).toBe(
      '"jobs"."created_at" DESC NULLS LAST',
    );
  });

  it('ships 0005_prune_empty_score_change_partitions.sql with empty-check and canonical parent->child lock order', () => {
    const migrations = loadPgMigrations();
    const m0005 = migrations.find(
      (m) => m.name === '0005_prune_empty_score_change_partitions.sql',
    );
    expect(m0005).toBeDefined();
    expect(m0005?.sql).toContain(
      'SELECT EXISTS (SELECT 1 FROM public.%I LIMIT 1)',
    );
    expect(m0005?.sql).toContain(
      'LOCK TABLE ONLY public.score_changes IN ACCESS EXCLUSIVE MODE',
    );
    expect(m0005?.sql).toContain('DROP TABLE public.%I');
  });
});
