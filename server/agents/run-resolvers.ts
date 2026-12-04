import { fold, type RunEvent } from '@cubicecho/agent-core';
import { badInput, notFound, parseOrThrow } from '@cubicecho/server-kit/graphql';
import { eq } from 'drizzle-orm';
import { extendSchema, type GraphQLSchema, parse } from 'graphql';
import { z } from 'zod';
import type { AgentContext } from '../core/context.ts';
import { RUN_DEFAULTS } from '../core/defaults.ts';
import { runs } from '../db/tables/runs.ts';
import { objectType } from '../graphql/object-type.ts';
import { selectedId } from '../graphql/selected-id.ts';
import { listRunSessions, type RunSessionFilters } from './run-sessions.ts';

const { eventPageSize, maxEventPageSize, maxErrorLength, runPageSize, maxRunPageSize } = RUN_DEFAULTS;

/** Why a person cancels a run, which the run's error says. */
const reasonInput = z
  .string()
  .trim()
  .min(1, 'Say why, or leave the reason out.')
  .max(maxErrorLength, 'That reason is too long.')
  .nullish();

/**
 * The event type, live or stored. Its name is the subscription's from before events were stored, kept so clients
 * keep working.
 */
const EVENT_TYPE_SDL = `
  "One thing a run did: agent-core's RunEvent, unchanged, from the subscription or from the run's stored events."
  type LiveRunEvent {
    "The run it belongs to."
    runId: UUID!
    "Its place in the run, from 1, for ordering and dropping repeats. A stored stretch of thinking or output carries its last event's."
    seq: Int!
    "When it happened, in milliseconds since the epoch."
    at: Float!
    "What happened: turn, thinking, output, tool-call, tool-result, notice, usage, done and the rest of agent-core's kinds."
    kind: String!
    "The delta, the arguments, the result or the reason, whatever the kind carries."
    text: String!
    "The tool's name on the tool kinds; otherwise empty."
    name: String!
    "The call's id on the tool kinds."
    id: String
    "The caller's exchange it happened in: the name runAgentLoop's exchange option gives it. Empty for a run with none."
    exchange: String!
    "The outcome on tool-result and done."
    ok: Boolean
    "The running totals on usage."
    usage: JSON
    "What a call produced, on artifact."
    link: JSON
    "How the artifact came to be known, on artifact: detected or declared. Absent for a link, which the tool gave."
    source: String
    "What the last write did to the artifact's location, on a detected artifact: created, updated, moved or deleted."
    action: String
    "The server's level, on server-log."
    level: String
    "What load_tools loaded, on its tool-result."
    loads: JSON
    "Where it came from when a run this one called said it: each run and call, outermost first. Absent on the run's own."
    via: JSON
    "The names of the form fields an answer filled in, on elicit-answer. Never what was typed."
    fields: [String!]
  }
`;

/** The subscription field. */
const RUN_EVENTS_FIELD = `
    "Follows a run: every event it has stored, then each one as it happens, ending with its done, with no gap and no repeat. afterSeq starts after an event the client already has."
    runEvents(runId: UUID!, afterSeq: Int): LiveRunEvent!
`;

/** A run's stored events, on the generated type. */
const RUN_FIELD_SDL = `
  extend type Run {
    "Its events, oldest first, from after afterSeq: stored ones with each stretch of thinking or output already joined, then any not stored yet. folded joins the rest too. Select id with it."
    events(afterSeq: Int, limit: Int, folded: Boolean): [LiveRunEvent!]!
  }
`;

/** Runs grouped by the session the app sent them under. */
const SESSIONS_SDL = `
  "Runs one workspace's app sent under one session key: the conversation's, else X-Session-Id. One chat or one task, whichever agents ran in it."
  type RunSession {
    "The key the app sent."
    key: String!
    "Its first user message, on one line and cut short: what it was about. Null when no run had one."
    title: String
    "Null once the workspace is deleted."
    workspaceId: UUID
    "The workspace's slug when the session's latest run started."
    workspaceName: String!
    "The agents that ran in it, by name, A to Z."
    agentNames: [String!]!
    runCount: Int!
    "Its runs that are running or waiting."
    openRunCount: Int!
    "Its runs that failed or expired."
    failedRunCount: Int!
    cancelledRunCount: Int!
    "How its latest run is, or ended: a run status."
    lastStatus: String!
    "The error of its latest run that failed or expired. Null when none did."
    lastError: String
    "When its first run started."
    startedAt: DateTime!
    "When its latest run started."
    lastStartedAt: DateTime!
    "When its last run to end ended. Null while one is still going, or when none has ended."
    lastFinishedAt: DateTime
    "The milliseconds its runs took, added up, a run still going counted to now. Waits for the app count."
    runMs: Float!
    inputTokens: Int!
    outputTokens: Int!
  }

  "A page of sessions, the latest first, and how many match."
  type RunSessionPage {
    sessions: [RunSession!]!
    count: Int!
  }

  extend type Query {
    "Sessions, the latest first: of one workspace, or ones an agent ran in. Runs sent without a session key are in none. limit is 1 to 100."
    runSessions(workspaceId: UUID, agentName: String, limit: Int, offset: Int): RunSessionPage!
  }
`;

