import { badInput, OPERATION_LIMIT_DEFAULTS } from '@cubicecho/server-kit/graphql';
import { asc, desc, eq, sql } from 'drizzle-orm';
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

const { defaultPageSize, maxPageSize } = OPERATION_LIMIT_DEFAULTS;

/** The columns `providers` sorts by. None can be null, so an order's `nulls` changes nothing. */
const PROVIDER_ORDER_COLUMNS = ['name', 'createdAt', 'updatedAt'] as const;

/** One column's order, as the generated lists' `InnerOrder` gives it. */
const columnOrder = z
  .object({
    direction: z.enum(['asc', 'desc']),
    priority: z.number().int(),
    nulls: z.string().nullish(),
    matchFilterOrder: z.boolean().nullish(),
  })
  .refine((order) => order.matchFilterOrder !== true, {
    message: '`providers` takes no `where`, so it has no filter order to sort by.',
  });

/** What `providers` takes: a page, as the generated lists take one. */
export const providerPageInput = z.object({
  offset: z.number().int().min(0, "'offset' must not be negative.").nullish(),
  limit: z
    .number()
    .int()
    .min(0, "'limit' must not be negative.")
    .max(maxPageSize, { error: (issue) => `'limit' of ${issue.input} exceeds the maximum of ${maxPageSize}.` })
    .nullish(),
  orderBy: z.partialRecord(z.enum(PROVIDER_ORDER_COLUMNS), columnOrder.nullish()).nullish(),
});
export type ProviderPageInput = z.infer<typeof providerPageInput>;

/** The standalone host's providers, read and written. */
export interface ProviderStore {
  /**
   * One page of providers, as the API serves them: no key. Sorted by name unless `orderBy` names columns, highest
   * priority first, then by name; `defaultPageSize` rows unless `limit` asks for another number.
   */
  page: (input: ProviderPageInput) => Promise<StandaloneProviderRow[]>;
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
    page: ({ offset, limit, orderBy }) => {
      const named = PROVIDER_ORDER_COLUMNS.flatMap((column) => {
        const order = orderBy?.[column];
        return order === undefined || order === null ? [] : [{ column, ...order }];
      })
        .sort((a, b) => b.priority - a.priority)
        .map(({ column, direction }) => (direction === 'desc' ? desc : asc)(standaloneProviders[column]));
      // A name is unique, so it settles every tie and a page always holds the same rows.
      return db
        .select()
        .from(standaloneProviders)
        .orderBy(...named, asc(standaloneProviders.name))
        .limit(limit ?? defaultPageSize)
        .offset(offset ?? 0);
    },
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
