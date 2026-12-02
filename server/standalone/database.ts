import { setTimeout as sleep } from 'node:timers/promises';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { errorMessage } from '../core/error-message.ts';
import { AGENT_ROUTER_MIGRATIONS, type DB } from '../db/client.ts';
import { relations } from '../db/relations.ts';
import { holdPostgresLock, type ReleaseLock } from './lock.ts';

// The standalone host's Postgres: opened, waited for, claimed and migrated at boot, closed at shutdown.

/** How long the lock's connection may sit idle before TCP keepalive probes it. */
const LOCK_KEEP_ALIVE_DELAY_MS = 10_000;

/** How boot waits for a Postgres that is still starting. */
const WAIT: Readonly<{ timeoutMs: number; firstDelayMs: number; maxDelayMs: number; backoff: number }> = Object.freeze({
  timeoutMs: 30_000,
  firstDelayMs: 250,
  maxDelayMs: 4_000,
  backoff: 2,
});

/** What a Postgres that is still starting looks like from here. Anything else is a real failure. */
const RETRYABLE_CODES: readonly string[] = [
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  '57P03',
];

/** The standalone host's Postgres, and what boot and shutdown do with it. */
export interface StandaloneDatabase {
  db: DB;
  /** Where it is, for the boot log, with no password in it. */
  location: string;
  /** Resolves once Postgres answers, retrying while it is starting. */
  waitUntilUp: () => Promise<void>;
  /** Makes this process the database's only agent-router, or throws. */
  claim: () => Promise<void>;
  /** Applies agent-router's migrations. */
  migrate: () => Promise<void>;
  /** Closes the pool and releases the claim. */
  close: () => Promise<void>;
}

/**
 * Reads the driver or errno code of an error, or of what caused it: Drizzle wraps the driver's.
 *
 * @param error - Whatever was thrown.
 * @returns The code, or undefined.
 */
function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  if ('code' in error && typeof error.code === 'string') {
    return error.code;
  }
  return 'cause' in error ? errorCode(error.cause) : undefined;
}

/**
 * Opens the standalone host's Postgres. Nothing connects until the first query.
 *
 * @param connectionString - A postgres:// URL.
 * @param onLockLost - Called once if the claim's connection drops: from then on another agent-router may claim it.
 * @returns The database, not yet claimed or migrated.
 */
export function openStandaloneDatabase(
  connectionString: string,
  onLockLost: (error: Error) => void,
): StandaloneDatabase {
  const pool = new pg.Pool({ connectionString });
  // The pool has already let go of a connection that drops while idle, and opens another for the next query.
  pool.on('error', (error) => console.warn(`[db] an idle connection dropped: ${errorMessage(error)}`));
  const client = drizzle({ client: pool, relations });
  const db: DB = client;
  const url = new URL(connectionString);
  let unlock: ReleaseLock | null = null;
  return {
    db,
    location: `postgres ${url.hostname}${url.pathname}`,
    waitUntilUp: async () => {
      const deadline = Date.now() + WAIT.timeoutMs;
      let delayMs = WAIT.firstDelayMs;
      for (;;) {
        try {
          await db.execute(sql`select 1`);
          return;
        } catch (error) {
          const code = errorCode(error);
          const isWorthWaiting = code !== undefined && RETRYABLE_CODES.includes(code);
          if (isWorthWaiting === false || Date.now() + delayMs > deadline) {
            throw error;
          }
          console.log(`[db] Postgres is not answering yet (${code}). Trying again in ${delayMs} ms.`);
          await sleep(delayMs);
          delayMs = Math.min(delayMs * WAIT.backoff, WAIT.maxDelayMs);
        }
      }
    },
    claim: async () => {
      const session = new pg.Client({
        connectionString,
        keepAlive: true,
        keepAliveInitialDelayMillis: LOCK_KEEP_ALIVE_DELAY_MS,
      });
      unlock = await holdPostgresLock(session, onLockLost);
    },
    migrate: async () => {
      await migrate(client, AGENT_ROUTER_MIGRATIONS);
    },
    close: async () => {
      // The pool first, so the last write is in before another agent-router may claim the database.
      await pool.end();
      await unlock?.();
    },
  };
}
