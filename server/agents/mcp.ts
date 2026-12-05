import { isNested, type RunEvent, RunEventKind } from '@cubicecho/agent-core';
import {
  type CallToolResult,
  type ElicitRequest,
  inputRequired,
  isLegacyRequest,
  LegacyServing,
  type McpHostHandler,
  McpServer,
  type NodeRequest,
  ProtocolError,
  ProtocolErrorCode,
  SESSION_EXTENSION_ID,
  type ServerContext,
  sessionExtension,
  type Tool,
} from '@cubicecho/mcp-host';
import {
  createMcpHttpHandler,
  createMcpServer,
  isDiscoverRequest,
  isJsonRpcResponse,
  McpCalls,
  McpQuestions,
  refuseJsonRpc,
} from '@cubicecho/server-kit/mcp';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import express, { type Request, type Response, type Router } from 'express';
import { z } from 'zod';
import { ConflictingKeysError } from '../auth/caller.ts';
import { version } from '../core/config.ts';
import type { WorkspaceCaller } from '../core/context.ts';
import { RUN_DEFAULTS } from '../core/defaults.ts';
import { errorMessage } from '../core/error-message.ts';
import { isRecord } from '../core/is-record.ts';
import {
  AGENT_DEPTH_META_KEY,
  CAN_ELICIT_META_KEY,
  CLIENT_CAPABILITIES_META_KEY,
  ElicitMode,
  HttpStatus,
  MS_PER_MINUTE,
} from '../core/wire.ts';
import type { DB } from '../db/client.ts';
import type { SnapshotHost } from '../db/snapshot.ts';
import { RunStatus } from '../db/tables/runs.ts';
import type { ModelsPort } from '../ports.ts';
import { appCaller } from './app-caller.ts';
import { readConversationKey } from './conversation.ts';
import { DECLINED } from './elicit.ts';
import { resolveAgent, UnreadableAgentError } from './layers.ts';
import {
  type CreateTaskResult,
  callResultOf,
  type ProgressToken,
  serveTasks,
  TASKS_CAPABILITY,
  taskOf,
} from './mcp-tasks.ts';
import { RequestRefusal, readRunRequest } from './request.ts';
import { RunConflict, type RunListener, type RunService, type StartedRun } from './run.ts';
import { readSessionMeta } from './session.ts';
import { APP_RUN_DEPTH, beginRun, type RunnableAgent, runnableAgent, runnableAgents } from './start.ts';

/** What the door calls itself to an MCP client. */
const SERVER_NAME = 'ai-router-agents';
/** The events an MCP client is told about as progress: the steps a person follows a run by. */
const PROGRESS_KINDS: ReadonlySet<string> = new Set([
  RunEventKind.Turn,
  RunEventKind.ToolCall,
  RunEventKind.ToolResult,
  RunEventKind.Notice,
]);
/** The method a server's question is sent as, and embedded as in a 2026-07-28 `input_required` result. */
const ELICIT_METHOD = 'elicitation/create';
/** What the door answers a 2026-07-28 call whose answers came too late, or name another key's run. */
const RUN_GONE = 'The run that asked has ended: call the agent again.';

/** A call's depth, as an agent's run sends it. */
const depthSchema = z.number().int().nonnegative();

/** What every agent's tool takes. */
const INPUT_SCHEMA: Tool['inputSchema'] = {
  type: 'object',
  properties: {
    message: { type: 'string', description: 'What to ask the agent.' },
    conversation: {
      type: 'string',
      description:
        'A name for the conversation this message belongs to, of your choosing. The router keeps its history, so a later call with the same name carries it on. Left out, the agent starts afresh.',
    },
  },
  required: ['message'],
  additionalProperties: false,
};

/** What the agents door talks to. */
export interface AgentMcpDeps {
  /** Where a task's run is read from. */
  db: DB;
  snapshot: SnapshotHost;
  runs: RunService;
  /** The host's models, which a run's model calls go through. */
  models: Pick<ModelsPort, 'fetchFor'>;
  /** The clock keys' expiry is judged by. */
  now?: () => Date;
}

