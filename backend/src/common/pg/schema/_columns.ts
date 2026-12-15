import { sql } from 'drizzle-orm';
import { timestamp } from 'drizzle-orm/pg-core';

/**
 * Shared column helpers for the PostgreSQL schema.
 *
 * Every timestamp is stored as `timestamptz` and surfaced to TypeScript as a
 * JS `Date`, matching the former Mongoose `Date` semantics 1:1.
 */
export const tsz = (name: string) =>
  timestamp(name, { withTimezone: true, mode: 'date', precision: 3 });

/** `created_at timestamptz NOT NULL DEFAULT now()` */
export const createdAt = () => tsz('created_at').notNull().defaultNow();

/**
 * `updated_at timestamptz NOT NULL DEFAULT now()`.
 *
 * Drizzle refreshes the value on every `db.update()` through `$onUpdate`,
 * replacing Mongoose `timestamps: true`. Raw SQL updates must set
 * `updated_at = now()` explicitly.
 */
export const updatedAt = () =>
  tsz('updated_at')
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());

/** SQL fragment for the active-queue partial index predicate. */
export const ACTIVE_QUEUE_STATUS_SQL = sql`status IN ('queued', 'processing')`;

/** Active queue statuses shared by jobs / sdgb_jobs / prober_export_jobs / auto_update_tasks. */
export const ACTIVE_QUEUE_STATUSES = ['queued', 'processing'] as const;
