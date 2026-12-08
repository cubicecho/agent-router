import { checkHealth, HTTP_DEFAULTS } from '@cubicecho/server-kit/http';
import express, { type Express } from 'express';
import { type AgentRouter, createAgentRouter } from '../agent-router.ts';
import { version } from '../core/config.ts';
import { HttpStatus } from '../core/wire.ts';
import type { DB } from '../db/client.ts';
import type { AgentRouterPorts } from '../ports.ts';
import { WORKERS_PATH } from '../runner/protocol.ts';
import type { StandaloneConfig } from './config.ts';
import { createStandaloneGraphQL } from './graphql.ts';
import { createMcpLinkStore, type McpLinkStore } from './mcp-links.ts';
import { createMcpTools, type McpTools } from './mcp-tools.ts';
import { createStandaloneModels } from './models.ts';
import { createStandalonePorts } from './ports.ts';
import { createProviderStore, type ProviderStore } from './providers.ts';
import { createSecretBox } from './secret-box.ts';

// agent-router on its own: its routes and schema mounted on one Express app, over the standalone host's ports.

/** Where the OpenAI-compatible agents endpoint is mounted. */
export const AGENTS_API_PATH = '/v1';

/** What the standalone app is built from. Tests pass PGlite and their own provider `fetch`. */
export interface StandaloneAppDeps {
  /** The database, claimed, with agent-router's and the standalone host's migrations applied, and agents upgraded. */
  db: DB;
  config: Pick<StandaloneConfig, 'secretKey' | 'secureLocalNet' | 'adminToken' | 'isProduction' | 'publicUrl'>;
  /** How providers are reached. */
  upstream?: typeof globalThis.fetch;
  /** Where the lifecycle port's notes go. */
  log?: (message: string) => void;
}

/** The app, not listening, and the agent-router behind it. */
export interface StandaloneApp {
  app: Express;
  router: AgentRouter;
  ports: AgentRouterPorts;
  /** The stored providers. */
  providers: ProviderStore;
  /** The workspaces' MCP links. */
  links: McpLinkStore;
  /** Their connections, which the boot closes on the way out. */
  mcp: McpTools;
}

/**
 * Builds the standalone app: /graphql, /v1, /mcp, /runs, /workers and /healthz.
 *
 * @param deps - The database and config.
 * @returns The app. It does not listen, and starts no run timers: the boot does both.
 */
export async function createStandaloneApp({ db, config, upstream, log }: StandaloneAppDeps): Promise<StandaloneApp> {
  const box = config.secretKey === null ? null : createSecretBox(config.secretKey);
  const providers = createProviderStore(db, box);
  const links = createMcpLinkStore(db, box);
  const mcp = createMcpTools(links);
  const models = createStandaloneModels([], upstream);
  const ports = createStandalonePorts({
    models,
    providers,
    links,
    mcp,
    adminToken: config.adminToken,
    ...(log === undefined ? {} : { log }),
  });
  // With SECURE_LOCAL_NET on, anyone on the LAN is the admin and could approve a worker, so the code is only shown.
  const router = await createAgentRouter({
    db,
    ports,
    joinOverrides: { requireCode: config.secureLocalNet === false },
  });
  const graphql = createStandaloneGraphQL({
    db,
    router,
    people: ports.people,
    providers,
    models,
    links,
    mcp,
    publicUrl: config.publicUrl,
    secureLocalNet: config.secureLocalNet,
    isProduction: config.isProduction,
  });

  const app = express();
  app.disable('x-powered-by');
  // Yoga reads a body Express already parsed, so the size cap goes here.
  app.use(graphql.graphqlEndpoint, express.json({ limit: HTTP_DEFAULTS.bodyLimit }));
  // `all`, not `use`: a mounted `use` strips the path, and Yoga matches graphqlEndpoint itself.
  app.all(graphql.graphqlEndpoint, (request, response) => graphql(request, response));
  app.use(AGENTS_API_PATH, router.routes.v1);
  app.use('/mcp', router.routes.mcp);
  app.use('/runs', router.routes.runs);
  app.use(WORKERS_PATH, router.routes.workers);
  app.get('/healthz', async (_request, response) => {
    const health = await checkHealth(db, version());
    response.status(health.ok ? HttpStatus.Ok : HttpStatus.ServiceUnavailable).json(health);
  });
  return { app, router, ports, providers, links, mcp };
}