/** The agents door: the router to mount at `/mcp`, and how to end it. */
export interface AgentMcpDoor {
  router: Router;
  /**
   * Ends the 2026-07-28 exchanges still open. Called once, on shutdown.
   *
   * @returns When they have ended.
   */
  close: () => Promise<void>;
}

/** A tool call, as both eras' handlers read it. */
interface AgentCall {
  name: string;
  args: unknown;
  /** The call's `_meta`, with the request's 2026-07-28 envelope keys put back. */
  meta: Record<string, unknown>;
  /** The session the call names through the `com.cubicecho/session` extension, or null. */
  session: string | null;
  progressToken: ProgressToken | undefined;
}

/** What a 2026-07-28 call answers: the run's result, or its questions. */
type ModernAnswer = CallToolResult | ReturnType<typeof inputRequired>;

/** A run a 2026-07-28 call started, kept between the rounds in which its client answers questions. */
interface ModernRun {
  runId: string;
  /** Its workspace: only a key of that workspace may carry it on. */
  workspaceId: string;
  /** The run's result once it ends. */
  ended: Promise<CallToolResult>;
  /** Cancels the run. */
  stop: AbortController;
  /** Tells the client of a step, through the request it is waiting on now. */
  progress: (message: string, at: number) => void;
  /** Cancels the run once its client has been gone too long between rounds. */
  abandon: NodeJS.Timeout | undefined;
}

/**
 * Describes an agent as its tool.
 *
 * @param agent - The agent.
 * @param isLegacy - Whether the client is 2025-era, the only era MCP's 2025-11-25 tasks are offered to.
 * @returns Its tool: named for the agent, described by its document.
 */
function toolOf(agent: RunnableAgent, isLegacy: boolean): Tool {
  const { name, description } = agent.document;
  const title = typeof name === 'string' ? name : agent.name;
  const said = typeof description === 'string' && description !== '' ? `${description}\n\n` : '';
  return {
    name: agent.name,
    title,
    description: `${said}Runs the ${title} agent on the message and answers with what it says. Each call is a run of its own, recorded on the router.`,
    inputSchema: INPUT_SCHEMA,
    // A call may ask to run as a task: it is answered at once, and the run goes on without the connection.
    ...(isLegacy ? { execution: { taskSupport: 'optional' as const } } : {}),
  };
}

/**
 * Says what a run's event is, as a progress message.
 *
 * @param event - The event.
 * @returns A line, or null for an event that is not a step of this run.
 */
function progressMessage(event: RunEvent): string | null {
  if (PROGRESS_KINDS.has(event.kind) === false || isNested(event)) {
    return null;
  }
  if (event.kind === RunEventKind.ToolCall) {
    return `Calling ${event.name}`;
  }
  if (event.kind === RunEventKind.ToolResult) {
    return event.ok === false ? `${event.name} failed` : `${event.name} answered`;
  }
  if (event.kind === RunEventKind.Turn) {
    return 'Thinking';
  }
  return event.text;
}

/**
 * Reads how deep the run a call would start is.
 *
 * @param meta - The call's `_meta`.
 * @returns The depth an agent's run named, or `APP_RUN_DEPTH` for a call from anything else.
 */
function depthOf(meta: Record<string, unknown>): number {
  const parsed = depthSchema.safeParse(meta[AGENT_DEPTH_META_KEY]);
  return parsed.success ? parsed.data : APP_RUN_DEPTH;
}

/**
 * Reads the modes in which a call's client can answer a server's questions, from the capabilities it names on the
 * call. An `elicitation` with neither mode named means form, as the spec says.
 *
 * @param meta - The call's `_meta`, its envelope included.
 * @returns The modes, empty when it can't answer.
 */
