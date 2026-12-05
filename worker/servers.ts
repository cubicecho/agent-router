import {
  Client,
  type ElicitRequest,
  type ElicitResult,
  InMemoryTransport,
  StreamableHTTPClientTransport,
  type Transport,
} from '@modelcontextprotocol/client';
import { errorMessage } from '../server/core/error-message.ts';
import { nameSchema } from '../server/core/names.ts';
import type { LocalServer, LocalTool } from '../server/runner/protocol.ts';
import { ChildTransport, signalDirectly } from '../server/tools/child-transport.ts';
import { isToolError, toolResultContent, toolResultText } from '../server/tools/tool-result.ts';
import type { CommandServerConfig, LocalServerConfig } from './config.ts';
import { WORKER_PROGRAM_DEFAULTS, type WorkdirSettings, type WorkerProgramSettings } from './defaults.ts';
import { workerVersion } from './version.ts';
import type { GitRunner } from './workdir/git.ts';
import { createWorkdirServer, WORKDIR_SERVER_NAME } from './workdir/server.ts';

/** The variables a command server gets from the worker's own environment. Everything else comes from its config. */
export const LOCAL_ENV_ALLOWLIST: readonly string[] = Object.freeze(['PATH', 'HOME', 'LANG', 'TERM', 'USER']);

/** The worker's name, as its local servers see their client. */
const CLIENT_NAME = 'agent-router-worker';

/** What the worker's servers are told it can do: answer a question in form mode, through the router. */
const CLIENT_CAPABILITIES = { elicitation: { form: {} } };

/**
 * How a `url` server's protocol era is settled: it is asked for 2026-07-28 first, and a 2025-era one falls back to
 * the `initialize` handshake. A `command` server, and `workdir` in process, get the 2025 handshake straight away: a
 * stdio server may never answer a request it doesn't know before `initialize`, which would stall its start.
 */
const HTTP_NEGOTIATION = { mode: 'auto' } as const;

/** The longest delay `setTimeout` keeps; past it, a timer fires at once. */
const LONGEST_TIMER_MS = 2_147_483_647;

/** What a question gets when no one can answer it. */
const DECLINED: ElicitResult = { action: 'decline' };

/**
 * Answers a question a local server asks during a call.
 *
 * @param params - The question, as MCP's `elicitation/create` sends it.
 * @param options - `signal` aborts when the answer is no longer wanted.
 * @returns The answer.
 */
export type LocalElicit = (params: ElicitRequest['params'], options: { signal: AbortSignal }) => Promise<ElicitResult>;

/** The rule every local server's name is checked against: the router's own name rule. */
const serverName = nameSchema('A local server name');

/** The worker's own servers, started and listed. */
export interface LocalServers {
  /**
   * Lists the servers that started, and their tools, as the hello says them.
   *
   * @returns The servers, `workdir` first.
   */
  listing(): LocalServer[];
  /**
   * Calls one of a local server's tools.
   *
   * @param server - The server's name.
   * @param tool - The tool's own name.
   * @param args - What the model called it with.
   * @param signal - Aborted when the answer is no longer wanted.
   * @param [onElicit] - Answers the server's questions during the call. Absent, each is declined. The call's time
   * limit stops while one waits.
   * @returns What the tool said, as the model reads it.
   * @throws When the server is unknown, the call takes too long, or the tool reports a failure: the model is told it.
   */
  callTool(
    server: string,
    tool: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    onElicit?: LocalElicit,
  ): Promise<string>;
  /**
   * Stops every server.
   *
   * @returns Resolves once each has stopped, or been killed.
   */
  close(): Promise<void>;
}

/** What the local servers are started with. */
export interface LocalServersOptions {
  /** The work root, for the `workdir` server. */
  root: string;
  /** The servers `WORKER_CONFIG` names. */
  servers: Readonly<Record<string, LocalServerConfig>>;
  /** Hears that a server's tools changed, after the listing is up to date. */
  onChange: () => void;
  /**
   * The environment the allowlist reads from.
   *
   * @defaultValue `process.env`
   */
  baseEnv?: NodeJS.ProcessEnv;
  /** Runs git for `workdir`. Tests pass a fake. */
  git?: GitRunner;
  /** Settings for `workdir`. */
  workdir?: Partial<WorkdirSettings>;
}

/** A call to a local server's tool, until it answers. */
interface CallInFlight {
  onElicit: LocalElicit | undefined;
  /** Stops the call's time limit while a question waits. */
  deadline: PausableDeadline;
}

