import { connectionOptions, prepareDatabase, requiresSsl } from '@cubicecho/server-kit/db';
import { holdPostgresLock, type ReleaseLock } from '@cubicecho/server-kit/lock';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import pg from 'pg';
import { POOL_DEFAULTS } from '../core/defaults.ts';
import { AGENT_ROUTER_MIGRATIONS, type DB } from '../db/client.ts';
import { relations } from '../db/relations.ts';
import { STANDALONE_MIGRATIONS } from './tables.ts';

// The standalone host's Postgres: opened, prepared, claimed and migrated at boot, closed at shutdown.

/**
 * What the lock is on: the same in every standalone agent-router, and not ai-router's, so the two never share a database
 * by accident.
 */
const LOCK_KEY = 'agent-router';

/** How long the lock's connection may sit idle before TCP keepalive probes it. */
export const LOCK_KEEP_ALIVE_DELAY_MS = 10_000;

/** The standalone host's Postgres, and what boot and shutdown do with it. */
export interface StandaloneDatabase {
  db: DB;
  /** Where it is, for the boot log, with no password in it. */
  location: string;
  /** Waits for Postgres, creates the database when it is missing, and refuses a server it can't run on. */
  prepare: () => Promise<void>;
  /** Makes this process the database's only agent-router, or throws. */
  claim: () => Promise<void>;
  /** Applies agent-router's migrations, then the standalone host's own. */
  migrate: () => Promise<void>;
  /** Closes the pool and releases the claim. */
  close: () => Promise<void>;
}

/**
 * Opens the standalone host's Postgres. Nothing connects until the first query.
 *
 * @param connectionString - A postgres:// URL.
 * @param isProduction - Whether to force TLS to a host that is not private.
 * @param onLockLost - Called once if the claim's connection drops: from then on another agent-router may claim it.
 * @returns The database, not yet claimed or migrated.
 */
export function openStandaloneDatabase(
  connectionString: string,
  isProduction: boolean,
  onLockLost: (error: Error) => void,
): StandaloneDatabase {
  // postgres-js lets go of a connection that drops while idle, and opens another for the next query.
  const client = drizzle({
    connection: { url: connectionString, ...connectionOptions(connectionString, isProduction) },
    relations,
  });
  const db: DB = client;
  const url = new URL(connectionString);
  let unlock: ReleaseLock | null = null;
  return {
    db,
    location: `postgres ${url.hostname}${url.pathname}`,
    prepare: () => prepareDatabase(db, { url: connectionString, isProduction }),
    claim: async () => {
      const mustForceSsl = isProduction && requiresSsl(connectionString);
      const session = new pg.Client({
        connectionString,
        // As `connectionOptions` has it: encrypted, whoever signed the certificate.
        ...(mustForceSsl ? { ssl: { rejectUnauthorized: false } } : {}),
        keepAlive: true,
        keepAliveInitialDelayMillis: LOCK_KEEP_ALIVE_DELAY_MS,
      });
      unlock = await holdPostgresLock(session, {
        app: 'agent-router',
        key: LOCK_KEY,
        onLost: onLockLost,
        advice: 'Two on one database would route from different snapshots: stop the other one first.',
      });
    },
    migrate: async () => {
      await migrate(client, AGENT_ROUTER_MIGRATIONS);
      await migrate(client, STANDALONE_MIGRATIONS);
    },
    close: async () => {
      // The pool first, so the last write is in before another agent-router may claim the database.
      await client.$client.end({ timeout: POOL_DEFAULTS.closeTimeoutSeconds });
      await unlock?.();
    },
  };
}
