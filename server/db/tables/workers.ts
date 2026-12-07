import { id, moment } from '@cubicecho/server-kit/columns';
import { sql } from 'drizzle-orm';
import { boolean, check, index, integer, pgTable, text, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

/** The built-in worker's name, kept for it: the agent loops that run inside the router process. */
export const LOCAL_WORKER_NAME = 'local';

/**
 * Where agent loops run: `local`, inside the router, or a worker process on another machine that dials in with its
 * worker key. A run goes to a worker that offers its agent's model. Only the key's hash is kept: the key itself exists in the answer that made it.
 */
export const workers = pgTable(
  'workers',
  {
    id: id(),
    /** A router name, for people. `local` is the built-in worker's, and nobody else's. */
    name: text('name').notNull(),
    /** SHA-256 of the whole key, in hex. Null for `local` alone, which dials nothing. */
    keyHash: text('key_hash'),
    /** The key's prefix and first characters, in the clear, so people can tell keys apart. Null with no key. */
    keyPrefix: text('key_prefix'),
    /** Whether it has a key: what the API serves in place of the hash. Kept by Postgres. */
    keySet: boolean('key_set').notNull().generatedAlwaysAs(sql`key_hash is not null`),
    /** Who made it, as the host's users table names them: a plain id, with no foreign key. Null for `local`. */
    createdBy: uuid('created_by'),
    createdAt: moment('created_at').notNull().defaultNow(),
    /** When it last dialled in. Null until it has. */
    lastSeenAt: moment('last_seen_at'),
    /** The machine it said it runs on, when it last dialled in. */
    host: text('host'),
    /** The worker's version, when it last dialled in. */
    version: text('version'),
    /**
     * The models its own loop offers, as `<provider>/<model>`, as its last hello said. Empty for a worker on the standard
     * loop, which offers the models of the providers it is given (`worker_providers`) through the router.
     */
    models: text('models').array().notNull().default(sql`'{}'::text[]`),
    /** Whether it takes runs. Off, a run that would go to it is refused, and its workspaces keep it. */
    enabled: boolean('enabled').notNull().default(true),
    /**
     * The most runs it may run at once, as a person set it. Null for `WORKER_DEFAULTS.maxConcurrentRuns`, or, on
     * `local`, for no limit. A remote worker's own machine may hold it lower.
     */
    maxConcurrentRuns: integer('max_concurrent_runs'),
  },
  (table) => [
    uniqueIndex('uq_workers_name').on(table.name),
    uniqueIndex('uq_workers_key_hash').on(table.keyHash),
    index('idx_workers_created_by').on(table.createdBy),
    // `local` is the one worker with no key: it runs inside the router, so nothing dials in as it.
    check('ck_workers_local_keyless', sql`(${table.name} = 'local') = (${table.keyHash} is null)`),
    check('ck_workers_max_concurrent_runs', sql`${table.maxConcurrentRuns} >= 1`),
    check('ck_workers_key_prefix', sql`(${table.keyHash} is null) = (${table.keyPrefix} is null)`),
  ],
);

/** A worker row as read. */
export type WorkerRow = typeof workers.$inferSelect;
/** A worker row as inserted. */
export type NewWorkerRow = typeof workers.$inferInsert;