/** One started server. */
interface Started {
  client: Client;
  tools: LocalTool[];
  /** Its calls not yet answered: a question goes to the call, when only one is in flight. */
  calls: Set<CallInFlight>;
}

/** A time limit that stops while something outside the call, such as a person answering, is waited on. */
interface PausableDeadline {
  /** Aborted once the time is up. */
  signal: AbortSignal;
  /** Stops the clock. Pauses nest: the clock runs again when every pause has resumed. */
  pause(): void;
  /** Starts the clock again, with the time that was left. */
  resume(): void;
  /** Stops the clock for good. */
  stop(): void;
}

/**
 * Starts a time limit that can stop while a question waits.
 *
 * @param limitMs - How long the call may run, its pauses left out.
 * @param reason - What the call is aborted with when the time is up.
 * @returns The deadline, running.
 */
function pausableDeadline(limitMs: number, reason: () => Error): PausableDeadline {
  const expired = new AbortController();
  let leftMs = limitMs;
  let startedAt = Date.now();
  let timer: NodeJS.Timeout | undefined;
  let pauses = 0;
  const run = (): void => {
    startedAt = Date.now();
    timer = setTimeout(() => expired.abort(reason()), leftMs);
  };
  run();
  return {
    signal: expired.signal,
    pause: () => {
      pauses += 1;
      if (pauses === 1) {
        clearTimeout(timer);
        leftMs -= Date.now() - startedAt;
      }
    },
    resume: () => {
      pauses -= 1;
      if (pauses === 0 && expired.signal.aborted === false) {
        run();
      }
    },
    stop: () => clearTimeout(timer),
  };
}

/**
 * Builds the environment a command server starts with: the allowlisted variables of the worker's own, then its config's.
 *
 * @param config - The server's config.
 * @param baseEnv - The worker's environment.
 * @returns The whole environment. Nothing else reaches the program.
 */
export function commandEnv(config: CommandServerConfig, baseEnv: NodeJS.ProcessEnv): Record<string, string> {
  const inherited = LOCAL_ENV_ALLOWLIST.flatMap((key) => {
    const value = baseEnv[key];
    return value === undefined ? [] : [[key, value] as const];
  });
  return { ...Object.fromEntries(inherited), ...config.env };
}

/**
 * Builds the transport for a configured server.
 *
 * @param name - Its name, for its stderr lines.
 * @param config - Its config.
 * @param baseEnv - The worker's environment.
 * @param closeGraceMs - How long a stopping program gets after each step.
 * @returns The transport, not yet started.
 */
function transportFor(
  name: string,
  config: LocalServerConfig,
  baseEnv: NodeJS.ProcessEnv,
  closeGraceMs: number,
): Transport {
  if ('url' in config) {
    return new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: config.headers } });
  }
  const spec = {
    command: config.command,
    args: config.args ?? [],
    env: commandEnv(config, baseEnv),
    cwd: config.cwd,
    signal: signalDirectly,
  };
  return new ChildTransport(spec, closeGraceMs, (text) => {
    for (const line of text.trimEnd().split('\n')) {
      console.error(`[worker] ${name}: ${line}`);
    }
  });
}

/**
 * Lists every tool a server has, page by page.
 *
 * @param client - The connected client.
 * @param timeout - How long each page may take.
 * @returns The tools, as the hello says them.
 */
async function listTools(client: Client, timeout: number): Promise<LocalTool[]> {
  const tools: LocalTool[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor === undefined ? {} : { cursor }, { timeout });
    for (const tool of page.tools) {
      tools.push({
        name: tool.name,
        ...(tool.description === undefined ? {} : { description: tool.description }),
        inputSchema: tool.inputSchema,
      });
    }
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return tools;
}

/**
 * Starts the worker's own servers: `workdir`, in process, and each configured one. A server whose name breaks the
 * router's name rule, or that fails to start, is left out with a `[worker]` line.
 *
 * @param options - The root, the configured servers, and who hears of tool changes.
 * @param [overrides] - Settings that replace `WORKER_PROGRAM_DEFAULTS`.
 * @returns The servers that started.
 *
 * @remarks
 * Configured servers run as the worker's user, on its machine: the owner's trust, not the router's sandbox.
 */
