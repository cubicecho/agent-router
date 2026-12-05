import type { RunEvent } from '@cubicecho/agent-core';
import { type CallToolResult, type McpServer, ProtocolError, ProtocolErrorCode } from '@cubicecho/mcp-host';
import type { McpQuestions } from '@cubicecho/server-kit/mcp';
import type { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { WorkspaceCaller } from '../core/context.ts';
import { RUN_DEFAULTS } from '../core/defaults.ts';
import { errorMessage } from '../core/error-message.ts';
import { MS_PER_DAY, RELATED_TASK_META_KEY, RUN_EVENT_META_KEY } from '../core/wire.ts';
import type { DB } from '../db/client.ts';
import { type RunRow, RunStatus, runs } from '../db/tables/runs.ts';
import type { RunService } from './run.ts';
import { APP_CANCELLED } from './run-records.ts';

/**
 * What `/mcp` says it can do with tasks: list and cancel them, and run a tool call as one. Tasks are MCP 2025-11-25's,
 * so only a 2025-era client is offered them: the 2026-07-28 revision moved them out of the core spec.
 */
export const TASKS_CAPABILITY = { list: {}, cancel: {}, requests: { tools: { call: {} } } };

/** What a progress notification is tied to its request by. */
export type ProgressToken = string | number;

/** Where a task is, in MCP 2025-11-25's words. */
type TaskStatus = 'working' | 'input_required' | 'completed' | 'failed' | 'cancelled';

/**
 * A task, as MCP 2025-11-25 writes one. SDK 2 keeps the wire schema but exports no type for it. A type, not an
 * interface, so it is a JSON-RPC result as it is.
 */
export type Task = {
  taskId: string;
  status: TaskStatus;
  /** How long the task is kept, in ms. */
  ttl: number;
  createdAt: string;
  lastUpdatedAt: string;
  /** How often a client that polls should ask, in ms. */
  pollInterval: number;
  statusMessage?: string;
};

/** What a tool call made as a task answers at once. */
export type CreateTaskResult = {
  task: Task;
};

/** The low-level server the task methods are registered on. */
type LowLevelServer = McpServer['server'];

/** A task method's params: the task it is about. */
const taskParamsSchema = z.object({ taskId: z.string() });

/** `tasks/result`'s params: the task, and the token a waiter wants progress under. */
const taskResultParamsSchema = z.object({
  taskId: z.string(),
  _meta: z.looseObject({ progressToken: z.union([z.string(), z.number()]).optional() }).optional(),
});

/** `tasks/list`'s params, which a client may leave out. */
const listTasksParamsSchema = z.object({ cursor: z.string().optional() }).optional();

/** A task's status, by its run's. A run waits only for a `/v1` app's tool answers, which MCP calls input. */
const TASK_STATUS: Readonly<Record<RunStatus, TaskStatus>> = {
  [RunStatus.Running]: 'working',
  [RunStatus.Waiting]: 'input_required',
  [RunStatus.Completed]: 'completed',
  [RunStatus.Failed]: 'failed',
  [RunStatus.Expired]: 'failed',
  [RunStatus.Cancelled]: 'cancelled',
};

/** Why a waiting run's task is waiting. */
const WAITING_MESSAGE = 'The run waits for the app to answer the tool calls it handed back on /v1.';

/** Why a task whose run has asked a question is waiting. */
const ASKING_MESSAGE = 'A server asks for input: read tasks/result to answer it.';

/** A task id, before it is looked up: a run's. */
const taskIdSchema = z.uuid();

/** The run fields a task is read from. */
export type TaskSource = Pick<RunRow, 'id' | 'status' | 'startedAt' | 'finishedAt' | 'waitingSince' | 'error'>;

/** A finished run, as a tool call's result reads it. */
export type CallSource = Pick<RunRow, 'status' | 'answer' | 'error'> & { runId: string };

/**
 * Writes a run as its task.
 *
 * @param run - The run.
 * @returns The task: the run's id, its status, kept as long as the run's record, and checked every
 * `RUN_DEFAULTS.taskPollIntervalMs`.
 */
export function taskOf(run: TaskSource): Task {
  const lastUpdated = run.finishedAt ?? run.waitingSince ?? run.startedAt;
  const statusMessage = run.status === RunStatus.Waiting ? WAITING_MESSAGE : run.error;
  return {
    taskId: run.id,
    status: TASK_STATUS[run.status],
    ttl: RUN_DEFAULTS.retentionDays * MS_PER_DAY,
    createdAt: run.startedAt.toISOString(),
    lastUpdatedAt: lastUpdated.toISOString(),
    pollInterval: RUN_DEFAULTS.taskPollIntervalMs,
    ...(statusMessage === null ? {} : { statusMessage }),
  };
}

/**
 * Writes how a run ended as its tool call's result.
 *
 * @param run - The finished run.
 * @returns The agent's text, with the run's id in `_meta`; or, for a run that didn't complete, why, marked as an
 * error so the client's model reads it as one.
 */
export function callResultOf({ runId, status, answer, error }: CallSource): CallToolResult {
  if (status !== RunStatus.Completed) {
    const what = status === RunStatus.Cancelled ? 'was cancelled' : 'failed';
    return { content: [{ type: 'text', text: `The run ${what}: ${error ?? ''} Run ${runId}.` }], isError: true };
  }
  const text = answer?.content ?? '';
  return {
    content: [{ type: 'text', text: text === '' ? '(The agent wrote nothing.)' : text }],
    _meta: { runId },
  };
}

/**
 * Whether a run has come to an end it won't leave.
 *
 * @param status - The run's status.
 * @returns true when it completed, failed, expired or was cancelled.
 */
function isEnded(status: RunStatus): boolean {
  return status !== RunStatus.Running && status !== RunStatus.Waiting;
}

/** What a request's task handlers talk to. */
export interface TaskHandlerDeps {
  db: DB;
  runs: RunService;
  /** The key the request came with: it reaches only its own workspace's runs. */
  caller: WorkspaceCaller;
  /** Aborted when the request's connection closes. */
  left: AbortSignal;
  /** The progress token each task's own call asked for, by run, while the run goes. */
  tokens: ReadonlyMap<string, ProgressToken>;
  /** Says what a run's event is, as a progress message, or null for one that isn't a step. */
  describe: (event: RunEvent) => string | null;
  /** The questions runs are waiting on. */
  questions: McpQuestions;
  /** The request's transport, which a task's questions go out on. */
  transport: NodeStreamableHTTPServerTransport;
}

/**
 * Answers `tasks/get`, `tasks/result`, `tasks/list` and `tasks/cancel` from the runs table: a task is a run of the
 * key's workspace, and its id is the run's.
 *
 * @param server - One 2025-era request's low-level MCP server, which must say it has the tasks capability.
 * @param deps - The database, the run service, the caller and the connection.
 *
 * @remarks
 * SDK 2 serves no task method, so these are registered as custom methods, each with its params' schema. A run
 * already has a durable record and a live event stream, so they read those: `tasks/result` follows the run's events
 * as they happen.
 *
 * A refusal is a `ProtocolError`: invalid params for a task the key doesn't own, an ended task or a bad cursor, and an
 * invalid request for a result a waiting run can't give yet.
 */
export function serveTasks(
  server: LowLevelServer,
  { db, runs: runService, caller, left, tokens, describe, questions, transport }: TaskHandlerDeps,
) {
  /**
   * Finds a run of the caller's workspace.
   *
   * @param taskId - The task's id.
   * @returns The run.
   * @throws {Error} When there is no such run for this key: another workspace's is as missing as one that never was.
   */
  const ownRun = async (taskId: string): Promise<RunRow> => {
    const isId = taskIdSchema.safeParse(taskId).success;
    const [row] = isId
      ? await db
          .select()
          .from(runs)
          .where(and(eq(runs.id, taskId), eq(runs.workspaceId, caller.workspaceId)))
      : [];
    if (row === undefined) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `There is no task ${taskId} for this key.`);
    }
    return row;
  };

  server.setRequestHandler('tasks/get', { params: taskParamsSchema }, async (params) => {
    const task = taskOf(await ownRun(params.taskId));
    const isAsking = task.status === 'working' && questions.isAsking(task.taskId);
    return isAsking ? { ...task, status: 'input_required' as const, statusMessage: ASKING_MESSAGE } : task;
  });

  server.setRequestHandler('tasks/result', { params: taskResultParamsSchema }, async (params, ctx) => {
    const { taskId } = params;
    const run = await ownRun(taskId);
    const progressToken = params._meta?.progressToken ?? tokens.get(run.id);
    const signal = AbortSignal.any([ctx.mcpReq.signal, left]);
    questions.follow(
      run.id,
      (id, params) => {
        const related = { ...params._meta, [RELATED_TASK_META_KEY]: { taskId } };
        transport
          .send(
            { jsonrpc: '2.0', id, method: 'elicitation/create', params: { ...params, _meta: related } },
            { relatedRequestId: ctx.mcpReq.id },
          )
          .catch((error: unknown) => console.warn(`[mcp] could not put a task's question: ${errorMessage(error)}`));
      },
      signal,
    );
    for await (const event of runService.bus.watch(run.id, { signal })) {
      if (progressToken === undefined) {
        continue;
      }
      const message = describe(event);
      await ctx.mcpReq
        .notify({
          method: 'notifications/progress',
          params: {
            progressToken,
            progress: event.seq,
            ...(message === null ? {} : { message }),
            _meta: { [RELATED_TASK_META_KEY]: { taskId }, [RUN_EVENT_META_KEY]: event },
          },
        })
        .catch((error: unknown) => console.warn(`[mcp] could not send a task's progress: ${errorMessage(error)}`));
    }
    signal.throwIfAborted();
    // Its `done` is said just before its end is recorded.
    await runService.finishing(run.id);
    const ended = await ownRun(taskId);
    if (ended.status === RunStatus.Waiting) {
      // A /v1 run that handed calls back has no result yet, and only the app that started it can answer them.
      throw new ProtocolError(ProtocolErrorCode.InvalidRequest, `Task ${taskId}: ${WAITING_MESSAGE}`);
    }
    const result = callResultOf({ ...ended, runId: ended.id });
    return { ...result, _meta: { ...result._meta, [RELATED_TASK_META_KEY]: { taskId } } };
  });

  server.setRequestHandler('tasks/list', { params: listTasksParamsSchema }, async (params) => {
    const offset = Number(params?.cursor ?? 0);
    const isCursor = Number.isInteger(offset) && offset >= 0;
    if (isCursor === false) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'cursor: send the nextCursor a listing gave.');
    }
    const pageSize = RUN_DEFAULTS.runPageSize;
    const rows = await db
      .select()
      .from(runs)
      .where(eq(runs.workspaceId, caller.workspaceId))
      .orderBy(desc(runs.startedAt), desc(runs.id))
      .limit(pageSize + 1)
      .offset(offset);
    const hasMore = rows.length > pageSize;
    return {
      tasks: rows.slice(0, pageSize).map(taskOf),
      ...(hasMore ? { nextCursor: String(offset + pageSize) } : {}),
    };
  });

  server.setRequestHandler('tasks/cancel', { params: taskParamsSchema }, async (params) => {
    const run = await ownRun(params.taskId);
    if (isEnded(run.status)) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Task ${run.id} has ended (${TASK_STATUS[run.status]}).`,
      );
    }
    const cancelled = await runService.cancel(run.id, APP_CANCELLED);
    return taskOf(cancelled ?? run);
  });
}
