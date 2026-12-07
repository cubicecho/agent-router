import { id, moment } from '@cubicecho/server-kit/columns';
import { sql } from 'drizzle-orm';
import { check, index, pgTable, text, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { workers } from './workers.ts';

/**
 * A worker with no key asking to join, until an admin approves or rejects it and the worker hears so. Only its join
 * secret's hash is kept, and never a worker key: an approved request's key is made when its worker collects it.
 * Written by the join doors and by `approveJoin` and `rejectJoin`; served only through `joinRequests`.
 */
export const workerJoinRequests = pgTable(
  'worker_join_requests',
  {
    id: id(),
    /** SHA-256 of the worker's join secret, in hex: what its collects are found by, and its code is read from. */
    secretHash: text('secret_hash').notNull(),
    /** The machine the worker said it runs on. */
    host: text('host').notNull(),
    /** The address the request came from, as the host's Express reads it. Null when it read none. */
    address: text('address'),
    /** The worker program's version. */
    version: text('version').notNull(),
    /** The names of the servers it offers its runs, as it said when it asked. */
    servers: text('servers').array().notNull().default(sql`'{}'::text[]`),
    /** `waiting`, `approved`, `rejected` or `collected`: a `JoinStatus`. Expired is read from `expiresAt`. */
    status: text('status').notNull().default('waiting'),
    /** The worker approving it made. Null until then. Its delete clears the request. */
    workerId: uuid('worker_id').references(() => workers.id, { onDelete: 'cascade' }),
    requestedAt: moment('requested_at').notNull().defaultNow(),
    /** When a waiting request stops waiting for an admin, or an approved one for its worker to collect the key. */
    expiresAt: moment('expires_at').notNull(),
  },
  (table) => [
    uniqueIndex('uq_worker_join_requests_secret_hash').on(table.secretHash),
    index('idx_worker_join_requests_worker_id').on(table.workerId),
    index('idx_worker_join_requests_expires_at').on(table.expiresAt),
    check('ck_worker_join_requests_status', sql`${table.status} in ('waiting', 'approved', 'rejected', 'collected')`),
    // A request has its worker from its approval on, and only then.
    check(
      'ck_worker_join_requests_worker',
      sql`(${table.workerId} is null) = (${table.status} in ('waiting', 'rejected'))`,
    ),
  ],
);

/** A join request as read. */
export type WorkerJoinRequest = typeof workerJoinRequests.$inferSelect;
