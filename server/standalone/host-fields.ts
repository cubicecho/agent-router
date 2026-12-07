import { badInput, parseOrThrow } from '@cubicecho/server-kit/graphql';
import { extendSchema, type GraphQLSchema, parse } from 'graphql';
import { requireUser } from '../auth/caller.ts';
import type { AgentContext } from '../core/context.ts';
import { errorMessage } from '../core/error-message.ts';
import type { Workspace } from '../db/tables/workspaces.ts';
import { objectType } from '../graphql/object-type.ts';
import { type McpLink, type McpLinkStore, mcpLinkInput } from './mcp-links.ts';
import { type McpTools, serverIdOf } from './mcp-tools.ts';
import type { StandaloneModels } from './models.ts';
import { type ProviderStore, providerInput, providerPageInput } from './providers.ts';
import type { StandaloneProviderRow, StandaloneWorkspaceMcpRow } from './tables.ts';

// The standalone host's own fields beside agent-router's: its providers, its public address and each workspace's MCP
// link, which only a person reads or sets. They are added after the package's permissions are applied, so each
// resolver checks its caller itself.

const HOST_SDL = parse(`
  "An OpenAI-compatible model server agents call, as their model names it: <name>/<model>."
  type Provider {
    id: UUID!
    name: String!
    "Its OpenAI-compatible base URL, such as http://ollama.lan:11434/v1."
    baseUrl: String!
    "Whether a key is set. The key itself is never served."
    apiKeySet: Boolean!
    createdAt: DateTime!
    updatedAt: DateTime!
    "The models it lists at its /models, read at most once a minute. None when it can't be reached."
    models: [ProviderModel!]!
  }

  "One model a provider lists."
  type ProviderModel {
    "Its id at the provider."
    id: String!
    "As an agent's document names it: <provider>/<id>."
    ref: String!
    "Its context window, when the provider states one."
    contextLength: Int
  }

  "How \`providers\` sorts: by each column named, highest priority first, then by name."
  input ProviderOrderBy {
    name: InnerOrder
    createdAt: InnerOrder
    updatedAt: InnerOrder
  }

  "A workspace's link to an MCP endpoint that merges servers, such as an mcp-router workspace's /mcp/w/<slug>."
  type WorkspaceMcp {
    "The endpoint, such as http://mcp-router.lan:3000/mcp/w/agents."
    url: String!
    "Whether a key is set. The key itself is never served."
    keySet: Boolean!
    """
    The servers its tools named when it was last listed: each tool <server>__<tool>. Every agent in the workspace
    reaches each, unless setWorkspaceAgentServerEnabled turns it off, by this id.
    """
    servers: [WorkspaceMcpServer!]!
    "When its servers were last listed: by setWorkspaceMcp or refreshWorkspaceMcp."
    listedAt: DateTime!
    createdAt: DateTime!
    updatedAt: DateTime!
  }

  "One server a workspace's MCP link names."
  type WorkspaceMcpServer {
    "The same for one name in every workspace."
    id: UUID!
    name: String!
  }

  extend type Workspace {
    "Its MCP link, whose servers its agents reach. Null for none: its runs reach only their worker's own servers."
    mcp: WorkspaceMcp
  }

  extend type Query {
    "The providers, by name unless orderBy says otherwise. 50 unless limit asks for more, up to 500."
    providers(offset: Int, limit: Int, orderBy: ProviderOrderBy): [Provider!]!
    "Where workers and apps reach this router, from AGENT_ROUTER_PUBLIC_URL. Null when it is unset."
    publicUrl: String
  }

  extend type Mutation {
    """
    Adds the provider with that name, or changes it. Agents can call it at once.
    apiKey: left out keeps the key it has; an empty string removes it. Storing one needs AGENT_ROUTER_SECRET_KEY.
    """
    setProvider(name: String!, baseUrl: String!, apiKey: String): Provider!
    "Removes a provider. Agents naming it stop running. True when there was one by that name."
    deleteProvider(name: String!): Boolean!
    """
    Links a workspace to an MCP endpoint, or changes its link, and lists the servers its tools name. Refused when the
    endpoint can't be listed. key: left out keeps the key it has; an empty string removes it. Storing one needs
    AGENT_ROUTER_SECRET_KEY. Sent as Authorization: Bearer.
    """
    setWorkspaceMcp(workspaceId: UUID!, url: String!, key: String): WorkspaceMcp!
    "Lists a workspace's MCP servers again, after one was added to or removed from the endpoint."
    refreshWorkspaceMcp(workspaceId: UUID!): WorkspaceMcp!
    "Removes a workspace's MCP link. Its agents stop reaching its servers. True when it had one."
    removeWorkspaceMcp(workspaceId: UUID!): Boolean!
  }
`);

/** What the host's fields read and write. */
export interface HostFieldsDeps {
  /** The stored providers. */
  providers: ProviderStore;
  /** The models area, which lists each provider's models. */
  models: Pick<StandaloneModels, 'modelsOf'>;
  /** The workspaces' MCP links. */
  links: McpLinkStore;
  /** Lists a link's servers, and drops a workspace's connection when its link changes. */
  mcp: Pick<McpTools, 'serversOf' | 'forget'>;
  /** Where workers and apps reach the router, or null when the host wasn't told. */
  publicUrl: string | null;
}

