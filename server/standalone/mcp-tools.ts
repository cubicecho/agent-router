import { createHash, randomUUID } from 'node:crypto';
import { SESSION_EXTENSION_ID } from '@cubicecho/mcp-host';
import { Client, StreamableHTTPClientTransport, type Tool } from '@modelcontextprotocol/client';
import { version } from '../core/config.ts';
import { isRecord } from '../core/is-record.ts';
import { nameSchema } from '../core/names.ts';
import { AGENT_DEPTH_META_KEY, CLIENT_CAPABILITIES_META_KEY } from '../core/wire.ts';
import type { RunToolCall, ServedTool, ToolServices } from '../tools/api.ts';
import type { McpLink, McpLinkStore } from './mcp-links.ts';

// The standalone host's tools: each workspace's one MCP endpoint, an mcp-router workspace, which merges its servers
// and names every tool `<server>__<tool>`. The router lists and calls them for its runs; a worker never sees the link.

/** What sits between a server's name and its tool's in a merged endpoint's listing, as mcp-router names them. */
export const SERVER_SEPARATOR = '__';

/** How long one listing of an endpoint's tools answers for, so a run's servers share one `tools/list`. */
const LISTING_TTL_MS = 5_000;

/** The namespace a server's id is made in from its name (UUIDv5), so the same name is the same id across restarts. */
const SERVER_ID_NAMESPACE = Buffer.from('3d4c1f0e8b2a4e579c615a7f2e9b8d10', 'hex');

/** A name a server may have here: agent-router's name rule, the same as mcp-router's. */
const SERVER_NAME = nameSchema("A server's name");

/** A UUID's bytes. */
const UUID_BYTES = 16;
/** The byte whose high nibble is a UUID's version, and that nibble for version 5 (a name, hashed with SHA-1). */
const VERSION_BYTE = 6;
const VERSION_5 = 0x50;
/** The byte whose high bits are a UUID's variant, and those bits for RFC 9562's. */
const VARIANT_BYTE = 8;
const VARIANT_RFC = 0x80;
/** What a byte keeps under its version nibble, and under its variant bits. */
const BELOW_VERSION = 0x0f;
const BELOW_VARIANT = 0x3f;
/** A UUID's hex digits, grouped as it is written. */
const UUID_GROUPS = /^(.{8})(.{4})(.{4})(.{4})(.{12})$/;

/**
 * Makes a server's id from its name. A server is known here only by the name its tools carry, so one name is one id in
 * every workspace, and the per-agent switches, keyed by id, follow the name.
 *
 * @param name - The server's name.
 * @returns A UUIDv5 of it.
 */
export function serverIdOf(name: string): string {
  const hash = createHash('sha1').update(SERVER_ID_NAMESPACE).update(name).digest().subarray(0, UUID_BYTES);
  hash.writeUInt8((hash.readUInt8(VERSION_BYTE) & BELOW_VERSION) | VERSION_5, VERSION_BYTE);
  hash.writeUInt8((hash.readUInt8(VARIANT_BYTE) & BELOW_VARIANT) | VARIANT_RFC, VARIANT_BYTE);
  return hash.toString('hex').replace(UUID_GROUPS, '$1-$2-$3-$4-$5');
}

/**
 * Splits a merged endpoint's tool name into its server and the tool's own name.
 *
 * @param name - As listed, such as `github__search`.
 * @returns Both, or null for a name with no server before it, or one agent-router can't name a server.
 */
export function splitToolName(name: string): { server: string; tool: string } | null {
  const at = name.indexOf(SERVER_SEPARATOR);
  if (at <= 0) {
    return null;
  }
  const server = name.slice(0, at);
  const tool = name.slice(at + SERVER_SEPARATOR.length);
  return tool === '' || SERVER_NAME.safeParse(server).success === false ? null : { server, tool };
}

/**
 * The servers a listing names.
 *
 * @param tools - The endpoint's tools.
 * @returns Their servers' names, once each, sorted.
 */
function serversIn(tools: readonly Tool[]): string[] {
  const names = new Set(tools.flatMap((tool) => splitToolName(tool.name)?.server ?? []));
  return [...names].sort();
}

/** One open connection to a workspace's endpoint. */
interface Connection {
  link: McpLink;
  client: Client;
  /** The run each call in flight is for, which a question during it is put to. */
  inFlight: Map<string, RunToolCall | undefined>;
  /** The last listing of its tools, and when it was asked for. */
  listing: { at: number; tools: Promise<Tool[]> } | null;
  /** Set once something failed on it: no new call uses it, and it is closed when its last call ends. */
  isRetired: boolean;
}

