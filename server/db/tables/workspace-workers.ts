import { id, moment } from '@cubicecho/server-kit/columns';
import { sql } from 'drizzle-orm';
import { check, index, integer, pgTable, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { workers } from './workers.ts';
import { workspaces } from './workspaces.ts';

/**
 * A worker a workspace's runs are pinned to. A workspace with none runs on any worker that offers its agent's model; one
 * with some runs only on those, preferring them in `position` order when they are as busy. Written only by
 * `setWorkspaceWorkers`. A worker a workspace is pinned to can't be deleted.
 */
export const workspaceWorkers = pgTable(
  'workspace_workers',
  {
    id: id(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    workerId: uuid('worker_id')
      .notNull()
      .references(() => workers.id, { onDelete: 'restrict' }),
    /** Its place in the workspace's list, from 0. */
    position: integer('position').notNull(),
    createdAt: moment('created_at').notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_workspace_workers_workspace_id_worker_id').on(table.workspaceId, table.workerId),
    index('idx_workspace_workers_worker_id').on(table.workerId),
    check('ck_workspace_workers_position', sql`${table.position} >= 0`),
  ],
);

/** A workspace's pin to a worker, as read. */
export type WorkspaceWorker = typeof workspaceWorkers.$inferSelect;
