import { timingSafeEqual } from 'node:crypto';
import { ROUTER_DEFAULTS } from '../core/defaults.ts';
import type { AgentRouterPorts, HostView, PeoplePort, SessionUser } from '../ports.ts';
import { Role } from '../ports.ts';
import type { McpLinkStore } from './mcp-links.ts';
import { type McpTools, serverIdOf } from './mcp-tools.ts';
import type { StandaloneModels } from './models.ts';
import type { ProviderStore } from './providers.ts';

// The standalone host's other ports, as small as a host can be: no people but one admin, each workspace's servers
// from its one mcp-router link, and only that link to copy or let go of when agent-router copies or deletes a row.

/**
 * The one person the standalone host has: the admin, on the trusted network or with the admin token. A fixed id, so
 * what they create says the same `createdBy` across restarts.
 */
export const STANDALONE_ADMIN: Readonly<SessionUser> = Object.freeze({
  userId: '00000000-0000-4000-8000-00000000a0a0',
  role: Role.Admin,
});

/** The scheme the admin token is sent under. */
const BEARER_SCHEME = /^bearer\s+/i;

/**
 * Compares two strings in constant time.
 *
 * @param given - What the request sent.
 * @param expected - The token.
 * @returns Whether they are the same.
 */
function isSameToken(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Builds the people port: the admin token, sent as a Bearer, is the admin; nothing else is anybody.
 *
 * @param adminToken - The token, or null for none.
 * @returns The port.
 *
 * @remarks
 * The trusted network's sign-in is the handler's, not this port's: it applies to a request that presents nothing,
 * and agent-router only asks the port about a Bearer value that is not a key.
 */
export function createStandalonePeople(adminToken: string | null): PeoplePort {
  return {
    sessionUser: async (headers) => {
      const authorization = headers.get('authorization') ?? '';
      if (adminToken === null || BEARER_SCHEME.test(authorization) === false) {
        return null;
      }
      return isSameToken(authorization.replace(BEARER_SCHEME, '').trim(), adminToken) ? { ...STANDALONE_ADMIN } : null;
    },
  };
}

/**
 * Reads the routing view the standalone host hands every snapshot: its stored providers, put in force in the models
 * area as they are read, no pools, and the servers each workspace's link last listed.
 *
 * @param models - The standalone models.
 * @param store - The stored providers.
 * @param links - The workspaces' MCP links.
 * @returns The view.
 *
 * @remarks
 * A server is known only by its name, so one name is one server router-wide, with one id: each workspace's calls to it
 * go to that workspace's own link.
 */
export async function readStandaloneHostView(
  models: StandaloneModels,
  store: ProviderStore,
  links: Pick<McpLinkStore, 'readAll'>,
): Promise<HostView> {
  models.load(await store.readAll());
  const linked = await links.readAll();
  const names = new Set(linked.flatMap((link) => link.servers));
  return {
    providers: models.providers(),
    pools: new Map(),
    servers: new Map([...names].map((name) => [name, { id: serverIdOf(name), name, enabled: true }] as const)),
    workspaceServers: new Map(linked.map((link) => [link.workspaceId, link.servers.map(serverIdOf)] as const)),
    settings: ROUTER_DEFAULTS,
  };
}

/** What the standalone host's ports are built over. */
export interface StandalonePortsDeps {
  models: StandaloneModels;
  /** The stored providers, read again on every snapshot rebuild. */
  providers: ProviderStore;
  /** The workspaces' MCP links, read again on every snapshot rebuild. */
  links: Pick<McpLinkStore, 'readAll' | 'copy'>;
  /** Lists and calls the links' tools. */
  mcp: Pick<McpTools, 'port' | 'forget'>;
  /** The admin token, or null. */
  adminToken: string | null;
  /** Where the lifecycle calls are noted. */
  log?: (message: string) => void;
}

/**
 * Builds every port the standalone host hands agent-router.
 *
 * @param deps - Its stores, its tools and the admin token.
 * @returns The ports.
 */
export function createStandalonePorts({
  models,
  providers,
  links,
  mcp,
  adminToken,
  log = console.log,
}: StandalonePortsDeps): AgentRouterPorts {
  return {
    models: models.port,
    tools: mcp.port,
    readHostView: () => readStandaloneHostView(models, providers, links),
    people: createStandalonePeople(adminToken),
    lifecycle: {
      // Its link went with it, by its foreign key; only the open connection is left.
      workspaceDeleted: async (id) => mcp.forget(id),
      agentDeleted: async (id) => log(`[host] agent ${id} deleted; nothing of the host's to clean up.`),
      workerDeleted: async (id) => log(`[host] worker ${id} deleted; nothing of the host's to clean up.`),
      workspaceCopied: (from, to) => links.copy(from, to),
    },
  };
}
