import { badInput, conflict, notFound, parseOrThrow } from '@cubicecho/server-kit/graphql';
import { and, eq } from 'drizzle-orm';
import { extendSchema, type GraphQLSchema, parse } from 'graphql';
import { requireUser } from '../auth/caller.ts';
import { mintKey } from '../auth/keys.ts';
import type { AgentContext } from '../core/context.ts';
import { nameSchema } from '../core/names.ts';
import { WORKER_KEY_PREFIX } from '../core/wire.ts';
import type { Transaction } from '../db/client.ts';
import type { Snapshot } from '../db/snapshot.ts';
import { workerProviders } from '../db/tables/worker-providers.ts';
import { LOCAL_WORKER_NAME, type WorkerRow, workers } from '../db/tables/workers.ts';
import { workspaceWorkers } from '../db/tables/workspace-workers.ts';
import { workspaces } from '../db/tables/workspaces.ts';
import { objectType } from '../graphql/object-type.ts';
import { selectedId } from '../graphql/selected-id.ts';
import { tellHost } from '../graphql/write-guards.ts';
import { splitModelId } from '../models/naming.ts';
import type { AgentRouterPorts, ModelsPort } from '../ports.ts';
import { workerInput, workerLimitInput } from './input.ts';
import { concurrentRunLimit } from './limits.ts';

const WORKERS_SDL = parse(`
  "A worker with a new key. The secret is in this answer and nowhere else, so show it to the person now."
  type CreatedWorkerKey {
    worker: Worker!
    "The whole key, for the worker to dial in with."
    secret: String!
  }

  "A model some worker offers: one an agent can name, and run on the workers listed."
  type OfferedModel {
    "As an agent names it: <provider>/<model>, or a pool's name."
    ref: String!
    "The provider, or the pool, it comes from."
    provider: String!
    "Its id at the provider. The pool's name for a pool."
    id: String!
    "The context window its provider states, in tokens. Null when it states none, or for a worker's own model."
    contextLength: Int
    "The workers that offer it, local first, then by name."
    workers: [Worker!]!
    "Whether one of them can take a run now: on, and online."
    available: Boolean!
  }

  extend type Query {
    """
    Every model a worker offers: the models its own loop serves, or for a worker on the standard loop, the models of
    the providers and pools it is given, or of every one when it is given none. A provider's models are listed only
    when the host can list them.
    """
    offeredModels: [OfferedModel!]!
  }

  extend type Worker {
    "Whether it can take runs now: its channel to the router is open. The local worker always can. Select id with it."
    online: Boolean!
    "The servers it offers its runs on its own machine, as it last said. None for local, or offline. Select id with it."
    localServers: [String!]!
    "The runs it is running now, in this router process. A run waiting on its app isn't counted. Select id with it."
    concurrentRuns: Int!
    """
    The most runs it may run at once: the limit set, or the router's default of 8, or less where its own machine holds
    it lower. Null for no limit, as local with none set. Select id with it.
    """
    concurrentRunLimit: Int
  }

  extend type Mutation {
    "Adds a remote worker, with its key. Once it dials in, it takes the runs of agents whose model it offers."
    createWorker(name: String!): CreatedWorkerKey!
    "Gives a worker a new key. The old one stops working at once. The local worker has no key."
    rotateWorkerKey(id: UUID!): CreatedWorkerKey!
    """
    Removes a worker. Refused while a workspace is pinned to it, and for the local worker. Its runs stay, naming none.
    True when there was such a worker.
    """
    deleteWorker(id: UUID!): Boolean!
    """
    Turns a worker on or off, local included. Off, it takes no new run: one goes to another worker that offers its
    model, or is refused with 503 worker_off when none can take it. Its pins and providers stay, and runs already going
    carry on.
    """
    setWorkerEnabled(id: UUID!, enabled: Boolean!): Worker!
    """
    Gives a worker on the standard loop one of the host's providers or pools, by the name a model id starts with: its
    runs may call that one's models. A worker given none may call every one, so the first given narrows it to that.
    A worker whose own loop offers models reads none of these. Answers the worker.
    """
    attachProvider(workerId: UUID!, name: String!): Worker!
    "Takes a provider or pool back from a worker. Taking its last gives it every one again. Answers the worker."
    detachProvider(workerId: UUID!, name: String!): Worker!
    """
    Sets how many runs a worker may run at once: null for the router's default of 8, or for no limit on local. A worker
    at its limit is passed over, and a run is refused with 503 worker_busy when every worker it may go to is. Runs
    already going carry on.
    """
    setWorkerMaxConcurrentRuns(id: UUID!, maxConcurrentRuns: Int): Worker!
  }
`);

