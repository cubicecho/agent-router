import type { AgentLoopOptions, AppPart } from '@cubicecho/agent-core';
import { id, moment } from '@cubicecho/server-kit/columns';
import { sql } from 'drizzle-orm';
import { boolean, check, index, integer, jsonb, pgTable, text, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { agentRevisions } from './agent-revisions.ts';
import { agents } from './agents.ts';
import { conversations } from './conversations.ts';
import { workers } from './workers.ts';
import { workspaces } from './workspaces.ts';

/** Where a run is in its life. */
export const RunStatus = {
  Running: 'running',
  /** It handed app tool calls back, and waits for the app's answer. */
  Waiting: 'waiting',
  Completed: 'completed',
  Failed: 'failed',
  Cancelled: 'cancelled',
  /** It waited past `RUN_DEFAULTS.waitTimeoutHours` for the app's answer. */
  Expired: 'expired',
} as const;
export type RunStatus = (typeof RunStatus)[keyof typeof RunStatus];

/** One app tool call a run hands back, in OpenAI's shape, under the id the router minted for it. */
export interface HandedBackCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

/** What a run last answered, kept so a repeated `Idempotency-Key` gets the same answer. */
export interface RunAnswer {
  /** The text the agent wrote, every turn's joined by a blank line. */
  content: string;
  /** Why its last turn ended, in OpenAI's words: `stop`, `length`, or `tool_calls` for a run that waits. */
  finishReason: string;
  /** The app tool calls a waiting run handed back. */
  toolCalls?: HandedBackCall[];
}

/** The roles of the messages a request adds to a run. */
export type InputRole = 'system' | 'developer' | 'user' | 'tool';

/**
 * One message a request added to a run: a system, developer or user message of a new run, or the app's answer to a
 * call it was handed back, for a resume. Kept as text.
 */
export interface InputMessage {
  role: InputRole;
  /** Its text, the text parts joined. */
  content: string;
  /** The handed-back call a `tool` message answers. */
  toolCallId?: string;
  /** How many images a user message carried. Their data isn't kept. */
  images?: number;
}

/**
 * What a waiting run needs to carry on: its transcript and loaded tools, its layers, and the app's tools. Kept only
 * while it waits.
 */
export interface RunResume {
  /** The transcript, without the system prompt. Each handed-back call is answered by a stand-in the app's answer replaces. */
  messages: AgentLoopOptions['messages'];
  /** The calls handed back, by the ids the app answers. */
  handedBack: HandedBackCall[];
  /** The app's own tools, as the request that handed them back sent them. */
  appTools: Extract<NonNullable<AgentLoopOptions['hostTools']>[number], { type: 'function' }>[];
  /** The app tool the model records what it made with. Absent on a run that waited before it was kept. */
  artifactTool?: string | null;
  /** What on-demand discovery had loaded. */
  loaded: string[];
  /** The layers the run started with, which a resume keeps: the app's system messages and parts, as sent. */
  systemText: string | null;
  appParts: AppPart[] | null;
  servers: string[] | null;
  sampling: { temperature?: number; maxTokens?: number; reasoningEffort?: string; extraBody: Record<string, unknown> };
  /**
   * Set when the run waits on a server's question: its loop is held in this process with the tool call open, so
   * `messages` is empty, and a restart can't carry it on.
   */
  parked?: true;
}

/**
 * One agent answering one request on the agents endpoint. Keyed by names as well as ids, so a run outlives the
 * workspace and agent it names. Written by the router only, and unchanged once it ends but for retention.
 */
export const runs = pgTable(
  'runs',
  {
    id: id(),
    workspaceId: uuid('workspace_id').references(() => workspaces.id, { onDelete: 'set null' }),
    /** The workspace's slug when the run started, as usage and activity name it. */
    workspaceName: text('workspace_name').notNull(),
    agentId: uuid('agent_id').references(() => agents.id, { onDelete: 'set null' }),
    agentName: text('agent_name').notNull(),
    /** The revision it ran. A revision promoted mid-run applies to the next run. */
    revisionId: uuid('revision_id').references(() => agentRevisions.id, { onDelete: 'set null' }),
    /** The worker that ran it. Null when none was recorded, and once its worker is deleted. */
    workerId: uuid('worker_id').references(() => workers.id, { onDelete: 'set null' }),
    status: text('status', {
      enum: [
        RunStatus.Running,
        RunStatus.Waiting,
        RunStatus.Completed,
        RunStatus.Failed,
        RunStatus.Cancelled,
        RunStatus.Expired,
      ],
    })
      .notNull()
      .default(RunStatus.Running),
    /** The conversation it belongs to, from `X-Conversation-Id`. Set to null when the conversation is deleted. */
    conversationId: uuid('conversation_id').references(() => conversations.id, { onDelete: 'set null' }),
    /**
     * The session the app said it belongs to: the conversation's key, else `X-Session-Id`. Runs of one workspace with
     * the same key are one session, whichever agents ran them. A label only.
     */
    sessionKey: text('session_key'),
    /**
     * What its requests added, in the order they came: the messages of the request that started it (for a
     * conversation, only the new ones), then the tool answers of each request that resumed it.
     */
    input: jsonb('input').$type<InputMessage[]>().notNull().default(sql`'[]'::jsonb`),
    /** The request's `user`, for the app's own reference. */
    user: text('user'),
    /** Whether the request that started it asked for a stream. */
    stream: boolean('stream').notNull(),
    /** The request's `Idempotency-Key`. Cleared once the idempotency window has passed, so the key can start a run again. */
    idempotencyKey: text('idempotency_key'),
    /** The SHA-256 of the request body, less `stream` and `stream_options`, that the key was first sent with. */
    requestHash: text('request_hash'),
    startedAt: moment('started_at').notNull().defaultNow(),
    /** Null while it runs or waits. */
    finishedAt: moment('finished_at'),
    /** When it last began waiting for the app's answer. Null unless it waits. */
    waitingSince: moment('waiting_since'),
    /**
     * The ids of the calls it last handed back, which a resume is matched by. Kept once it expires, so a late answer
     * is told so.
     */
    pendingCallIds: text('pending_call_ids').array().notNull().default(sql`'{}'::text[]`),
    /** What it needs to carry on. Null unless it waits. */
    resume: jsonb('resume').$type<RunResume>(),
    /** Prompt tokens over every model call of the main loop, as the provider reported them, counted as it goes. */
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    /** Why it failed or was cancelled. */
    error: text('error'),
    /** What it answered. Null until it completes. */
    answer: jsonb('answer').$type<RunAnswer>(),
    /**
     * The model its loop called, as the loop named it: what its model calls through the router asked for, or what a
     * worker whose own loop calls its model reported. Its latest stretch's. Null when neither said.
     */
    model: text('model'),
  },
  (table) => [
    // Nulls are distinct, so runs sent without a key never clash.
    uniqueIndex('uq_runs_workspace_id_idempotency_key').on(table.workspaceId, table.idempotencyKey),
    index('idx_runs_started_at').on(table.startedAt),
    index('idx_runs_agent_id').on(table.agentId),
    index('idx_runs_revision_id').on(table.revisionId),
    index('idx_runs_status').on(table.status),
    index('idx_runs_worker_id').on(table.workerId),
    // Whole, beside the partial one below: deleting a conversation sets every one of its runs' to null.
    index('idx_runs_conversation_id').on(table.conversationId),
    index('idx_runs_workspace_id_session_key')
      .on(table.workspaceId, table.sessionKey, table.startedAt)
      .where(sql`${table.sessionKey} is not null`),
    index('idx_runs_pending_call_ids').using('gin', table.pendingCallIds),
    // One run at a time per conversation: a second that overlaps it can't be recorded.
    uniqueIndex('uq_runs_conversation_id_going')
      .on(table.conversationId)
      .where(sql`${table.status} in ('running', 'waiting')`),
    check(
      'ck_runs_status',
      sql`${table.status} in ('running', 'waiting', 'completed', 'failed', 'cancelled', 'expired')`,
    ),
  ],
);

/** A run row as read. */
export type RunRow = typeof runs.$inferSelect;
/** A run row as inserted. */
export type NewRunRow = typeof runs.$inferInsert;
