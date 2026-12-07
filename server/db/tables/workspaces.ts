import { id, timestamps } from '@cubicecho/server-kit/columns';
import { sql } from 'drizzle-orm';
import { check, integer, pgTable, text, uniqueIndex } from 'drizzle-orm/pg-core';

/**
 * What one app sees: the agents, models and servers it may use. Its keys say which app is calling.
 * A workspace owns nothing: what it lists lives in the router and is shared.
 */
export const workspaces = pgTable(
  'workspaces',
  {
    id: id(),
    /** A short name for people and for imports, such as `min-agent`. Never part of a URL. */
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    /** The most of its runs that may run at once, on every worker together. Null for no limit. */
    maxConcurrentRuns: integer('max_concurrent_runs'),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex('uq_workspaces_slug').on(table.slug),
    check('ck_workspaces_max_concurrent_runs', sql`${table.maxConcurrentRuns} >= 1`),
  ],
);

/** A workspace row as read. */
export type Workspace = typeof workspaces.$inferSelect;
/** A workspace row as inserted. */
export type NewWorkspace = typeof workspaces.$inferInsert;