/** One entry of the catalog, before its workers are read. */
interface CatalogEntry {
  ref: string;
  provider: string;
  id: string;
  contextLength: number | null;
  workerIds: string[];
}

/** A provider's listing, as the host's models port gives it. */
type Listing = Awaited<ReturnType<NonNullable<ModelsPort['modelsOf']>>>;

/**
 * Lists the models each worker offers.
 *
 * @param snapshot - The workers, and the host's providers and pools.
 * @param ownModels - The models a worker's own loop offers: as its hello said while online, else as its last did.
 * @param [modelsOf] - Lists a provider's models, when the host can.
 * @returns The catalog, by ref, each with the ids of its workers in the order met: `local` first, then by name.
 */
async function catalogOf(
  snapshot: Snapshot,
  ownModels: (workerId: string) => readonly string[],
  modelsOf?: (providerName: string) => Promise<Listing>,
): Promise<Map<string, CatalogEntry>> {
  const listings = new Map<string, Promise<Listing>>();
  /** Lists a provider's models once per catalog. A listing that fails lists none. */
  const listingOf = (provider: string): Promise<Listing> => {
    const known = listings.get(provider);
    if (known !== undefined) {
      return known;
    }
    const listing = modelsOf === undefined ? Promise.resolve([]) : modelsOf(provider).catch(() => []);
    listings.set(provider, listing);
    return listing;
  };
  const everySource = [
    ...[...snapshot.providers.values()].filter((each) => each.enabled).map((each) => each.name),
    ...[...snapshot.pools.values()].filter((each) => each.enabled).map((each) => each.name),
  ];
  const rank = (name: string): number => (name === LOCAL_WORKER_NAME ? 0 : 1);
  const ordered = [...snapshot.workers.values()].sort(
    (a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name),
  );
  const catalog = new Map<string, CatalogEntry>();
  const add = (workerId: string, entry: Omit<CatalogEntry, 'workerIds'>): void => {
    const known = catalog.get(entry.ref) ?? { ...entry, workerIds: [] };
    if (known.workerIds.includes(workerId) === false) {
      known.workerIds.push(workerId);
    }
    catalog.set(entry.ref, known);
  };
  for (const worker of ordered) {
    const own = worker.name === LOCAL_WORKER_NAME ? [] : ownModels(worker.id);
    if (own.length > 0) {
      for (const ref of own) {
        const split = splitModelId(ref);
        add(worker.id, { ref, provider: split?.providerName ?? ref, id: split?.model ?? ref, contextLength: null });
      }
      continue;
    }
    const sources = worker.providers.length > 0 ? worker.providers : everySource;
    for (const source of sources) {
      if (snapshot.pools.has(source)) {
        add(worker.id, { ref: source, provider: source, id: source, contextLength: null });
        continue;
      }
      for (const model of await listingOf(source)) {
        const ref = `${source}/${model.id}`;
        add(worker.id, { ref, provider: source, id: model.id, contextLength: model.contextLength });
      }
    }
  }
  return catalog;
}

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
 * @param ports - The host's lifecycle port, told of a worker deleted once the delete commits, and its models, whose
 * providers' listings fill the catalog.
 * @returns The extended schema.
 */
