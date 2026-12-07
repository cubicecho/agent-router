import { badInput } from '@cubicecho/server-kit/graphql';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { errorMessage } from '../core/error-message.ts';
import type { DB } from '../db/client.ts';
import { workspaces } from '../db/tables/workspaces.ts';
import type { SecretBox } from './secret-box.ts';
import { type StandaloneWorkspaceMcpRow, standaloneWorkspaceMcp } from './tables.ts';

// Each workspace's link to mcp-router: one endpoint and its key, kept in the standalone host's own table and set
// through /graphql. The key is sealed at rest; only the tools port sees it in the clear, when it calls the endpoint.

/** A workspace's link, as the tools port and the host view use it. */
export interface McpLink {
  workspaceId: string;
  /** The endpoint, such as `http://mcp-router.lan:3000/mcp/w/agents`. */
  url: string;
  /** Sent to it, and only it, as `Authorization: Bearer`. */
  key?: string;
  /** The server names its tools carried when it was last listed, sorted. */
  servers: readonly string[];
}

/** What `setWorkspaceMcp` takes. An absent `key` keeps the key it has; an empty one removes it. */
export const mcpLinkInput = z.object({
  workspaceId: z.uuid(),
  url: z.url('A workspace\'s MCP "url" must be an absolute URL, such as "http://mcp-router.lan:3000/mcp/w/agents".'),
  key: z.string().nullish(),
});
export type McpLinkInput = z.infer<typeof mcpLinkInput>;

/** The standalone host's workspace links, read and written. */
export interface McpLinkStore {
  /** A workspace's link, as the API serves it: no key. */
  row: (workspaceId: string) => Promise<StandaloneWorkspaceMcpRow | null>;
  /** A workspace's link with its key opened, or null for none. */
  read: (workspaceId: string) => Promise<McpLink | null>;
  /** Every link with its key opened, for the host view. */
  readAll: () => Promise<McpLink[]>;
  /**
   * Works out what a `setWorkspaceMcp` would store, without storing it: the key it would keep or set.
   *
   * @returns The link, with no servers yet.
   * @throws {GraphQLError} BAD_USER_INPUT for no such workspace, or a key with no `AGENT_ROUTER_SECRET_KEY` to seal it.
   */
  resolve: (input: McpLinkInput) => Promise<McpLink>;
  /** Stores a link and the servers it listed. */
  set: (input: McpLinkInput, servers: readonly string[]) => Promise<StandaloneWorkspaceMcpRow>;
  /** Stores the servers a link listed now. */
  listed: (workspaceId: string, servers: readonly string[]) => Promise<StandaloneWorkspaceMcpRow | null>;
  /** @returns Whether the workspace had a link. */
  delete: (workspaceId: string) => Promise<boolean>;
  /**
   * Copies one workspace's link to another: its URL and servers, never its key, as a host copies what it keeps for a
   * workspace. Nothing when the first has none.
   */
  copy: (fromWorkspaceId: string, toWorkspaceId: string) => Promise<void>;
}

/** Why a key can't be set. */
const NO_SECRET =
  'Set AGENT_ROUTER_SECRET_KEY on the host to store an MCP key. Keys are encrypted with it, and never stored in the clear.';

/**
 * Builds the store over the standalone host's table.
 *
 * @param db - The database, with the standalone migrations applied.
 * @param box - Seals and opens keys; null when `AGENT_ROUTER_SECRET_KEY` is unset, so no key can be stored or read.
 * @param [warn] - Where a key that can't be opened is reported.
 * @returns The store.
 */
