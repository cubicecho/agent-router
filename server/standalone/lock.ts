import { errorMessage } from '../core/error-message.ts';

// The database lock: one agent-router uses a database at a time. It is a session-level advisory lock, so it lasts as
// long as the connection that took it.

/** What `pg_try_advisory_lock` is asked for: one lock per database, the same in every standalone agent-router. */
const ADVISORY_LOCK_NAME = 'agent-router';
/** Takes the lock if nobody holds it. */
const TRY_LOCK = 'select pg_try_advisory_lock(hashtext($1)) as locked';

/** The connection that holds the lock: a `pg.Client` of its own, never one from the pool. */
export interface LockSession {
  connect: () => Promise<unknown>;
  query: (text: string, values: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'end', listener: () => void): unknown;
  end: () => Promise<void>;
}

/** Lets the lock go. */
export type ReleaseLock = () => Promise<void>;

/**
 * Builds the error for a lock this process held and no longer does.
 *
 * @param reason - What happened to its connection.
 * @returns The error.
 */
function lockLost(reason: string): Error {
  return new Error(
    `The database lock was lost (its connection dropped: ${reason}), so another agent-router could now use this database. Stopping rather than go on without it; starting again takes the lock again.`,
  );
}

/**
 * Takes the database lock and holds it for the process's life.
 *
 * @param session - A connection not yet open. Nothing else may run on it.
 * @param onLost - Called once if the connection drops while the lock is held: from then on another process may take it.
 * @returns What ends the connection, letting the lock go.
 * @throws When another agent-router holds the lock, or the connection fails. The connection is closed either way.
 */
export async function holdPostgresLock(session: LockSession, onLost: (error: Error) => void): Promise<ReleaseLock> {
  let isHeld = false;
  let isReleasing = false;
  const lose = (reason: string): void => {
    const isUnexpected = isHeld && isReleasing === false;
    if (isUnexpected) {
      isHeld = false;
      onLost(lockLost(reason));
    }
  };
  // Before the lock is held, a failing query rejects on its own; this listener also stops an unhandled 'error'.
  session.on('error', (error) => lose(errorMessage(error)));
  session.on('end', () => lose('the connection ended'));
  const release: ReleaseLock = async () => {
    isReleasing = true;
    await session.end();
  };
  try {
    await session.connect();
    const { rows } = await session.query(TRY_LOCK, [ADVISORY_LOCK_NAME]);
    if (rows[0]?.locked !== true) {
      throw new Error(
        'Another agent-router is already using this database. Two on one database would route from different snapshots, so this one is stopping.',
      );
    }
  } catch (error) {
    await release().catch(() => {});
    throw error;
  }
  isHeld = true;
  return release;
}