/** The standalone host's tools, and what its `/graphql` asks of an endpoint. */
export interface McpTools {
  /** The tools port agent-router calls. */
  port: ToolServices;
  /**
   * Lists an endpoint's servers, on a connection of its own.
   *
   * @param link - The endpoint and its key.
   * @returns The servers its tools name, sorted.
   * @throws {Error} When it can't be reached or listed.
   */
  serversOf(link: Pick<McpLink, 'url' | 'key'>): Promise<string[]>;
  /**
   * Drops a workspace's connection, after its link changed or went, so the next call opens one with what is stored.
   *
   * @param workspaceId - The workspace.
   */
  forget(workspaceId: string): void;
  /** Closes every connection. */
  close(): Promise<void>;
}

/**
 * Reads every page of an endpoint's tools.
 *
 * @param client - A connected client.
 * @returns Its tools.
 */
async function listAll(client: Client): Promise<Tool[]> {
  const tools: Tool[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor === undefined ? undefined : { cursor });
    tools.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return tools;
}

/**
 * Builds the tools over each workspace's stored link.
 *
 * @param links - The stored links, read when a workspace's connection opens.
 * @returns The tools.
 */
export function createMcpTools(links: Pick<McpLinkStore, 'read'>): McpTools {
  const connections = new Map<string, Promise<Connection>>();

  /**
   * Connects a client to an endpoint.
   *
   * @param link - The endpoint and its key.
   * @param inFlight - The calls a question during one is put to.
   * @returns The connected client.
   */
  const connect = async (
    link: Pick<McpLink, 'url' | 'key'>,
    inFlight: Map<string, RunToolCall | undefined>,
  ): Promise<Client> => {
    const client = new Client(
      { name: 'agent-router', version: version() },
      { capabilities: { elicitation: {} }, versionNegotiation: { mode: 'auto' } },
    );
    client.setRequestHandler('elicitation/create', async (question, ctx) => {
      // The only call in flight asks it, as a host's tools area matches it; with more than one, or none, it is declined.
      const [only, ...others] = [...inFlight.values()];
      const onElicit = others.length === 0 ? only?.onElicit : undefined;
      return onElicit === undefined ? { action: 'decline' } : onElicit(question.params, { signal: ctx.mcpReq.signal });
    });
    const headers: Record<string, string> = link.key === undefined ? {} : { authorization: `Bearer ${link.key}` };
    await client.connect(new StreamableHTTPClientTransport(new URL(link.url), { requestInit: { headers } }));
    return client;
  };

  /**
   * Closes a connection, ignoring a failure to: it is being let go of.
   *
   * @param connection - The connection.
   */
  const shut = (connection: Connection): void => {
    connection.client.close().catch(() => undefined);
  };

  /**
   * Stops a connection taking new calls, and closes it once none are in flight.
   *
   * @param workspaceId - Its workspace.
   * @param connection - The connection.
   */
  const retire = (workspaceId: string, connection: Connection): void => {
    connection.isRetired = true;
    void connections.get(workspaceId)?.then((current) => {
      if (current === connection) {
        connections.delete(workspaceId);
      }
    });
    if (connection.inFlight.size === 0) {
      shut(connection);
    }
  };

  /**
   * Finds or opens a workspace's connection.
   *
   * @param workspaceId - The workspace, or null, which has none.
   * @returns The connection.
   */
  const connectionOf = (workspaceId: string | null): Promise<Connection> => {
    if (workspaceId === null) {
      return Promise.reject(new Error('The standalone host has MCP servers only in a workspace.'));
    }
    const known = connections.get(workspaceId);
    if (known !== undefined) {
      return known;
    }
    const opened = (async (): Promise<Connection> => {
      const link = await links.read(workspaceId);
      if (link === null) {
        throw new Error(`Workspace ${workspaceId} has no MCP link.`);
      }
      const inFlight = new Map<string, RunToolCall | undefined>();
      const client = await connect(link, inFlight);
      return { link, client, inFlight, listing: null, isRetired: false };
    })();
    connections.set(workspaceId, opened);
    // A connection that couldn't open is tried again on the next call.
    opened.catch(() => {
      if (connections.get(workspaceId) === opened) {
        connections.delete(workspaceId);
      }
    });
    return opened;
  };

  /**
   * Runs one request on a workspace's connection, retiring the connection if the request fails other than by abort.
   *
   * @param workspaceId - The workspace.
   * @param request - The request.
   * @returns What it answered.
   */
  const using = async <T>(workspaceId: string | null, request: (connection: Connection) => Promise<T>): Promise<T> => {
    const connection = await connectionOf(workspaceId);
    try {
      return await request(connection);
    } catch (error) {
      if (workspaceId !== null && (error instanceof Error && error.name === 'AbortError') === false) {
        retire(workspaceId, connection);
      }
      throw error;
    }
  };

  /**
   * Names the server an id is, among a connection's.
   *
   * @param connection - The workspace's connection.
   * @param serverId - The server's id.
   * @returns Its name.
   */
  const nameOf = (connection: Connection, serverId: string): string => {
    const name = connection.link.servers.find((server) => serverIdOf(server) === serverId);
    if (name === undefined) {
      throw new Error(`Workspace ${connection.link.workspaceId}'s MCP link has no server ${serverId}.`);
    }
    return name;
  };

  /**
   * Lists a connection's tools, sharing a listing made in the last few seconds.
   *
   * @param connection - The connection.
   * @returns Its tools.
   */
  const toolsOf = (connection: Connection): Promise<Tool[]> => {
    const now = Date.now();
    if (connection.listing === null || now - connection.listing.at > LISTING_TTL_MS) {
      const tools = listAll(connection.client);
      connection.listing = { at: now, tools };
      tools.catch(() => {
        if (connection.listing?.tools === tools) {
          connection.listing = null;
        }
      });
    }
    return connection.listing.tools;
  };

  const port: ToolServices = {
    listTools: (serverId, workspaceId) =>
      using(workspaceId, async (connection) => {
        const name = nameOf(connection, serverId);
        return (await toolsOf(connection)).flatMap((tool): ServedTool[] => {
          const split = splitToolName(tool.name);
          return split?.server === name
            ? [
                {
                  name: split.tool,
                  title: tool.title ?? null,
                  description: tool.description ?? null,
                  inputSchema: tool.inputSchema,
                },
              ]
            : [];
        });
      }),
    callTool: (serverId, workspaceId, tool, args, run) =>
      using(workspaceId, async (connection) => {
        const name = `${nameOf(connection, serverId)}${SERVER_SEPARATOR}${tool}`;
        const extensions = connection.client.getServerCapabilities()?.extensions;
        const takesSession = isRecord(extensions) && SESSION_EXTENSION_ID in extensions;
        // The depth an agent the call starts would be, whether its questions can be answered, and the run's session
        // for a server that asks for it.
        const meta = {
          ...(run === undefined ? {} : { [AGENT_DEPTH_META_KEY]: run.depth }),
          ...(run?.onElicit === undefined ? {} : { [CLIENT_CAPABILITIES_META_KEY]: { elicitation: { form: {} } } }),
          ...(takesSession && run !== undefined && run.session !== null
            ? { [SESSION_EXTENSION_ID]: { id: run.session } }
            : {}),
        };
        const callKey = randomUUID();
        connection.inFlight.set(callKey, run);
        try {
          return await connection.client.callTool(
            { name, arguments: args, _meta: meta },
            {
              ...(run?.signal === undefined ? {} : { signal: run.signal }),
              ...(run?.onProgress === undefined
                ? {}
                : { onprogress: (progress) => run.onProgress?.({ message: progress.message ?? '' }) }),
            },
          );
        } finally {
          connection.inFlight.delete(callKey);
          if (connection.isRetired && connection.inFlight.size === 0) {
            shut(connection);
          }
        }
      }),
  };

  return {
    port,
    serversOf: async (link) => {
      const client = await connect(link, new Map());
      try {
        return serversIn(await listAll(client));
      } finally {
        await client.close().catch(() => undefined);
      }
    },
    forget: (workspaceId) => {
      void connections
        .get(workspaceId)
        ?.then((connection) => retire(workspaceId, connection))
        .catch(() => undefined);
    },
    close: async () => {
      const open = await Promise.allSettled(connections.values());
      connections.clear();
      await Promise.all(
        open.flatMap((each) => (each.status === 'fulfilled' ? [each.value.client.close().catch(() => undefined)] : [])),
      );
    },
  };
}