function elicitModesOf(meta: Record<string, unknown>): ElicitMode[] {
  const capabilities = meta[CLIENT_CAPABILITIES_META_KEY];
  const elicitation = isRecord(capabilities) ? capabilities.elicitation : undefined;
  if (isRecord(elicitation)) {
    const named = Object.values(ElicitMode).filter((mode) => isRecord(elicitation[mode]));
    return named.length === 0 ? [ElicitMode.Form] : named;
  }
  return meta[CAN_ELICIT_META_KEY] === true ? [ElicitMode.Form] : [];
}

/**
 * Reads the mode a server's question is asked in.
 *
 * @param params - The question.
 * @returns Its mode: form, unless it names another.
 */
function modeOf(params: ElicitRequest['params']): string {
  return params.mode ?? ElicitMode.Form;
}

/**
 * Reads a tool call the way both eras' handlers use it.
 *
 * @param params - The call's params.
 * @param ctx - Its request's context: its `_meta` (the session and depth a run names) and the envelope keys SDK 2
 *   lifts out of it.
 * @returns The call.
 */
function agentCallOf(params: { name: string; arguments?: unknown }, ctx: ServerContext): AgentCall {
  const meta: Record<string, unknown> = { ...ctx.mcpReq._meta, ...ctx.mcpReq.envelope };
  const token = meta.progressToken;
  const progressToken = typeof token === 'string' || typeof token === 'number' ? token : undefined;
  return { name: params.name, args: params.arguments, meta, session: readSessionMeta(ctx), progressToken };
}

/**
 * Builds a tool's failed result.
 *
 * @param text - Why.
 * @returns The result, marked as an error so the client's model reads it as one.
 */
function failed(text: string): CallToolResult {
  return { content: [{ type: 'text', text }], isError: true };
}

/**
 * Builds the web request `isLegacyRequest` reads an Express request's era from.
 *
 * @param request - The Express request, its body parsed.
 * @returns The same method, URL and headers, without the body.
 */
function webRequestOf(request: Request): globalThis.Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (typeof value === 'string') {
      headers.set(name, value);
    }
  }
  return new globalThis.Request(new URL(request.originalUrl, 'http://door'), { method: request.method, headers });
}

/**
 * Builds the agents door: `/mcp`, where an MCP client with a workspace key finds each agent that workspace may run as
 * a tool. Stateless: every request is answered on its own.
 *
 * @param deps - The snapshot, the run service and the host's models.
 * @returns The router, to mount at `/mcp`, and its `close`.
 *
 * @remarks
 * A 2026-07-28 client goes to mcp-host's door, and is asked a run's questions in-band: the call answers
 * `input_required`, and the client calls again with its answers, which carries the run on. It cancels by ending its
 * request. A 2025-era client gets a fresh server on its own per-POST transport, which asks it questions on the call's
 * stream, takes its cancels, and offers MCP 2025-11-25's tasks.
 */
