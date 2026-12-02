import { parseOrThrow } from '@cubicecho/server-kit/graphql';
import { extendSchema, type GraphQLSchema, parse } from 'graphql';
import { requireUser } from '../auth/caller.ts';
import type { AgentContext } from '../core/context.ts';
import { objectType } from '../graphql/object-type.ts';
import { type ProviderStore, providerInput } from './providers.ts';
import type { StandaloneProviderRow } from './tables.ts';

// The standalone host's own fields beside agent-router's: its providers, which only a person reads or sets. They are
// added after the package's permissions are applied, so each resolver checks its caller itself.

const PROVIDERS_SDL = parse(`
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
  }

  extend type Query {
    "Every provider, by name."
    providers: [Provider!]!
  }

  extend type Mutation {
    """
    Adds the provider with that name, or changes it. Agents can call it at once.
    apiKey: left out keeps the key it has; an empty string removes it. Storing one needs AGENT_ROUTER_SECRET_KEY.
    """
    setProvider(name: String!, baseUrl: String!, apiKey: String): Provider!
    "Removes a provider. Agents naming it stop running. True when there was one by that name."
    deleteProvider(name: String!): Boolean!
  }
`);

/**
 * Adds the providers' fields to agent-router's finished schema.
 *
 * @param schema - agent-router's schema, permissions applied.
 * @param store - The stored providers.
 * @returns The schema the standalone host serves.
 */
export function withProviderFields(schema: GraphQLSchema, store: ProviderStore): GraphQLSchema {
  const extended = extendSchema(schema, PROVIDERS_SDL);
  const queries = objectType(extended, 'Query').getFields();
  const mutations = objectType(extended, 'Mutation').getFields();

  queries.providers.resolve = (
    _parent: unknown,
    _args: unknown,
    ctx: AgentContext,
  ): Promise<StandaloneProviderRow[]> => {
    requireUser(ctx.caller);
    return store.list();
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

  return extended;
}
