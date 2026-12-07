import { badInput } from '@cubicecho/server-kit/graphql';
import { eq } from 'drizzle-orm';
import { mintKey } from '../auth/keys.ts';
import { WORKER_KEY_PREFIX } from '../core/wire.ts';
import type { Transaction } from '../db/client.ts';
import { type WorkerRow, workers } from '../db/tables/workers.ts';

/** A remote worker as made, with its key's secret, which exists only here. */
export interface MadeWorker {
  worker: WorkerRow;
  /** The whole key. Never stored or logged. */
  secret: string;
}

/** What a new remote worker is made with, besides its key. */
export interface NewWorker {
  /** A router name, already checked by `workerInput`. */
  name: string;
  /** Who made it, as the host's users table names them. */
  createdBy: string;
  /** The machine it said it runs on, when it asked to join. Its hello says it again. */
  host?: string;
  /** Its version, when it asked to join. */
  version?: string;
}

/**
 * Makes a remote worker with a new key, as `createWorker` and `approveJoin` do.
 *
 * @param tx - The change's transaction.
 * @param values - Its name, its maker, and what it said of itself when it asked.
 * @returns The worker and its key's secret.
 * @throws BAD_USER_INPUT when a worker has the name already.
 */
export async function makeWorker(tx: Transaction, values: NewWorker): Promise<MadeWorker> {
  const { secret, hash, start } = mintKey(WORKER_KEY_PREFIX);
  const [taken] = await tx.select({ id: workers.id }).from(workers).where(eq(workers.name, values.name));
  if (taken !== undefined) {
    throw badInput('A worker with that name already exists.');
  }
  const [worker] = await tx
    .insert(workers)
    .values({ ...values, keyHash: hash, keyPrefix: start })
    .returning();
  if (worker === undefined) {
    throw new Error('The worker was not inserted.');
  }
  return { worker, secret };
}