export function applyWorkersExtension(
  schema: GraphQLSchema,
  { lifecycle, models }: Pick<AgentRouterPorts, 'lifecycle'> & Partial<Pick<AgentRouterPorts, 'models'>>,
): GraphQLSchema {
  const extended = extendSchema(schema, WORKERS_SDL);
  const mutations = objectType(extended, 'Mutation').getFields();
  const queries = objectType(extended, 'Query').getFields();
  const workerFields = objectType(extended, 'Worker').getFields();

  queries.offeredModels.resolve = async (_parent: unknown, _args: unknown, ctx: AgentContext) => {
    const snapshot = ctx.snapshot.current();
    const { registry } = ctx.runs.workers;
    const isOnline = (id: string): boolean =>
      snapshot.workers.get(id)?.name === LOCAL_WORKER_NAME || registry.isOnline(id);
    const catalog = await catalogOf(
      snapshot,
      (id) => (registry.isOnline(id) ? registry.models(id) : (snapshot.workers.get(id)?.models ?? [])),
      models?.modelsOf === undefined
        ? undefined
        : (providerName) => models.modelsOf?.(providerName) ?? Promise.resolve([]),
    );
    const rows = new Map((await ctx.db.select().from(workers)).map((row) => [row.id, row]));
    return [...catalog.values()]
      .sort((a, b) => a.ref.localeCompare(b.ref))
      .map(({ workerIds, ...entry }) => ({
        ...entry,
        workers: workerIds.flatMap((id) => rows.get(id) ?? []),
        available: workerIds.some((id) => snapshot.workers.get(id)?.enabled === true && isOnline(id)),
      }));
  };

  /**
   * Gives a worker a provider or pool, or takes it back.
   *
   * @param ctx - The request.
   * @param args - The worker, and the provider's or pool's name.
   * @param isGiven - Whether to give it.
   * @returns The worker.
   */
  const setProvider = async (
    ctx: AgentContext,
    args: { workerId: string; name: string },
    isGiven: boolean,
  ): Promise<WorkerRow> => {
    requireUser(ctx.caller);
    const name = parseOrThrow(nameSchema('Name'), args.name);
    const worker = await ctx.db.transaction(async (tx) => {
      const [row] = await tx.select().from(workers).where(eq(workers.id, args.workerId));
      if (row === undefined) {
        throw notFound('Worker not found.');
      }
      if (isGiven) {
        await tx.insert(workerProviders).values({ workerId: row.id, name }).onConflictDoNothing();
      } else {
        await tx
          .delete(workerProviders)
          .where(and(eq(workerProviders.workerId, row.id), eq(workerProviders.name, name)));
      }
      return row;
    });
    // Before answering, so the next run is placed by it.
    await ctx.snapshot.rebuild();
    return worker;
  };
  mutations.attachProvider.resolve = (_parent: unknown, args: { workerId: string; name: string }, ctx: AgentContext) =>
    setProvider(ctx, args, true);
  mutations.detachProvider.resolve = (_parent: unknown, args: { workerId: string; name: string }, ctx: AgentContext) =>
    setProvider(ctx, args, false);

  workerFields.online.resolve = (parent: { id?: string }, _args: unknown, ctx: AgentContext): boolean => {
    const id = selectedId(parent, 'worker', 'online');
    const isLocal = ctx.snapshot.current().workers.get(id)?.name === LOCAL_WORKER_NAME;
    return isLocal || ctx.runs.workers.registry.isOnline(id);
  };
  workerFields.localServers.resolve = (parent: { id?: string }, _args: unknown, ctx: AgentContext): string[] =>
    ctx.runs.workers.registry.localServers(selectedId(parent, 'worker', 'localServers')).map((server) => server.name);
  workerFields.concurrentRuns.resolve = (parent: { id?: string }, _args: unknown, ctx: AgentContext): number =>
    ctx.runs.places.onWorker(selectedId(parent, 'worker', 'concurrentRuns'));
  workerFields.concurrentRunLimit.resolve = (parent: { id?: string }, _args: unknown, ctx: AgentContext) => {
    const worker = ctx.snapshot.current().workers.get(selectedId(parent, 'worker', 'concurrentRunLimit'));
    const { registry, settings } = ctx.runs.workers;
    return worker === undefined ? null : concurrentRunLimit(worker, registry, settings);
  };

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

  mutations.setWorkerMaxConcurrentRuns.resolve = async (
    _parent: unknown,
    args: { id: string; maxConcurrentRuns?: number | null },
    ctx: AgentContext,
  ) => {
    requireUser(ctx.caller);
    const { maxConcurrentRuns = null } = parseOrThrow(workerLimitInput, args);
    const [worker] = await ctx.db.update(workers).set({ maxConcurrentRuns }).where(eq(workers.id, args.id)).returning();
    if (worker === undefined) {
      throw notFound('Worker not found.');
    }
    // Before answering, so the next run is placed by it.
    await ctx.snapshot.rebuild();
    return worker;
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
      const [pinned] = await tx
        .select({ slug: workspaces.slug })
        .from(workspaceWorkers)
        .innerJoin(workspaces, eq(workspaces.id, workspaceWorkers.workspaceId))
        .where(eq(workspaceWorkers.workerId, args.id))
        .limit(1);
      if (pinned !== undefined) {
        throw conflict(
          `Workspace "${pinned.slug}" is pinned to this worker. Take it off the workspace's workers first.`,
        );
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
