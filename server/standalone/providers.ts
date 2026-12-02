import { badInput } from '@cubicecho/server-kit/graphql';
import { asc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { errorMessage } from '../core/error-message.ts';
import { nameSchema } from '../core/names.ts';
import type { DB } from '../db/client.ts';
import type { SecretBox } from './secret-box.ts';
import { type StandaloneProviderRow, standaloneProviders } from './tables.ts';

// The standalone host's providers, kept in its own table and set through /graphql. Their keys are sealed at rest; only
// the models area sees one in the clear, when it calls that provider.

/** One OpenAI-compatible provider, as the models area calls it. */
export interface ProviderConfig {
  /** As an agent's document names its model: `<name>/<model>`. */
  name: string;
  /** Its OpenAI-compatible base URL, such as `http://ollama.lan:11434/v1`. */
  baseUrl: string;
  /** Sent to it, and only it, as `Authorization: Bearer`. */
  apiKey?: string;
}

/** What `setProvider` takes. An absent `apiKey` keeps the key it has; an empty one removes it. */
export const providerInput = z.object({
  name: nameSchema("A provider's name"),
  baseUrl: z.url('A provider\'s "baseUrl" must be an absolute URL, such as "http://ollama.lan:11434/v1".'),
  apiKey: z.string().nullish(),
});
export type ProviderInput = z.infer<typeof providerInput>;

/** The standalone host's providers, read and written. */
export interface ProviderStore {
  /** Every provider, by name, as the API serves them: no key. */
  list: () => Promise<StandaloneProviderRow[]>;
  /** Every provider with its key opened, for the models area. A key that can't be opened is left off, with a warning. */
  readAll: () => Promise<ProviderConfig[]>;
  /** Creates the provider with that name, or changes it. */
  set: (input: ProviderInput) => Promise<StandaloneProviderRow>;
  /** @returns Whether there was one by that name. */
  delete: (name: string) => Promise<boolean>;
}

/** Why a key can't be set. */
const NO_SECRET =
  'Set AGENT_ROUTER_SECRET_KEY on the host to store a provider key. Keys are encrypted with it, and never stored in the clear.';

/**
 * Builds the store over the standalone host's table.
 *
 * @param db - The database, with the standalone migrations applied.
 * @param box - Seals and opens keys; null when `AGENT_ROUTER_SECRET_KEY` is unset, so no key can be stored or read.
 * @param [warn] - Where a key that can't be opened is reported.
 * @returns The store.
 */
export function createProviderStore(
  db: DB,
  box: SecretBox | null,
  warn: (message: string) => void = console.warn,
): ProviderStore {
  /**
   * Opens a row's key.
   *
   * @param row - The provider.
   * @returns Its key, or undefined for none or one that can't be opened.
   */
  const keyOf = (row: StandaloneProviderRow): string | undefined => {
    if (row.apiKeySealed === null) {
      return undefined;
    }
    if (box === null) {
      warn(`[models] ${row.name} has a key, but AGENT_ROUTER_SECRET_KEY is unset: it is called with none.`);
      return undefined;
    }
    try {
      return box.open(row.apiKeySealed);
    } catch (error) {
      warn(`[models] ${row.name}'s key can't be read (${errorMessage(error)}): it is called with none.`);
      return undefined;
    }
  };

  const list = () => db.select().from(standaloneProviders).orderBy(asc(standaloneProviders.name));

  return {
    list,
    readAll: async () =>
      (await list()).map((row) => {
        const apiKey = keyOf(row);
        return { name: row.name, baseUrl: row.baseUrl, ...(apiKey === undefined ? {} : { apiKey }) };
      }),
    set: async ({ name, baseUrl, apiKey }) => {
      let sealed: { apiKeySealed: string | null } | Record<string, never> = {};
      if (apiKey === '') {
        sealed = { apiKeySealed: null };
      } else if (apiKey !== undefined && apiKey !== null) {
        if (box === null) {
          throw badInput(NO_SECRET);
        }
        sealed = { apiKeySealed: box.seal(apiKey) };
      }
      const [row] = await db
        .insert(standaloneProviders)
        .values({ name, baseUrl, ...sealed })
        .onConflictDoUpdate({
          target: standaloneProviders.name,
          set: { baseUrl, ...sealed, updatedAt: sql`now()` },
        })
        .returning();
      if (row === undefined) {
        throw new Error(`Setting provider ${name} returned no row.`);
      }
      return row;
    },
    delete: async (name) => {
      const deleted = await db
        .delete(standaloneProviders)
        .where(eq(standaloneProviders.name, name))
        .returning({ id: standaloneProviders.id });
      return deleted.length > 0;
    },
  };
}