export function createAgentMcpDoor({ db, snapshot, runs, models, now = () => new Date() }: AgentMcpDeps): AgentMcpDoor {
  const router = express.Router();
  /** A 2025-era client's tool calls going, by key and JSON-RPC id: what its cancel aborts. */
  const calls = new McpCalls();
  /** The progress token each task's own call asked for, by run, while the run goes: where `tasks/result` reports. */
  const tokens = new Map<string, ProgressToken>();
  /** The questions this door's runs are waiting on a client to answer. */
  const questions = new McpQuestions();
  /** The runs 2026-07-28 calls started, by run, until they end. */
  const modernRuns = new Map<string, ModernRun>();
  /** Who each request the 2026-07-28 door serves is from, read before it is handed over. */
  const callers = new WeakMap<NodeRequest, WorkspaceCaller>();

  /**
   * Starts an agent's run for one tool call.
   *
   * @param caller - The key's workspace.
   * @param call - The call. Its `_meta` names its depth and session when an agent's run made it; a `conversation`
   *   argument wins over the session it names.
   * @returns The run, to execute, or why the call is refused, as a failed result.
   * @throws {ProtocolError} Invalid params, for an agent the key may not run or a call without a message.
   */
  const startCall = async (caller: WorkspaceCaller, call: AgentCall): Promise<StartedRun | CallToolResult> => {
    const { name, args, meta, session } = call;
    const depth = depthOf(meta);
    if (depth > RUN_DEFAULTS.maxAgentDepth) {
      return failed(
        `Agents may call agents ${RUN_DEFAULTS.maxAgentDepth} deep, and this call would be ${depth} deep. Answer without calling ${name}.`,
      );
    }
    const current = snapshot.current();
    const workspace = current.workspaces.get(caller.workspaceId);
    const agent = runnableAgent(current.agents, caller.workspaceId, name);
    if (agent === null || workspace === undefined) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `There is no agent named "${name}" for this key.`);
    }
    const fields: Record<string, unknown> = isRecord(args) ? args : {};
    const { message, conversation: conversationName } = fields;
    if (typeof message !== 'string' || message.trim() === '') {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'message: say what to ask the agent.');
    }
    const body = { model: agent.name, messages: [{ role: 'user', content: message }] };
    let started: Awaited<ReturnType<typeof beginRun>>;
    try {
      const request = readRunRequest(body, resolveAgent(agent.name, agent.document), current.settings);
      const key = readConversationKey(typeof conversationName === 'string' ? conversationName : undefined);
      const conversation = key === null ? null : await runs.openConversation(workspace.id, agent, key);
      started = await beginRun(runs, models, current, {
        workspace,
        agent,
        request,
        conversation,
        sessionKey: key ?? session,
        idempotency: null,
        depth,
      });
    } catch (error) {
      const isRefused =
        error instanceof RequestRefusal || error instanceof RunConflict || error instanceof UnreadableAgentError;
      if (isRefused) {
        return failed(error.message);
      }
      throw error;
    }
    if (started.kind === 'repeated') {
      // Only an Idempotency-Key repeats a run, and this door sends none.
      throw new Error('A tool call found a run it did not start.');
    }
    return started;
  };

  /**
   * Builds the asker a run's questions go through: a question in a mode the client didn't name is declined, as the
   * spec forbids sending it.
   *
   * @param workspaceId - The run's workspace: only a key of it may answer.
   * @param modes - The modes the client named.
   * @returns The asker, for a run.
   */
  const askerFor =
    (workspaceId: string, modes: readonly string[]) =>
    (runId: string): NonNullable<RunListener['onElicit']> =>
    async (params, { signal }) =>
      modes.includes(modeOf(params)) ? questions.ask(runId, workspaceId, params, signal) : DECLINED;

  /**
   * Builds the listener a run reports its steps to.
   *
   * @param progress - Tells the client of a step.
   * @param [onElicit] - Puts a server's question to the client, when it can answer.
   * @returns The listener.
   */
  const listenerOf = (
    progress: (message: string, at: number) => void,
    onElicit?: RunListener['onElicit'],
  ): RunListener => ({
    onText: () => {},
    onEvent: (event) => {
      const said = progressMessage(event);
      if (said !== null) {
        progress(said, event.seq);
      }
    },
    ...(onElicit === undefined ? {} : { onElicit }),
  });

  /**
   * Builds what sends progress notifications on a call's request, when the call asked for progress.
   *
   * @param ctx - The call's request.
   * @param progressToken - The token the call asked for progress under.
   * @returns Tells the client of a step.
   */
  const progressOn =
    (ctx: ServerContext, progressToken: ProgressToken | undefined) =>
    (message: string, at: number): void => {
      if (progressToken === undefined) {
        return;
      }
      ctx.mcpReq
        .notify({ method: 'notifications/progress', params: { progressToken, progress: at, message } })
        .catch((error: unknown) => console.warn(`[mcp] could not send progress: ${errorMessage(error)}`));
    };

  /**
   * Runs an agent for one tool call as a task: answered at once, while the run goes on without the connection, to
   * its own end, timeout or cancel.
   *
   * @param started - The run, or why the call is refused.
   * @param progressToken - The token the call asked for progress under, which `tasks/result` reports to.
   * @param [onElicit] - Holds a server's question for `tasks/result`, when the client can answer.
   * @returns The task, which is the run. SDK 2 types `tools/call`'s answer as a tool result, and gives one without
   * content an empty one on the wire, so it is written out here: a 2025-11-25 client reads the task beside it.
   * @throws {ProtocolError} Invalid params, when the call is refused: there is no run to make a task of.
   */
  const callAgentAsTask = (
    started: StartedRun | CallToolResult,
    progressToken: ProgressToken | undefined,
    onElicit?: (runId: string) => RunListener['onElicit'],
  ): CreateTaskResult & CallToolResult => {
    if ('content' in started) {
      const [first] = started.content;
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        first?.type === 'text' ? first.text : 'The call was refused.',
      );
    }
    const { runId, startedAt } = started;
    if (progressToken !== undefined) {
      tokens.set(runId, progressToken);
    }
    // No connection to lose: the run's own timeout, a cancel, and the router stopping end it.
    const kept = new AbortController();
    started
      .execute(
        listenerOf(() => {}, onElicit?.(runId)),
        kept.signal,
      )
      .catch((error: unknown) => console.error(`[mcp] task ${runId} failed to run: ${errorMessage(error)}`))
      .finally(() => tokens.delete(runId));
    const run = { id: runId, status: RunStatus.Running, startedAt, finishedAt: null, waitingSince: null, error: null };
    return { task: taskOf(run), content: [] };
  };

  /**
   * Builds the MCP server for one 2025-era request, over the key's workspace.
   *
   * @param caller - The key's workspace.
   * @param left - Aborted when the client's connection closes.
   * @param transport - The request's transport, which a run's questions go out on.
   * @returns The server, not yet connected.
   */
  const legacyServerFor = (
    caller: WorkspaceCaller,
    left: AbortSignal,
    transport: NodeStreamableHTTPServerTransport,
  ): McpServer => {
    const mcp = new McpServer(
      { name: SERVER_NAME, version: version() },
      // The session extension is declared by hand: this server is the SDK's own, not one mcp-host installs extensions on.
      {
        capabilities: {
          tools: { listChanged: false },
          tasks: TASKS_CAPABILITY,
          extensions: { [SESSION_EXTENSION_ID]: {} },
        },
      },
    );
    const { server } = mcp;
    server.setRequestHandler('tools/list', () => ({
      tools: runnableAgents(snapshot.current(), caller.workspaceId).map((agent) => toolOf(agent, true)),
    }));
    server.setRequestHandler('tools/call', async (request, ctx) => {
      const call = agentCallOf(request.params, ctx);
      const started = await startCall(caller, call);
      const modes = elicitModesOf(call.meta);
      const asker = askerFor(caller.workspaceId, modes);
      const canAsk = modes.length > 0;
      if (request.params.task !== undefined) {
        return callAgentAsTask(started, call.progressToken, canAsk ? asker : undefined);
      }
      if ('content' in started) {
        return started;
      }
      // Stateless, a client's cancel arrives as a request of its own, so the call is found again by its key and id.
      const tracked = calls.start(caller.keyId, ctx.mcpReq.id);
      const signal = AbortSignal.any([ctx.mcpReq.signal, left, tracked.signal]);
      if (canAsk) {
        const send = (id: string, params: ElicitRequest['params']) => {
          transport
            .send({ jsonrpc: '2.0', id, method: ELICIT_METHOD, params }, { relatedRequestId: ctx.mcpReq.id })
            .catch((error: unknown) => console.warn(`[mcp] could not put a question: ${errorMessage(error)}`));
        };
        questions.follow(started.runId, send, signal);
      }
      const listener = listenerOf(progressOn(ctx, call.progressToken), canAsk ? asker(started.runId) : undefined);
      try {
        return callResultOf(await started.execute(listener, signal));
      } finally {
        tracked.end();
      }
    });
    serveTasks(server, { db, runs, caller, left, tokens, describe: progressMessage, questions, transport });
    server.setNotificationHandler('notifications/cancelled', (notification) => {
      calls.cancel(caller.keyId, notification.params.requestId);
    });
    return mcp;
  };

  /**
   * Starts a 2026-07-28 call's run, and keeps it until it ends.
   *
   * @param caller - The key's workspace.
   * @param started - The run.
   * @param modes - The modes the client can answer questions in.
   * @returns The kept run.
   */
  const keepModernRun = (caller: WorkspaceCaller, started: StartedRun, modes: readonly string[]): ModernRun => {
    const { runId } = started;
    const stop = new AbortController();
    const onElicit = modes.length > 0 ? askerFor(caller.workspaceId, modes)(runId) : undefined;
    // Each round points `progress` at its own request; events come only once the run is kept.
    const listener = listenerOf((message, at) => kept.progress(message, at), onElicit);
    const ended = started.execute(listener, stop.signal).then(callResultOf);
    const kept: ModernRun = {
      runId,
      workspaceId: caller.workspaceId,
      ended,
      stop,
      progress: () => {},
      abandon: undefined,
    };
    modernRuns.set(runId, kept);
    // Nobody may be waiting between rounds; a failure still reaches the round that follows, if one does.
    ended
      .catch((error: unknown) => console.error(`[mcp] run ${runId} failed to run: ${errorMessage(error)}`))
      .finally(() => {
        clearTimeout(kept.abandon);
        modernRuns.delete(runId);
      });
    return kept;
  };

  /**
   * Follows a 2026-07-28 call's run through one round: to its end, or to the questions it asks, which the call
   * answers as `input_required`. A client that ends its request cancels the run.
   *
   * @param run - The run.
   * @param ctx - The round's request.
   * @param progressToken - The token the round asked for progress under.
   * @returns The run's result, or its questions with the run's id as the state to call again with.
   */
  const followRound = async (
    run: ModernRun,
    ctx: ServerContext,
    progressToken: ProgressToken | undefined,
  ): Promise<ModernAnswer> => {
    clearTimeout(run.abandon);
    const round = new AbortController();
    const onLeft = () => run.stop.abort();
    ctx.mcpReq.signal.addEventListener('abort', onLeft, { once: true });
    run.progress = progressOn(ctx, progressToken);
    try {
      const asked = new Promise<Record<string, ElicitRequest>>((resolve) => {
        const waiting: Record<string, ElicitRequest> = {};
        questions.follow(
          run.runId,
          (id, params) => {
            waiting[id] = { method: ELICIT_METHOD, params };
            // Those already waiting are sent at once, one after another: they go out together.
            queueMicrotask(() => resolve(waiting));
          },
          round.signal,
        );
      });
      const next = await Promise.race([
        run.ended.then((result) => ({ result })),
        asked.then((inputRequests) => ({ inputRequests })),
      ]);
      if ('result' in next) {
        return next.result;
      }
      run.abandon = setTimeout(() => run.stop.abort(), RUN_DEFAULTS.inputWaitMinutes * MS_PER_MINUTE);
      return inputRequired({ inputRequests: next.inputRequests, requestState: run.runId });
    } finally {
      round.abort();
      ctx.mcpReq.signal.removeEventListener('abort', onLeft);
      run.progress = () => {};
    }
  };

  /**
   * Answers a 2026-07-28 tool call: starts the agent's run, or carries on the run a retried call names with the
   * client's answers.
   *
   * @param caller - The key's workspace.
   * @param call - The call.
   * @param ctx - Its request.
   * @returns The run's result, or its questions.
   * @throws {Error} For an agent the key may not run, a call without a message, or a retry for a run that is gone.
   */
  const callModern = async (caller: WorkspaceCaller, call: AgentCall, ctx: ServerContext): Promise<ModernAnswer> => {
    // The state is the client's to echo back, so it is only ever read as a run id within the key's workspace.
    const state = ctx.mcpReq.requestState();
    if (typeof state === 'string') {
      const run = modernRuns.get(state);
      if (run === undefined || run.workspaceId !== caller.workspaceId) {
        throw new Error(RUN_GONE);
      }
      for (const [id, result] of Object.entries(ctx.mcpReq.inputResponses ?? {})) {
        const answer = { jsonrpc: '2.0', id, result };
        if (isJsonRpcResponse(answer)) {
          questions.answer(caller.workspaceId, answer);
        }
      }
      return followRound(run, ctx, call.progressToken);
    }
    const started = await startCall(caller, call);
    if ('content' in started) {
      return started;
    }
    return followRound(keepModernRun(caller, started, elicitModesOf(call.meta)), ctx, call.progressToken);
  };

  const modern: McpHostHandler = createMcpHttpHandler(
    createMcpServer({
      name: SERVER_NAME,
      version: version(),
      // Declared here, since a key-less `server/discover` registers nothing.
      capabilities: { tools: { listChanged: false } },
      // Asks clients for the session a call belongs to, so a called agent's run groups with its caller's.
      extensions: [sessionExtension],
      register: (mcp, { nodeRequest }) => {
        const caller = nodeRequest === undefined ? undefined : callers.get(nodeRequest);
        if (caller === undefined) {
          return;
        }
        mcp.server.setRequestHandler('tools/list', () => ({
          tools: runnableAgents(snapshot.current(), caller.workspaceId).map((agent) => toolOf(agent, false)),
        }));
        mcp.server.setRequestHandler('tools/call', (request, ctx) =>
          callModern(caller, agentCallOf(request.params, ctx), ctx),
        );
      },
    }),
    { legacy: LegacyServing.Reject },
  );

  /**
   * Serves one 2025-era request on a fresh server and per-POST transport.
   *
   * @param caller - The key's workspace.
   * @param request - The request, its body parsed.
   * @param response - The answer.
   */
  const serveLegacy = async (caller: WorkspaceCaller, request: Request, response: Response): Promise<void> => {
    // A client's answer to a question comes as a POST of its own, which no fresh server could match to it.
    const isAnswer = isJsonRpcResponse(request.body) && questions.answer(caller.workspaceId, request.body);
    if (isAnswer) {
      response.status(HttpStatus.Accepted).end();
      return;
    }
    const left = new AbortController();
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const server = legacyServerFor(caller, left.signal, transport);
    response.on('close', () => {
      // A client that leaves mid-call cancels its run, as one without an Idempotency-Key does on /v1. A task's run
      // outlives its connection.
      left.abort();
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(request, response, request.body);
  };

  router.post('/', express.json({ limit: RUN_DEFAULTS.bodyLimit }), async (request: Request, response: Response) => {
    let caller: WorkspaceCaller | null;
    try {
      caller = appCaller(snapshot.current(), request, now());
    } catch (error) {
      if (error instanceof ConflictingKeysError) {
        refuseJsonRpc(response, HttpStatus.BadRequest, error.message);
        return;
      }
      throw error;
    }
    const isLegacy = await isLegacyRequest(webRequestOf(request), request.body);
    // A client that found the door on the LAN may ask what it is before it holds a key.
    const isDiscovery = isLegacy === false && isDiscoverRequest(request.body);
    if (caller === null && isDiscovery === false) {
      refuseJsonRpc(response, HttpStatus.Unauthorized, 'Send a workspace key as Authorization: Bearer, or x-api-key.');
      return;
    }
    if (caller !== null && isLegacy) {
      await serveLegacy(caller, request, response);
      return;
    }
    if (caller !== null) {
      callers.set(request, caller);
    }
    await modern(request, response);
  });

  router.all('/', (_request: Request, response: Response) => {
    // Stateless: there is no session to follow with GET or end with DELETE.
    refuseJsonRpc(response, HttpStatus.MethodNotAllowed, 'This MCP server is stateless: POST each request.');
  });

  return { router, close: () => modern.close() };
}