export function createMcpLinkStore(
  db: DB,
  box: SecretBox | null,
  warn: (message: string) => void = console.warn,
): McpLinkStore {
  /**
   * Opens a row's key.
   *
   * @param row - The link.
   * @returns Its key, or undefined for none or one that can't be opened.
   */
  const keyOf = (row: StandaloneWorkspaceMcpRow): string | undefined => {
    if (row.keySealed === null) {
      return undefined;
    }
    if (box === null) {
      warn(
        `[tools] workspace ${row.workspaceId}'s MCP link has a key, but AGENT_ROUTER_SECRET_KEY is unset: it is called with none.`,
      );
      return undefined;
    }
    try {
      return box.open(row.keySealed);
    } catch (error) {
      warn(
        `[tools] workspace ${row.workspaceId}'s MCP key can't be read (${errorMessage(error)}): it is called with none.`,
      );
      return undefined;
    }
  };

  /**
   * Opens a row.
   *
   * @param row - The link as stored.
   * @returns The link as the tools port uses it.
   */
  const linkOf = (row: StandaloneWorkspaceMcpRow): McpLink => {
    const key = keyOf(row);
    return { workspaceId: row.workspaceId, url: row.url, servers: row.servers, ...(key === undefined ? {} : { key }) };
  };

  const row = async (workspaceId: string) => {
    const [found] = await db
      .select()
      .from(standaloneWorkspaceMcp)
      .where(eq(standaloneWorkspaceMcp.workspaceId, workspaceId));
    return found ?? null;
  };

  /**
   * Seals the key a write names.
   *
   * @param key - The key given: absent keeps it, empty removes it.
   * @returns The columns to write.
   */
  const sealed = (key: string | null | undefined): { keySealed: string | null } | Record<string, never> => {
    if (key === '') {
      return { keySealed: null };
    }
    if (key === undefined || key === null) {
      return {};
    }
    if (box === null) {
      throw badInput(NO_SECRET);
    }
    return { keySealed: box.seal(key) };
  };

  return {
    row,
    read: async (workspaceId) => {
      const found = await row(workspaceId);
      return found === null ? null : linkOf(found);
    },
    readAll: async () => (await db.select().from(standaloneWorkspaceMcp)).map(linkOf),
    resolve: async ({ workspaceId, url, key }) => {
      const [workspace] = await db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId));
      if (workspace === undefined) {
        throw badInput(`No workspace has the id ${workspaceId}.`);
      }
      // A key given is checked now, before the endpoint is listed with it.
      sealed(key);
      if (key === '') {
        return { workspaceId, url, servers: [] };
      }
      if (key !== undefined && key !== null) {
        return { workspaceId, url, key, servers: [] };
      }
      const kept = await row(workspaceId);
      const keptKey = kept === null ? undefined : keyOf(kept);
      return { workspaceId, url, servers: [], ...(keptKey === undefined ? {} : { key: keptKey }) };
    },
    set: async ({ workspaceId, url, key }, servers) => {
      const columns = { url, ...sealed(key), servers: [...servers], listedAt: sql`now()` };
      const [written] = await db
        .insert(standaloneWorkspaceMcp)
        .values({ workspaceId, ...columns })
        .onConflictDoUpdate({
          target: standaloneWorkspaceMcp.workspaceId,
          set: { ...columns, updatedAt: sql`now()` },
        })
        .returning();
      if (written === undefined) {
        throw new Error(`Setting workspace ${workspaceId}'s MCP link returned no row.`);
      }
      return written;
    },
    listed: async (workspaceId, servers) => {
      const [written] = await db
        .update(standaloneWorkspaceMcp)
        .set({ servers: [...servers], listedAt: sql`now()` })
        .where(eq(standaloneWorkspaceMcp.workspaceId, workspaceId))
        .returning();
      return written ?? null;
    },
    delete: async (workspaceId) => {
      const deleted = await db
        .delete(standaloneWorkspaceMcp)
        .where(eq(standaloneWorkspaceMcp.workspaceId, workspaceId))
        .returning({ workspaceId: standaloneWorkspaceMcp.workspaceId });
      return deleted.length > 0;
    },
    copy: async (fromWorkspaceId, toWorkspaceId) => {
      const from = await row(fromWorkspaceId);
      if (from === null) {
        return;
      }
      await db
        .insert(standaloneWorkspaceMcp)
        .values({ workspaceId: toWorkspaceId, url: from.url, servers: from.servers })
        .onConflictDoNothing();
    },
  };
}
