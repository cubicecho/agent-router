import {
  badInput,
  graphqlLogger,
  type OperationLimitSettings,
  REQUEST_ID,
  useOperationLimits,
} from '@cubicecho/server-kit/graphql';
import { NoSchemaIntrospectionCustomRule } from 'graphql';
import { createYoga, type Plugin } from 'graphql-yoga';
import type { AgentRouter } from '../agent-router.ts';
import { API_KEY_HEADER, ConflictingKeysError, readCaller } from '../auth/caller.ts';
import { type AgentContext, CALLER_USER, type Caller } from '../core/context.ts';
import type { DB } from '../db/client.ts';
import type { PeoplePort } from '../ports.ts';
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

/** Refuses introspection, so a production host doesn't hand out its schema. */
const useNoIntrospection = (): Plugin => ({
  onValidate: ({ addValidationRule }) => {
    addValidationRule(NoSchemaIntrospectionCustomRule);
  },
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
  /** A request that presents no credential is the admin, and introspection stays on even in production. */
  secureLocalNet: boolean;
  /** Turns GraphiQL off, and introspection too unless `secureLocalNet` is on. */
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
    // On a trusted network the schema is no secret, and tools such as Symphony read it by introspection.
    plugins: [
      useOperationLimits(OPERATION_LIMITS),
      ...(isProduction && secureLocalNet === false ? [useNoIntrospection()] : []),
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
