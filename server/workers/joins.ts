import { and, asc, count, eq, gt, lt } from 'drizzle-orm';
import { mintKey } from '../auth/keys.ts';
import type { JoinSettings } from '../core/defaults.ts';
import { hashJoinSecret, JoinStatus } from '../core/join.ts';
import { MS_PER_MINUTE, WORKER_KEY_PREFIX } from '../core/wire.ts';
import type { DB } from '../db/client.ts';
import { type WorkerJoinRequest, workerJoinRequests } from '../db/tables/worker-join-requests.ts';
import { workers } from '../db/tables/workers.ts';
import type { JoinAnswer, JoinAsk } from '../runner/protocol.ts';

// Join requests, as the join doors and the GraphQL fields read and write them. A request waits for an admin, is
// approved or rejected, and an approved one waits for its worker to collect the key, all within `expiryMinutes`.

/** What a request to join is answered with. */
export type AskOutcome = { ok: true; status: JoinStatus } | { ok: false; reason: typeof TOO_MANY_WAITING };

/** Why a request to join was not recorded: too many already wait for an admin. */
export const TOO_MANY_WAITING = 'too_many_waiting' as const;

/**
 * When a request made or approved now stops waiting.
 *
 * @param settings - The join settings.
 * @param now - The time now.
 * @returns The expiry.
 */
export function expiryFrom(settings: Pick<JoinSettings, 'expiryMinutes'>, now: Date): Date {
  return new Date(now.getTime() + settings.expiryMinutes * MS_PER_MINUTE);
}

/**
 * How a request is now: its stored status, or expired once a waiting or approved one is past its expiry.
 *
 * @param request - The request.
 * @param now - The time now.
 * @returns Its status.
 */
export function joinStatusOf(request: Pick<WorkerJoinRequest, 'status' | 'expiresAt'>, now: Date): JoinStatus {
  const isOpen = request.status === JoinStatus.Waiting || request.status === JoinStatus.Approved;
  if (isOpen && request.expiresAt.getTime() <= now.getTime()) {
    return JoinStatus.Expired;
  }
  // The column's check holds it to the stored statuses.
  return request.status as JoinStatus;
}

/**
 * Clears the requests that ended longer than `keepMinutes` ago, so a worker still polling has heard how its ended.
 *
 * @param db - The database.
 * @param settings - The join settings.
 * @param now - The time now.
 */
export async function pruneJoinRequests(db: DB, settings: JoinSettings, now: Date): Promise<void> {
  const before = new Date(now.getTime() - settings.keepMinutes * MS_PER_MINUTE);
  await db.delete(workerJoinRequests).where(lt(workerJoinRequests.expiresAt, before));
}

/**
 * Lists the requests waiting for an admin, oldest first.
 *
 * @param db - The database.
 * @param now - The time now.
 * @returns The requests.
 */
export function waitingJoinRequests(db: DB, now: Date): Promise<WorkerJoinRequest[]> {
  return db
    .select()
    .from(workerJoinRequests)
    .where(and(eq(workerJoinRequests.status, JoinStatus.Waiting), gt(workerJoinRequests.expiresAt, now)))
    .orderBy(asc(workerJoinRequests.requestedAt));
}

/**
 * Records a worker's request to join. Asking again with the same secret records nothing more, and answers how the
 * request is, so a worker that restarted while it waited carries on.
 *
 * @param db - The database.
 * @param ask - What the worker said.
 * @param address - The address the request came from, or null.
 * @param settings - The join settings.
 * @param now - The time now.
 * @returns How the request is, or that too many already wait.
 */
export async function askToJoin(
  db: DB,
  ask: JoinAsk,
  address: string | null,
  settings: JoinSettings,
  now: Date,
): Promise<AskOutcome> {
  await pruneJoinRequests(db, settings, now);
  const [known] = await db.select().from(workerJoinRequests).where(eq(workerJoinRequests.secretHash, ask.secretHash));
  if (known !== undefined) {
    return { ok: true, status: joinStatusOf(known, now) };
  }
  const [waiting] = await db
    .select({ total: count() })
    .from(workerJoinRequests)
    .where(and(eq(workerJoinRequests.status, JoinStatus.Waiting), gt(workerJoinRequests.expiresAt, now)));
  if ((waiting?.total ?? 0) >= settings.maxWaiting) {
    return { ok: false, reason: TOO_MANY_WAITING };
  }
  await db
    .insert(workerJoinRequests)
    .values({ ...ask, address, requestedAt: now, expiresAt: expiryFrom(settings, now) })
    .onConflictDoNothing();
  return { ok: true, status: JoinStatus.Waiting };
}

/**
 * Answers a worker collecting its request: how it is, or, the first time it is collected once approved, its worker's
 * key. The key is made here, so no key is ever stored, and the one the approval made stops working.
 *
 * @param db - The database.
 * @param secret - The join secret the worker asked with.
 * @param now - The time now.
 * @returns The answer, or null when no request has that secret.
 */
export async function collectJoin(db: DB, secret: string, now: Date): Promise<JoinAnswer | null> {
  return db.transaction(async (tx) => {
    const [request] = await tx
      .select()
      .from(workerJoinRequests)
      .where(eq(workerJoinRequests.secretHash, hashJoinSecret(secret)))
      .for('update');
    if (request === undefined) {
      return null;
    }
    const status = joinStatusOf(request, now);
    if (status !== JoinStatus.Approved) {
      return { status };
    }
    const { workerId } = request;
    if (workerId === null) {
      throw new Error('An approved join request names no worker.');
    }
    const { secret: key, hash, start } = mintKey(WORKER_KEY_PREFIX);
    const [worker] = await tx
      .update(workers)
      .set({ keyHash: hash, keyPrefix: start })
      .where(eq(workers.id, workerId))
      .returning({ name: workers.name });
    if (worker === undefined) {
      // Deleting the worker deletes its request, so this is a bug.
      throw new Error('An approved join request names a worker that is gone.');
    }
    await tx
      .update(workerJoinRequests)
      .set({ status: JoinStatus.Collected })
      .where(eq(workerJoinRequests.id, request.id));
    return { status: JoinStatus.Approved, key, worker: worker.name };
  });
}
