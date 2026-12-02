import { badInput, conflict, notFound, parseOrThrow } from '@cubicecho/server-kit/graphql';
import { eq } from 'drizzle-orm';
import { extendSchema, type GraphQLSchema, parse } from 'graphql';
import { requireUser } from '../auth/caller.ts';
import { mintKey } from '../auth/keys.ts';
import type { AgentContext } from '../core/context.ts';
import { WORKER_KEY_PREFIX } from '../core/wire.ts';
import type { Transaction } from '../db/client.ts';
import { LOCAL_WORKER_NAME, type WorkerRow, workers } from '../db/tables/workers.ts';
import { workspaces } from '../db/tables/workspaces.ts';
import { objectType } from '../graphql/object-type.ts';
import { selectedId } from '../graphql/selected-id.ts';
import { tellHost } from '../graphql/write-guards.ts';
import type { LifecyclePort } from '../ports.ts';
import { workerInput } from './input.ts';

const WORKERS_SDL = parse(`
  "A worker with a new key. The secret is in this answer and nowhere else, so show it to the person now."
  type CreatedWorkerKey {
    worker: Worker!
    "The whole key, for the worker to dial in with."
    secret: String!
  }

  extend type Worker {
    "Whether it can take runs now: its channel to the router is open. The local worker always can. Select id with it."
    online: Boolean!
    "The servers it offers its runs on its own machine, as it last said. None for local, or offline. Select id with it."
    localServers: [String!]!
  }

  extend type Mutation {
    "Adds a remote worker, with its key. No workspace runs on it until one is set to."
    createWorker(name: String!): CreatedWorkerKey!
    "Gives a worker a new key. The old one stops working at once. The local worker has no key."
    rotateWorkerKey(id: UUID!): CreatedWorkerKey!
    """
    Removes a worker. Refused while a workspace runs on it, and for the local worker. Its runs stay, naming none.
    True when there was such a worker.
    """
    deleteWorker(id: UUID!): Boolean!
    """
    Turns a worker on or off, local included. Off, a run that would go to it is refused with 503 worker_off, and its
    workspaces keep it, so turning it back on restores them. Runs already going carry on.
    """
    setWorkerEnabled(id: UUID!, enabled: Boolean!): Worker!
  }
`);

/** What a person is told when they reach for the built-in worker's key, or try to delete it. */
const LOCAL_KEPT = `"${LOCAL_WORKER_NAME}" runs inside the router: it has no key, and it can't be deleted.`;

/**
 * Reads a remote worker for a change, refusing the built-in one.
 *
 * @param tx - The change's transaction.
 * @param id - The worker.
 * @returns Its row, or undefined for a worker that doesn't exist.
 * @throws BAD_USER_INPUT for `local`.
 */
async function remoteWorker(tx: Transaction, id: string): Promise<WorkerRow | undefined> {
  const [worker] = await tx.select().from(workers).where(eq(workers.id, id));
  if (worker?.name === LOCAL_WORKER_NAME) {
    throw badInput(LOCAL_KEPT);
  }
  return worker;
}

/**
 * Adds the worker fields CRUD can't express: whether a worker is online and the servers it offers, making a worker
 * with its key, rotating the key, and removing a worker. Workers have no generated writes, so `local` is never renamed
 * or deleted.
 *
 * @param schema - Schema to extend.
 * @param lifecycle - The host's lifecycle port, told of a worker deleted once the delete commits.
 * @returns The extended schema.
 */
export function applyWorkersExtension(schema: GraphQLSchema, lifecycle: LifecyclePort): GraphQLSchema {
  const extended = extendSchema(schema, WORKERS_SDL);
  const mutations = objectType(extended, 'Mutation').getFields();
  const workerFields = objectType(extended, 'Worker').getFields();

  workerFields.online.resolve = (parent: { id?: string }, _args: unknown, ctx: AgentContext): boolean => {
    const id = selectedId(parent, 'worker', 'online');
    const isLocal = ctx.snapshot.current().workers.get(id)?.name === LOCAL_WORKER_NAME;
    return isLocal || ctx.runs.workers.registry.isOnline(id);
  };
  workerFields.localServers.resolve = (parent: { id?: string }, _args: unknown, ctx: AgentContext): string[] =>
    ctx.runs.workers.registry.localServers(selectedId(parent, 'worker', 'localServers')).map((server) => server.name);

  mutations.createWorker.resolve = async (_parent: unknown, args: { name: string }, ctx: AgentContext) => {
    const { userId } = requireUser(ctx.caller);
    const { name } = parseOrThrow(workerInput, args);
    const { secret, hash, start } = mintKey(WORKER_KEY_PREFIX);
    const worker = await ctx.db.transaction(async (tx) => {
      const [taken] = await tx.select({ id: workers.id }).from(workers).where(eq(workers.name, name));
      if (taken !== undefined) {
        throw badInput('A worker with that name already exists.');
      }
      const [created] = await tx
        .insert(workers)
        .values({ name, keyHash: hash, keyPrefix: start, createdBy: userId })
        .returning();
      return created;
    });
    // Before answering, so the worker can dial in at once.
    await ctx.snapshot.rebuild();
    return { worker, secret };
  };

  mutations.rotateWorkerKey.resolve = async (_parent: unknown, args: { id: string }, ctx: AgentContext) => {
    requireUser(ctx.caller);
    const { secret, hash, start } = mintKey(WORKER_KEY_PREFIX);
    const worker = await ctx.db.transaction(async (tx) => {
      const existing = await remoteWorker(tx, args.id);
      if (existing === undefined) {
        throw notFound('Worker not found.');
      }
      const [rotated] = await tx
        .update(workers)
        .set({ keyHash: hash, keyPrefix: start })
        .where(eq(workers.id, args.id))
        .returning();
      return rotated;
    });
    // Before answering, so the old key is refused from the next request.
    await ctx.snapshot.rebuild();
    return { worker, secret };
  };

  mutations.setWorkerEnabled.resolve = async (
    _parent: unknown,
    args: { id: string; enabled: boolean },
    ctx: AgentContext,
  ) => {
    requireUser(ctx.caller);
    const [worker] = await ctx.db
      .update(workers)
      .set({ enabled: args.enabled })
      .where(eq(workers.id, args.id))
      .returning();
    if (worker === undefined) {
      throw notFound('Worker not found.');
    }
    // Before answering, so the next run sees it.
    await ctx.snapshot.rebuild();
    return worker;
  };

  mutations.deleteWorker.resolve = async (_parent: unknown, args: { id: string }, ctx: AgentContext) => {
    requireUser(ctx.caller);
    const deleted = await ctx.db.transaction(async (tx) => {
      const existing = await remoteWorker(tx, args.id);
      if (existing === undefined) {
        return false;
      }
      const [placed] = await tx
        .select({ slug: workspaces.slug })
        .from(workspaces)
        .where(eq(workspaces.workerId, args.id))
        .limit(1);
      if (placed !== undefined) {
        throw conflict(`Workspace "${placed.slug}" runs on this worker. Move it to another worker first.`);
      }
      await tx.delete(workers).where(eq(workers.id, args.id));
      return true;
    });
    if (deleted) {
      await tellHost('workerDeleted', () => lifecycle.workerDeleted(args.id));
    }
    await ctx.snapshot.rebuild();
    return deleted;
  };

  return extended;
}
