import { parseOrThrow } from '@cubicecho/server-kit/graphql';
import { extendSchema, type GraphQLSchema, parse } from 'graphql';
import { requireUser } from '../auth/caller.ts';
import type { AgentContext } from '../core/context.ts';
import { objectType } from '../graphql/object-type.ts';
import type { StandaloneModels } from './models.ts';
import { type ProviderStore, providerInput, providerPageInput } from './providers.ts';
import type { StandaloneProviderRow } from './tables.ts';

// The standalone host's own fields beside agent-router's: its providers and its public address, which only a person
// reads or sets. They are added after the package's permissions are applied, so each resolver checks its caller itself.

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
  }
`);

/**
 * Adds the standalone host's fields to agent-router's finished schema.
 *
 * @param schema - agent-router's schema, permissions applied.
 * @param store - The stored providers.
 * @param models - The models area, which lists each provider's models.
 * @param publicUrl - Where workers and apps reach the router, or null when the host wasn't told.
 * @returns The schema the standalone host serves.
 */
export function withHostFields(
  schema: GraphQLSchema,
  store: ProviderStore,
  models: Pick<StandaloneModels, 'modelsOf'>,
  publicUrl: string | null,
): GraphQLSchema {
  const extended = extendSchema(schema, HOST_SDL);
  const queries = objectType(extended, 'Query').getFields();
  const mutations = objectType(extended, 'Mutation').getFields();
  const providerFields = objectType(extended, 'Provider').getFields();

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

  return extended;
}