export async function startLocalServers(
  options: LocalServersOptions,
  overrides: Partial<WorkerProgramSettings> = {},
): Promise<LocalServers> {
  const { root, servers, onChange, baseEnv = process.env, git, workdir } = options;
  const settings = { ...WORKER_PROGRAM_DEFAULTS, ...overrides };
  const running = new Map<string, Started>();

  const connect = async (name: string, transport: Transport, isHttp: boolean): Promise<void> => {
    // Called only once connected, so `started` is set by then.
    const refresh = async (): Promise<void> => {
      try {
        started.tools = await listTools(started.client, settings.localStartTimeoutMs);
        onChange();
      } catch (error) {
        console.warn(`[worker] could not list "${name}"'s tools again: ${errorMessage(error)}`);
      }
    };
    const client = new Client(
      { name: CLIENT_NAME, version: workerVersion() },
      {
        capabilities: CLIENT_CAPABILITIES,
        ...(isHttp ? { versionNegotiation: HTTP_NEGOTIATION } : {}),
        // On either era: a 2025-era server's notification, or the listen stream a 2026-07-28 one is followed on.
        listChanged: { tools: { autoRefresh: false, debounceMs: 0, onChanged: () => void refresh() } },
      },
    );
    const started: Started = { client, tools: [], calls: new Set() };
    client.setRequestHandler('elicitation/create', async (question, ctx) => {
      // MCP doesn't say which call a question is for, so only a server with one call in flight can be answered.
      const [only, ...others] = [...started.calls];
      const onElicit = others.length === 0 ? only?.onElicit : undefined;
      if (only === undefined || onElicit === undefined) {
        return DECLINED;
      }
      only.deadline.pause();
      try {
        return await onElicit(question.params, { signal: ctx.mcpReq.signal });
      } catch {
        return DECLINED;
      } finally {
        only.deadline.resume();
      }
    });
    try {
      await client.connect(transport, { timeout: settings.localStartTimeoutMs });
      started.tools = await listTools(client, settings.localStartTimeoutMs);
    } catch (error) {
      console.error(`[worker] leaving out the local server "${name}": it did not start: ${errorMessage(error)}`);
      await client.close().catch(() => undefined);
      return;
    }
    running.set(name, started);
  };

  const [workdirSide, clientSide] = InMemoryTransport.createLinkedPair();
  await createWorkdirServer({ root, ...(git === undefined ? {} : { git }) }, workdir).connect(workdirSide);
  await connect(WORKDIR_SERVER_NAME, clientSide, false);

  const configured = Object.entries(servers).filter(([name]) => {
    if (name === WORKDIR_SERVER_NAME) {
      console.error(`[worker] leaving out the local server "${name}": the built-in server has that name.`);
      return false;
    }
    const checked = serverName.safeParse(name);
    if (checked.success === false || checked.data !== name) {
      const why = checked.error?.issues[0]?.message ?? 'it has spaces around it.';
      console.error(`[worker] leaving out the local server "${name}": ${why}`);
      return false;
    }
    return true;
  });
  await Promise.all(
    configured.map(([name, config]) =>
      connect(name, transportFor(name, config, baseEnv, settings.localCloseGraceMs), 'url' in config),
    ),
  );

  return {
    listing: () => [...running].map(([name, { tools }]) => ({ name, tools })),
    callTool: async (server, tool, args, signal, onElicit) => {
      const entry = running.get(server);
      if (entry === undefined) {
        throw new Error(`This worker has no local server named "${server}".`);
      }
      const limitMs = settings.localToolTimeoutMs;
      const deadline = pausableDeadline(
        limitMs,
        () => new Error(`"${tool}" on the local server "${server}" took longer than ${limitMs} ms.`),
      );
      const call: CallInFlight = { onElicit, deadline };
      entry.calls.add(call);
      // The deadline is the call's time limit, so the SDK's own, which can't stop for a question, never fires.
      const result = await entry.client
        .callTool(
          { name: tool, arguments: args },
          { signal: AbortSignal.any([signal, deadline.signal]), timeout: LONGEST_TIMER_MS },
        )
        .finally(() => {
          deadline.stop();
          entry.calls.delete(call);
        });
      if (isToolError(result)) {
        throw new Error(toolResultText(result));
      }
      return toolResultContent(result);
    },
    close: async () => {
      const clients = [...running.values()].map(({ client }) => client);
      running.clear();
      await Promise.all(clients.map((client) => client.close().catch(() => undefined)));
    },
  };
}
