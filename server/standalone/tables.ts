import path from 'node:path';
import { id, timestamps } from '@cubicecho/server-kit/columns';
import { sql } from 'drizzle-orm';
import { boolean, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { ROOT } from '../core/config.ts';
import { workspaces } from '../db/tables/workspaces.ts';

// The standalone host's own tables: what a host keeps beside agent-router's, here its providers and each workspace's
// link to mcp-router. They are not
// the package's, so they have their own migrations, which only the standalone host applies.

/**
 * Where the standalone host's migrations are, and the table that records which ran: apart from the package's, so a host
 * that mounts agent-router never gets them.
 */
export const STANDALONE_MIGRATIONS = Object.freeze({
  migrationsFolder: path.join(ROOT, 'drizzle-standalone'),
  migrationsTable: '__agent_router_standalone_migrations',
});

/** An OpenAI-compatible model server the standalone host forwards a run's model calls to. */
export const standaloneProviders = pgTable(
  'standalone_providers',
  {
    id: id(),
    /** As an agent's document names its model: `<name>/<model>`. */
    name: text('name').notNull(),
    /** Its OpenAI-compatible base URL, such as `http://ollama.lan:11434/v1`. */
    baseUrl: text('base_url').notNull(),
    /**
     * Its key, sealed with `AGENT_ROUTER_SECRET_KEY` (`secret-box.ts`). Sent to it, and only it, as `Authorization:
     * Bearer`. Never served. Null for none.
     */
    apiKeySealed: text('api_key_sealed'),
    /** Whether a key is set: what the API serves in place of the key. Kept by Postgres. */
    apiKeySet: boolean('api_key_set').notNull().generatedAlwaysAs(sql`api_key_sealed is not null`),
    ...timestamps(),
  },
  (table) => [uniqueIndex('uq_standalone_providers_name').on(table.name)],
);

/** A provider row as read. */
export type StandaloneProviderRow = typeof standaloneProviders.$inferSelect;

/**
 * A workspace's link to an MCP endpoint that merges servers, as an mcp-router workspace's `/mcp/w/<slug>` does: every
 * tool it lists is named `<server>__<tool>`, and each `<server>` is one of the workspace's servers. At most one per
 * workspace; the servers themselves are mcp-router's, and only their names are kept here.
 */
export const standaloneWorkspaceMcp = pgTable('standalone_workspace_mcp', {
  /** Gone with its workspace. */
  workspaceId: uuid('workspace_id')
    .primaryKey()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  /** The endpoint, such as `http://mcp-router.lan:3000/mcp/w/agents`. */
  url: text('url').notNull(),
  /**
   * Its key, sealed with `AGENT_ROUTER_SECRET_KEY` (`secret-box.ts`). Sent to it, and only it, as `Authorization:
   * Bearer`. Never served. Null for none.
   */
  keySealed: text('key_sealed'),
  /** Whether a key is set: what the API serves in place of the key. Kept by Postgres. */
  keySet: boolean('key_set').notNull().generatedAlwaysAs(sql`key_sealed is not null`),
  /** The server names its tools carried when it was last listed, sorted. What the workspace's agents reach. */
  servers: text('servers').array().notNull().default(sql`'{}'::text[]`),
  /** When it was last listed. */
  listedAt: timestamp('listed_at', { withTimezone: true }).notNull().defaultNow(),
  ...timestamps(),
});

/** A workspace's link as read. */
export type StandaloneWorkspaceMcpRow = typeof standaloneWorkspaceMcp.$inferSelect;