/** The mutation people cancel a run with. */
const CANCEL_SDL = `
  extend type Mutation {
    "Cancels a run that is running or waiting: it stops, and ends cancelled with the reason as its error. A run that has ended is answered unchanged. Left out, the reason says a person cancelled it."
    cancelRun(id: UUID!, reason: String): Run!
  }
`;

/** What `Run.events` takes. */
interface EventsArgs {
  afterSeq?: number | null;
  limit?: number | null;
  folded?: boolean | null;
}

/** What the subscription yields: the field's value under its name, so the default resolver reads it. */
interface RunEventPayload {
  runEvents: RunEvent;
}

/**
 * Wraps a run's events as the subscription's payloads.
 *
 * @param events - The events.
 * @returns One payload per event.
 */
async function* payloads(events: AsyncIterable<RunEvent>): AsyncGenerator<RunEventPayload> {
  for await (const event of events) {
    yield { runEvents: event };
  }
}

/**
 * What a run cancelled without a reason says. People are the host's, so this package names no one: the reason a
 * person gives, or this.
 */
const CANCELLED_BY_A_PERSON = 'Cancelled by a person.';

/**
 * Adds the `runEvents` subscription, which people follow a run with, `Run.events`, which reads its stored events,
 * `runSessions`, and `cancelRun`.
 *
 * @param schema - Schema to extend.
 * @returns The extended schema.
 *
 * @remarks
 * The field keeps the default resolver and does its work in `subscribe`, which is what graphql-casl guards on a
 * subscription field with no resolver of its own. Only people reach it: the permission map refuses a key.
 */
export function applyRunsExtension(schema: GraphQLSchema): GraphQLSchema {
  const root =
    schema.getSubscriptionType() === null || schema.getSubscriptionType() === undefined
      ? `type Subscription {${RUN_EVENTS_FIELD}}\nextend schema { subscription: Subscription }`
      : `extend type Subscription {${RUN_EVENTS_FIELD}}`;
  const extended = extendSchema(
    schema,
    parse(`${EVENT_TYPE_SDL}\n${RUN_FIELD_SDL}\n${SESSIONS_SDL}\n${CANCEL_SDL}\n${root}`),
  );
  const fields = objectType(extended, 'Subscription').getFields();

  fields.runEvents.subscribe = async (
    _parent: unknown,
    args: { runId: string; afterSeq?: number | null },
    ctx: AgentContext,
  ) => {
    const [row] = await ctx.db.select({ id: runs.id }).from(runs).where(eq(runs.id, args.runId));
    if (row === undefined) {
      throw notFound('Run not found.');
    }
    const afterSeq = args.afterSeq ?? 0;
    return payloads(ctx.runs.bus.watch(args.runId, { afterSeq, signal: ctx.request?.signal }));
  };

  const runFields = objectType(extended, 'Run').getFields();
  runFields.events.resolve = async (parent: { id?: string }, args: EventsArgs, ctx: AgentContext) => {
    const runId = selectedId(parent, 'run', 'events');
    const limit = args.limit ?? eventPageSize;
    const isInRange = limit >= 1 && limit <= maxEventPageSize;
    if (isInRange === false) {
      throw badInput(`events: limit is 1 to ${maxEventPageSize}.`);
    }
    const events = await ctx.runs.bus.events(runId, args.afterSeq ?? 0, limit);
    return args.folded === true ? fold(events) : events;
  };

  const queries = objectType(extended, 'Query').getFields();
  queries.runSessions.resolve = (
    _parent: unknown,
    args: Partial<Omit<RunSessionFilters, 'limit' | 'offset'>> & { limit?: number | null; offset?: number | null },
    ctx: AgentContext,
  ) => {
    const limit = args.limit ?? runPageSize;
    const offset = args.offset ?? 0;
    const isInRange = limit >= 1 && limit <= maxRunPageSize && offset >= 0;
    if (isInRange === false) {
      throw badInput(`runSessions: limit is 1 to ${maxRunPageSize}, and offset 0 or more.`);
    }
    return listRunSessions(ctx.db, { workspaceId: args.workspaceId, agentName: args.agentName, limit, offset });
  };

  const mutations = objectType(extended, 'Mutation').getFields();
  mutations.cancelRun.resolve = async (
    _parent: unknown,
    args: { id: string; reason?: string | null },
    ctx: AgentContext,
  ) => {
    const reason = parseOrThrow(reasonInput, args.reason) ?? CANCELLED_BY_A_PERSON;
    const cancelled = await ctx.runs.cancel(args.id, reason);
    if (cancelled === undefined) {
      throw notFound('Run not found.');
    }
    return cancelled;
  };

  return extended;
}
