import { badInput, conflict, notFound, parseOrThrow } from '@cubicecho/server-kit/graphql';
import { and, eq } from 'drizzle-orm';
import { extendSchema, type GraphQLSchema, parse } from 'graphql';
import { requireUser } from '../auth/caller.ts';
import type { AgentContext } from '../core/context.ts';
import type { JoinSettings } from '../core/defaults.ts';
import { isJoinCode, JoinStatus, joinCode } from '../core/join.ts';
import { type WorkerJoinRequest, workerJoinRequests } from '../db/tables/worker-join-requests.ts';
import type { WorkerRow } from '../db/tables/workers.ts';
import { objectType } from '../graphql/object-type.ts';
import { workerInput } from './input.ts';
import { expiryFrom, joinStatusOf, waitingJoinRequests } from './joins.ts';
import { makeWorker } from './make-worker.ts';

const JOIN_SDL = parse(`
  """
  A worker with no key asking to join. Approve it with approveJoin, and the worker collects its key itself. Its join
  secret is never served.
  """
  type JoinRequest {
    id: UUID!
    "The code the worker logged when it asked, such as K7QF-3M2X. Compare it with the worker's log before approving."
    code: String!
    "The machine it said it runs on."
    host: String!
    "The address the request came from, as the router read it. Null when it read none."
    address: String
    "The worker program's version."
    version: String!
    "The names of the servers it offers its runs."
    servers: [String!]!
    requestedAt: DateTime!
    "When it stops waiting for an admin."
    expiresAt: DateTime!
  }

  extend type Query {
    "The workers waiting to join, oldest first. A request waits 15 minutes for an admin."
    joinRequests: [JoinRequest!]!
  }

  extend type Mutation {
    """
    Approves a worker's request to join: makes the worker as createWorker does, with this name, and the worker
    collects its key itself, once, within 15 minutes. code is the join code the worker logged; the router may require
    it, and refuses one that doesn't match.
    """
    approveJoin(id: UUID!, name: String!, code: String): Worker!
    "Rejects a worker's request to join: the worker hears so and stops. True when such a request was waiting."
    rejectJoin(id: UUID!): Boolean!
  }
`);

/** What the join fields read: whether the code is needed, how long a request waits, and the clock. */
export interface JoinFieldsDeps {
  join: JoinSettings;
  now: () => Date;
}

/** A join request as `joinRequests` serves it. */
type ServedJoinRequest = Omit<WorkerJoinRequest, 'secretHash' | 'status' | 'workerId'> & { code: string };

/**
 * Serves a request without its secret's hash, with the code read from it.
 *
 * @param request - The request.
 * @returns What `JoinRequest` serves.
 */
function served({ secretHash, status: _status, workerId: _workerId, ...rest }: WorkerJoinRequest): ServedJoinRequest {
  return { ...rest, code: joinCode(secretHash) };
}

/**
 * Checks the code an admin gave against a request's. A code given is always checked; none is refused only when the
 * host requires it.
 *
 * @param code - The code typed, if any.
 * @param request - The request.
 * @param isRequired - Whether the host requires the code.
 * @throws BAD_USER_INPUT for a missing code the host requires, or one that doesn't match.
 */
function checkCode(code: string | null | undefined, request: WorkerJoinRequest, isRequired: boolean): void {
  const isMissing = code === undefined || code === null || code.trim() === '';
  if (isMissing) {
    if (isRequired) {
      throw badInput('Give the join code the worker logged when it asked, such as code: "K7QF-3M2X".');
    }
    return;
  }
  if (isJoinCode(code, request.secretHash) === false) {
    throw badInput("That code isn't this request's. Compare it with the code the worker logged.");
  }
}

/**
 * Adds the join fields: the requests waiting, and approving or rejecting one.
 *
 * @param schema - Schema to extend.
 * @param deps - The join settings and the clock.
 * @returns The extended schema.
 */
export function applyJoinExtension(schema: GraphQLSchema, { join, now }: JoinFieldsDeps): GraphQLSchema {
  const extended = extendSchema(schema, JOIN_SDL);
  const mutations = objectType(extended, 'Mutation').getFields();
  const queries = objectType(extended, 'Query').getFields();

  queries.joinRequests.resolve = async (_parent: unknown, _args: unknown, ctx: AgentContext) => {
    requireUser(ctx.caller);
    return (await waitingJoinRequests(ctx.db, now())).map(served);
  };

  mutations.approveJoin.resolve = async (
    _parent: unknown,
    args: { id: string; name: string; code?: string | null },
    ctx: AgentContext,
  ): Promise<WorkerRow> => {
    const { userId } = requireUser(ctx.caller);
    const { name } = parseOrThrow(workerInput, { name: args.name });
    const worker = await ctx.db.transaction(async (tx) => {
      const [request] = await tx
        .select()
        .from(workerJoinRequests)
        .where(eq(workerJoinRequests.id, args.id))
        .for('update');
      if (request === undefined) {
        throw notFound('Join request not found. It may have ended and been cleared.');
      }
      const at = now();
      const status = joinStatusOf(request, at);
      if (status === JoinStatus.Expired) {
        throw conflict('This join request expired. The worker has to ask again.');
      }
      if (status !== JoinStatus.Waiting) {
        throw conflict(`This join request was ${status} already.`);
      }
      checkCode(args.code, request, join.requireCode);
      const made = await makeWorker(tx, { name, createdBy: userId, host: request.host, version: request.version });
      await tx
        .update(workerJoinRequests)
        .set({ status: JoinStatus.Approved, workerId: made.worker.id, expiresAt: expiryFrom(join, at) })
        .where(eq(workerJoinRequests.id, request.id));
      return made.worker;
    });
    // Before answering, so the worker shows in the list at once. Its key is made when the worker collects it.
    await ctx.snapshot.rebuild();
    return worker;
  };

  mutations.rejectJoin.resolve = async (_parent: unknown, args: { id: string }, ctx: AgentContext) => {
    requireUser(ctx.caller);
    const rejected = await ctx.db
      .update(workerJoinRequests)
      .set({ status: JoinStatus.Rejected })
      .where(and(eq(workerJoinRequests.id, args.id), eq(workerJoinRequests.status, JoinStatus.Waiting)))
      .returning({ id: workerJoinRequests.id });
    return rejected.length > 0;
  };

  return extended;
}
