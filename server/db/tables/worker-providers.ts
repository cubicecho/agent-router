import { id, moment } from '@cubicecho/server-kit/columns';
import { pgTable, text, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { workers } from './workers.ts';

/**
 * One of the host's providers or pools given to a worker that runs the standard loop: its runs may call that one's
 * models, through the router. A worker with none given may call every one. Written only by `attachProvider` and
 * `detachProvider`. A worker whose own loop offers models of its own reads none of these.
 */
export const workerProviders = pgTable(
  'worker_providers',
  {
    id: id(),
    workerId: uuid('worker_id')
      .notNull()
      .references(() => workers.id, { onDelete: 'cascade' }),
    // A provider's or pool's name in the host's models area, as a model id names it: plain text, since that table is
    // not this package's. A name the host no longer has offers nothing.
    name: text('name').notNull(),
    createdAt: moment('created_at').notNull().defaultNow(),
  },
  (table) => [uniqueIndex('uq_worker_providers_worker_id_name').on(table.workerId, table.name)],
);

/** A provider given to a worker, as read. */
export type WorkerProvider = typeof workerProviders.$inferSelect;
