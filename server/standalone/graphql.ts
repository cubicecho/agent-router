import {
  badInput,
  graphqlLogger,
  type OperationLimitSettings,
  REQUEST_ID,
  useIntrospectionGate,
  useOperationLimits,
} from '@cubicecho/server-kit/graphql';
import { createYoga } from 'graphql-yoga';
import type { AgentRouter } from '../agent-router.ts';
import { API_KEY_HEADER, ConflictingKeysError, readCaller } from '../auth/caller.ts';
import { type AgentContext, CALLER_USER, type Caller } from '../core/context.ts';
import type { DB } from '../db/client.ts';
import { type PeoplePort, Role } from '../ports.ts';
import { withHostFields } from './host-fields.ts';
import type { McpLinkStore } from './mcp-links.ts';
import type { McpTools } from './mcp-tools.ts';
import type { StandaloneModels } from './models.ts';
import { STANDALONE_ADMIN } from './ports.ts';
import type { ProviderStore } from './providers.ts';

// /graphql for the standalone host: agent-router's schema with the host's providers beside it, behind the bounds a host puts on any operation,
// since the schema answers whatever shape it is asked for.

/** Where this host's bounds differ from the kit's: a run's record nests deeper, and costs more, than its defaults allow. */
const OPERATION_LIMITS: Readonly<Partial<OperationLimitSettings>> = Object.freeze({
  maxDepth: 10,
  maxAliases: 30,
  maxCost: 50_000,
});

/** What the handler reads a caller with. */
export interface GraphQLHandlerDeps {
  db: DB;
  router: AgentRouter;
  people: PeoplePort;
  /** The host's providers, served beside agent-router's fields. */
  providers: ProviderStore;
  /** Lists each provider's models, for `Provider.models`. */
  models: Pick<StandaloneModels, 'modelsOf'>;
  /** The workspaces' MCP links, served as `Workspace.mcp`. */
  links: McpLinkStore;
  /** Lists a link's servers when it is set. */
  mcp: Pick<McpTools, 'serversOf' | 'forget'>;
  /** Where workers and apps reach the router, served as `publicUrl`; null when the host wasn't told. */
  publicUrl: string | null;
  /** A request that presents no credential is the admin. */
  secureLocalNet: boolean;
  /** Turns GraphiQL off, and introspection for everyone but the admin. */
  isProduction: boolean;
  now?: () => Date;
}

/**
 * Whether a request presents no credential at all: no `Authorization`, no `x-api-key`.
 *
 * @param headers - Its headers.
 * @returns Whether it presents nothing.
 */
function presentsNothing(headers: Headers): boolean {
  return (headers.get('authorization') ?? '').trim() === '' && (headers.get(API_KEY_HEADER) ?? '').trim() === '';
}

/**
 * Whether a request is the admin's: the admin token as a Bearer, or nothing at all on a trusted network. A workspace's
 * or a worker's key is not: those call the operations they were written for and have no use for the schema.
 *
 * @param people - The people port, which knows the admin token.
 * @param secureLocalNet - Whether a request that presents nothing is the admin.
 * @param headers - The request's headers.
 * @returns Whether it is the admin.
 */
async function isAdmin(people: PeoplePort, secureLocalNet: boolean, headers: Headers): Promise<boolean> {
  if (secureLocalNet && presentsNothing(headers)) {
    return true;
  }
  const user = await people.sessionUser(headers);
  return user?.role === Role.Admin;
}

/**
 * Builds the Yoga handler for /graphql over agent-router's schema.
 *
 * @param deps - The database, agent-router, the people port, the host's providers and address, and the trusted-network
 *   switch.
 * @returns The Yoga instance, callable as Express middleware.
 */
export function createStandaloneGraphQL({
  db,
  router,
  people,
  providers,
  models,
  links,
  mcp,
  publicUrl,
  secureLocalNet,
  isProduction,
  now = () => new Date(),
}: GraphQLHandlerDeps) {
  return createYoga<Record<string, unknown>, AgentContext>({
    schema: withHostFields(router.schema, { providers, models, links, mcp, publicUrl }),
    graphqlEndpoint: '/graphql',
    graphiql: isProduction === false,
    logging: graphqlLogger(),
    requestId: REQUEST_ID,
    // In production only the admin introspects: the one key its operators hold, which tools such as Symphony read
    // the schema with. Everyone else is refused, and gets no "Did you mean" hints.
    plugins: [
      useOperationLimits(OPERATION_LIMITS),
      ...(isProduction
        ? [useIntrospectionGate({ allow: (request: Request) => isAdmin(people, secureLocalNet, request.headers) })]
        : []),
    ],
    context: async ({ request }): Promise<AgentContext> => {
      let caller: Caller | null;
      try {
        caller = await readCaller({ people, snapshot: router.snapshot.current(), now: now() }, request.headers);
      } catch (error) {
        throw error instanceof ConflictingKeysError ? badInput(error.message) : error;
      }
      // On a trusted network, whoever presents nothing is the admin. A key is still read as the key.
      if (caller === null && secureLocalNet && presentsNothing(request.headers)) {
        caller = { kind: CALLER_USER, ...STANDALONE_ADMIN };
      }
      return { db, snapshot: router.snapshot, runs: router.runs, caller, request };
    },
  });
}