/**
 * Serves a stored link.
 *
 * @param row - The link.
 * @returns It as `WorkspaceMcp` serves it: no key, and each server with its id.
 */
const servedLink = (row: StandaloneWorkspaceMcpRow) => ({
  ...row,
  servers: row.servers.map((name) => ({ id: serverIdOf(name), name })),
});

/**
 * Lists a link's servers, refusing one that can't be listed.
 *
 * @param mcp - Lists the endpoint.
 * @param link - The endpoint and its key.
 * @returns The servers its tools name.
 */
async function listServers(mcp: Pick<McpTools, 'serversOf'>, link: McpLink): Promise<string[]> {
  try {
    return await mcp.serversOf(link);
  } catch (error) {
    throw badInput(`Couldn't list the tools at ${link.url}: ${errorMessage(error)}`);
  }
}

/**
 * Adds the standalone host's fields to agent-router's finished schema.
 *
 * @param schema - agent-router's schema, permissions applied.
 * @param deps - The providers, models, MCP links and public address.
 * @returns The schema the standalone host serves.
 */
export function withHostFields(
  schema: GraphQLSchema,
  { providers: store, models, links, mcp, publicUrl }: HostFieldsDeps,
): GraphQLSchema {
  const extended = extendSchema(schema, HOST_SDL);
  const queries = objectType(extended, 'Query').getFields();
  const mutations = objectType(extended, 'Mutation').getFields();
  const providerFields = objectType(extended, 'Provider').getFields();
  const workspaceFields = objectType(extended, 'Workspace').getFields();

  // A key's caller may read its workspace, but only a person reads its link.
  workspaceFields.mcp.resolve = async (parent: Pick<Workspace, 'id'>, _args: unknown, ctx: AgentContext) => {
    requireUser(ctx.caller);
    const row = await links.row(parent.id);
    return row === null ? null : servedLink(row);
  };

  // Reached only through `providers`, which checks the caller.
  providerFields.models.resolve = async (parent: StandaloneProviderRow) =>
    (await models.modelsOf(parent.name)).map(({ id, contextLength }) => ({
      id,
      ref: `${parent.name}/${id}`,
      contextLength,
    }));

  queries.providers.resolve = (
    _parent: unknown,
    args: unknown,
    ctx: AgentContext,
  ): Promise<StandaloneProviderRow[]> => {
    requireUser(ctx.caller);
    return store.page(parseOrThrow(providerPageInput, args));
  };

  queries.publicUrl.resolve = (_parent: unknown, _args: unknown, ctx: AgentContext): string | null => {
    requireUser(ctx.caller);
    return publicUrl;
  };

  mutations.setProvider.resolve = async (_parent: unknown, args: unknown, ctx: AgentContext) => {
    requireUser(ctx.caller);
    const provider = await store.set(parseOrThrow(providerInput, args));
    // Before answering, so the next run already calls it.
    await ctx.snapshot.rebuild();
    return provider;
  };

  mutations.deleteProvider.resolve = async (_parent: unknown, args: { name: string }, ctx: AgentContext) => {
    requireUser(ctx.caller);
    const deleted = await store.delete(args.name);
    if (deleted) {
      await ctx.snapshot.rebuild();
    }
    return deleted;
  };

  mutations.setWorkspaceMcp.resolve = async (_parent: unknown, args: unknown, ctx: AgentContext) => {
    requireUser(ctx.caller);
    const input = parseOrThrow(mcpLinkInput, args);
    const link = await links.resolve(input);
    const row = await links.set(input, await listServers(mcp, link));
    mcp.forget(input.workspaceId);
    // Before answering, so the next run already reaches its servers.
    await ctx.snapshot.rebuild();
    return servedLink(row);
  };

  mutations.refreshWorkspaceMcp.resolve = async (
    _parent: unknown,
    args: { workspaceId: string },
    ctx: AgentContext,
  ) => {
    requireUser(ctx.caller);
    const link = await links.read(args.workspaceId);
    if (link === null) {
      throw badInput(`Workspace ${args.workspaceId} has no MCP link. Set one with setWorkspaceMcp.`);
    }
    const row = await links.listed(args.workspaceId, await listServers(mcp, link));
    if (row === null) {
      throw badInput(`Workspace ${args.workspaceId}'s MCP link was removed while it was listed.`);
    }
    mcp.forget(args.workspaceId);
    await ctx.snapshot.rebuild();
    return servedLink(row);
  };

  mutations.removeWorkspaceMcp.resolve = async (_parent: unknown, args: { workspaceId: string }, ctx: AgentContext) => {
    requireUser(ctx.caller);
    const removed = await links.delete(args.workspaceId);
    if (removed) {
      mcp.forget(args.workspaceId);
      await ctx.snapshot.rebuild();
    }
    return removed;
  };

  return extended;
}
