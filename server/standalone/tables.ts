import path from 'node:path';
import { id, timestamps } from '@cubicecho/server-kit/columns';
import { sql } from 'drizzle-orm';
import { boolean, pgTable, text, uniqueIndex } from 'drizzle-orm/pg-core';
import { ROOT } from '../core/config.ts';

// The standalone host's own tables: what a host keeps beside agent-router's, here only its providers. They are not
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
