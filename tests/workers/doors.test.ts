import { createRuntime, ELICIT_TOOL, type RunEvent, type RunEventInput, RunEventKind } from '@cubicecho/agent-core';
import { ErrorCode } from '@cubicecho/server-kit/graphql';
import { count, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { WorkerSettings } from '../../server/core/defaults.ts';
import { HttpStatus, MODELS_BASE_URL } from '../../server/core/wire.ts';
import { RunStatus, runs } from '../../server/db/tables/runs.ts';
import { workerProviders } from '../../server/db/tables/worker-providers.ts';
import { workers } from '../../server/db/tables/workers.ts';
import { workspaceWorkers } from '../../server/db/tables/workspace-workers.ts';
import { workspaces } from '../../server/db/tables/workspaces.ts';
import type { RunAssignment, RunOutcome, RunPorts } from '../../server/runner/assignment.ts';
import { executeRun } from '../../server/runner/execute.ts';
import {
  type ChannelMessage,
  ChannelMessageType,
  type LocalServer,
  OLDER_WORKER_RUN_LIMIT,
  type RouterToolAnswer,
  RUN_NOT_FOUND,
  runDoorPath,
  WORKERS_PATH,
  WorkerDoor,
} from '../../server/runner/protocol.ts';
import { createWorkerRegistry } from '../../server/workers/registry.ts';
import { createRemoteWorkers, restartedWithout, wentAway } from '../../server/workers/remote.ts';
import {
  ECHO,
  expectInOrder,
  lastMessage,
  QUESTION,
  SERVER,
  sentMessages,
  sentToolNames,
  until,
  useRunHarness,
} from '../agents/run-harness.ts';
import { createWorkerWithKey } from '../helpers.ts';

/** The machine the fake worker says it runs on. */
const HOST = 'test-box';
/** The fake worker's own server, and the name its tool takes for the model. */
const LOCAL: LocalServer = {
  name: 'box',
  tools: [{ name: 'uname', description: 'Names the machine.', inputSchema: { type: 'object', properties: {} } }],
};
const LOCAL_TOOL = 'box__uname';
/** Short grace periods, so a test sees a run end without its worker. */
const QUICK = { reconnectGraceMs: 100, cancelGraceMs: 100 };

/** What a fake worker does with a stretch it is assigned. */
type OnAssign = (assignment: RunAssignment) => void;

/**
 * A worker program as the protocol describes it, over real HTTP: it holds the channel open, says hello, and runs or
 * holds each stretch it is assigned.
 */
class FakeWorker {
  readonly messages: ChannelMessage[] = [];
  readonly assignments: RunAssignment[] = [];
  /** The local tool calls it answered: server, tool and args. */
  readonly localCalls: { server: string; tool: string; args: Record<string, unknown> }[] = [];
  /** The router tool calls whose answer's headers came, before or after the answer itself. */
  readonly toolCallsHeard: string[] = [];
  /** A question its local tool asks through the questions door, and says the answer of. Absent, it asks none. */
  localQuestion: { message: string; requestedSchema: Record<string, unknown> } | undefined;
  private readonly channel = new AbortController();
  private readonly cancels = new Map<string, AbortController>();
  onAssign: OnAssign = (assignment) => void this.run(assignment);
  readonly base: string;
  readonly secret: string;

  /**
   * Builds the worker.
   *
   * @param base - The router.
   * @param secret - Its worker key.
   */
  constructor(base: string, secret: string) {
    this.base = base;
    this.secret = secret;
  }

  /**
   * Calls one of the worker doors.
   *
   * @param path - The door, under `WORKERS_PATH`.
   * @param [body] - What to post. Left out, the door is read with GET.
   * @returns The answer.
   */
  door(path: string, body?: unknown): Promise<Response> {
    return fetch(`${this.base}${WORKERS_PATH}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${this.secret}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  /**
   * Opens the channel, says hello, and reads the channel until it closes.
   *
   * @param servers - The local servers it offers.
   * @param [runs] - The runs its hello says it holds. Left out, the hello doesn't say, as an older worker's.
   * @param [maxConcurrentRuns] - Its own limit, null for none. Left out, the hello doesn't say, as an older worker's.
   */
  async dialIn(servers: LocalServer[] = [LOCAL], runs?: string[], maxConcurrentRuns?: number | null): Promise<void> {
    const response = await fetch(`${this.base}${WORKERS_PATH}${WorkerDoor.Channel}`, {
      headers: { authorization: `Bearer ${this.secret}` },
      signal: this.channel.signal,
    });
    expect(response.status).toBe(HttpStatus.Ok);
    void this.read(response);
    const said = { host: HOST, version: '0.0.0-test', servers, runs, maxConcurrentRuns };
    const hello = await this.door(WorkerDoor.Hello, said);
    expect(hello.status).toBe(HttpStatus.Ok);
  }

  /** Drops the channel, as a worker that lost its network does. */
  hangUp(): void {
    this.channel.abort();
  }

  /**
   * Reads the channel's server-sent events.
   *
   * @param response - The channel.
   */
  private async read(response: Response): Promise<void> {
    const reader = response.body?.getReader();
    const decoder = new TextDecoder();
    let buffered = '';
    try {
      for (let read = await reader?.read(); read !== undefined && read.done === false; read = await reader?.read()) {
        buffered += decoder.decode(read.value, { stream: true });
        let end = buffered.indexOf('\n\n');
        while (end >= 0) {
          const block = buffered.slice(0, end);
          buffered = buffered.slice(end + 2);
          const data = block
            .split('\n')
            .find((line) => line.startsWith('data: '))
            ?.slice('data: '.length);
          if (data !== undefined) {
            this.hear(JSON.parse(data));
          }
          end = buffered.indexOf('\n\n');
        }
      }
    } catch {
      // Hung up.
    }
  }

  /**
   * Acts on one channel message.
   *
   * @param message - The message.
   */
  private hear(message: ChannelMessage): void {
    this.messages.push(message);
    if (message.type === ChannelMessageType.Assign) {
      this.assignments.push(message.assignment);
      this.cancels.set(message.assignment.runId, new AbortController());
      this.onAssign(message.assignment);
    } else if (message.type === ChannelMessageType.Cancel) {
      this.cancels.get(message.runId)?.abort(message.reason);
    }
  }

  /**
   * Posts a stretch's outcome.
   *
   * @param runId - The run.
   * @param outcome - How it ended.
   * @returns The answer.
   */
  finish(runId: string, outcome: RunOutcome): Promise<Response> {
    return this.door(runDoorPath(runId, WorkerDoor.Finish), outcome);
  }

  /**
   * Waits until the router has said something on the channel.
   *
   * @param type - What it says.
   * @returns The first such message.
   */
  async heard(type: ChannelMessage['type']): Promise<ChannelMessage> {
    await until(() => this.messages.some((message) => message.type === type), `a ${type} message`);
    const found = this.messages.find((message) => message.type === type);
    if (found === undefined) {
      throw new Error(`No ${type} message.`);
    }
    return found;
  }

  /**
   * Runs a stretch with agent-core's loop, every port a call to one of the run's doors.
   *
   * @param assignment - The stretch.
   */
  async run(assignment: RunAssignment): Promise<void> {
    const { runId } = assignment;
    const signal = this.cancels.get(runId)?.signal ?? new AbortController().signal;
    let posting = Promise.resolve();
    const ports: RunPorts = {
      modelFetch: async (input, init) => {
        const request = new Request(input, init);
        const path = `${runDoorPath(runId, WorkerDoor.Model)}${request.url.slice(MODELS_BASE_URL.length)}`;
        return this.door(path, request.method === 'GET' ? undefined : await request.json());
      },
      callRouterTool: async (server, tool, args, { call }) => {
        const response = await this.door(runDoorPath(runId, WorkerDoor.Tools), { server, tool, args, call });
        this.toolCallsHeard.push(call.name);
        const answer: RouterToolAnswer = await response.json();
        if (answer.ok === false) {
          throw new Error(answer.error);
        }
        return answer.text;
      },
      callLocalTool: async (server, tool, args, { call }) => {
        this.localCalls.push({ server, tool, args });
        if (this.localQuestion === undefined) {
          return `${server} says ${HOST}`;
        }
        const params = this.localQuestion;
        const response = await this.door(runDoorPath(runId, WorkerDoor.Elicit), { call, params });
        return `${server} heard ${JSON.stringify(await response.json())}`;
      },
      publish: (event: RunEventInput): RunEvent => {
        posting = posting.then(async () => {
          await this.door(runDoorPath(runId, WorkerDoor.Events), { events: [event] });
        });
        // The router numbers the event; the worker's loop never reads what this returns.
        return { runId, seq: 0, at: 0, text: '', name: '', ...event } as RunEvent;
      },
      signal,
    };
    const outcome = await executeRun(assignment, ports, createRuntime());
    await posting;
    await this.finish(runId, outcome);
  }
}

describe('the worker doors', () => {
  const h = useRunHarness();

  /**
   * Makes a worker and pins the harness's workspace to it.
   *
   * @param [name] - The worker's name.
   * @returns Its id and key.
   */
  const placeOnWorker = async (name = 'gpu-box'): Promise<{ id: string; secret: string }> => {
    const { workerId, secret } = await createWorkerWithKey(h.db, name);
    await h.db.insert(workspaceWorkers).values({ workspaceId: h.workspaceId, workerId, position: 0 });
    await h.snapshot.rebuild();
    return { id: workerId, secret };
  };

  /**
   * Starts the router with remote workers of its own.
   *
   * @param [overrides] - Worker settings that differ from `QUICK`.
   * @returns The router's address.
   */
  const startWithWorkers = async (overrides: Partial<WorkerSettings> = {}): Promise<string> => {
    // Short graces, so a run held by a worker that never finishes it ends quickly when the router stops.
    const remote = createRemoteWorkers(
      createWorkerRegistry(h.db),
      { ...QUICK, ...overrides },
      (workerId) => h.snapshot.current().workers.get(workerId)?.name ?? workerId,
    );
    const { base } = await h.startRouter({}, remote);
    return base;
  };

  /**
   * Asks for a completion whose answer the test doesn't read: the router's stopping may cut it.
   *
   * @param base - The router.
   * @param body - The request body.
   */
  const inBackground = (base: string, body: Record<string, unknown>): void => {
    h.complete(base, body).catch(() => {});
  };

  /**
   * Starts a run on a fake worker that holds it, so the test can call the run's doors itself.
   *
   * @param [overrides] - Worker settings that differ from `QUICK`.
   * @returns The worker, and the model door's chat completions address for the run.
   */
  const holdRun = async (
    overrides: Partial<WorkerSettings> = {},
  ): Promise<{ fake: FakeWorker; completions: string }> => {
    const worker = await placeOnWorker();
    const base = await startWithWorkers(overrides);
    const fake = new FakeWorker(base, worker.secret);
    fake.onAssign = () => {};
    await fake.dialIn();
    inBackground(base, { model: 'helper', messages: [QUESTION] });
    await fake.heard(ChannelMessageType.Assign);
    const runId = fake.assignments[0]?.runId ?? '';
    return { fake, completions: `${runDoorPath(runId, WorkerDoor.Model)}/chat/completions` };
  };

  /**
   * Reads a run's events through `/runs`.
   *
   * @param base - The router.
   * @param runId - The run.
   * @returns Its events.
   */
  const eventsOf = async (base: string, runId: string): Promise<RunEvent[]> => {
    const response = await h.get(`${base}/runs/${runId}/events`);
    return (await response.json()).events;
  };

  it('runs a run on its workspace worker, through the doors, with the router numbering its events', async () => {
    const worker = await placeOnWorker();
    const base = await startWithWorkers();
    const fake = new FakeWorker(base, worker.secret);
    await fake.dialIn();
    h.script = (body) => {
      const toolTurns = sentMessages(body).filter((message) => message.role === 'tool').length;
      if (toolTurns === 0) {
        return { call: { name: ECHO, args: { text: 'from the router' } } };
      }
      if (toolTurns === 1) {
        return { call: { name: LOCAL_TOOL, args: {} } };
      }
      return { content: `The box said: ${lastMessage(body).content}` };
    };

    const response = await h.complete(base, { model: 'helper', messages: [QUESTION] });

    expect(response.status).toBe(HttpStatus.Ok);
    const answer = await response.json();
    expect(answer.choices[0].message.content).toBe(`The box said: box says ${HOST}`);
    expect(sentToolNames(h.received[0])).toEqual(expect.arrayContaining([ECHO, LOCAL_TOOL]));
    expect(fake.localCalls).toEqual([{ server: 'box', tool: 'uname', args: {} }]);
    const [row] = await h.db.select().from(runs);
    expect(row).toMatchObject({ status: RunStatus.Completed, workerId: worker.id });
    // Its model calls went through the door, so the router saw the model they asked for, as an agent names it.
    expect(row?.model).toBe('fake/m1');
    const events = await eventsOf(base, row.id);
    expectInOrder(events);
    expect(events[0]).toMatchObject({ kind: RunEventKind.Notice, text: `Running on worker gpu-box (${HOST})` });
    const results = events.filter((event) => event.kind === RunEventKind.ToolResult);
    expect(results.map((event) => event.name)).toEqual([ECHO, LOCAL_TOOL]);
    expect(results.every((event) => event.ok === true)).toBe(true);
    expect(events.at(-1)).toMatchObject({ kind: RunEventKind.Done, ok: true });
  });

  it('records when the worker said hello, and holds it online with its local servers', async () => {
    const worker = await placeOnWorker();
    const base = await startWithWorkers();
    const registry = h.started[0]?.runs.workers.registry;
    expect(registry?.isOnline(worker.id)).toBe(false);
    expect(registry?.localServers(worker.id)).toEqual([]);

    await new FakeWorker(base, worker.secret).dialIn();

    expect(registry?.isOnline(worker.id)).toBe(true);
    expect(registry?.localServers(worker.id).map((server) => server.name)).toEqual([LOCAL.name]);
    const [row] = await h.db.select().from(workers).where(eq(workers.id, worker.id));
    expect(row).toMatchObject({ host: HOST, version: '0.0.0-test' });
    expect(row?.lastSeenAt).toBeInstanceOf(Date);
  });

  it('refuses a run whose worker is offline with 503 worker_offline, recording nothing', async () => {
    await placeOnWorker();
    const base = await startWithWorkers();

    const response = await h.complete(base, { model: 'helper', messages: [QUESTION] });

    expect(response.status).toBe(HttpStatus.ServiceUnavailable);
    expect((await response.json()).error.code).toBe('worker_offline');
    const [{ value }] = await h.db.select({ value: count() }).from(runs);
    expect(value).toBe(0);
  });

  it('refuses a run on a worker turned off with 503 worker_off, local included, until it is on again', async () => {
    const base = await startWithWorkers();
    await h.db.update(workers).set({ enabled: false }).where(eq(workers.name, 'local'));
    await h.snapshot.rebuild();

    const refused = await h.complete(base, { model: 'helper', messages: [QUESTION] });

    expect(refused.status).toBe(HttpStatus.ServiceUnavailable);
    const { error } = await refused.json();
    expect(error.code).toBe('worker_off');
    expect(error.message).toContain('local is turned off');
    const [{ value }] = await h.db.select({ value: count() }).from(runs);
    expect(value).toBe(0);

    await h.db.update(workers).set({ enabled: true }).where(eq(workers.name, 'local'));
    await h.snapshot.rebuild();
    expect((await h.complete(base, { model: 'helper', messages: [QUESTION] })).status).toBe(HttpStatus.Ok);
  });

  it("sends an unpinned workspace's run to the worker whose own loop offers its agent's model", async () => {
    const { workerId, secret } = await createWorkerWithKey(h.db, 'own-box');
    // `local` is given another provider only, so it doesn't offer the agent's model.
    const [local] = await h.db.select({ id: workers.id }).from(workers).where(eq(workers.name, 'local'));
    await h.db.insert(workerProviders).values({ workerId: local?.id ?? '', name: 'other' });
    await h.snapshot.rebuild();
    const base = await startWithWorkers();

    const offline = await h.complete(base, { model: 'helper', messages: [QUESTION] });
    expect(offline.status).toBe(HttpStatus.ServiceUnavailable);
    const { error } = await offline.json();
    // It hasn't said what it offers yet, so it may take any: it is refused as offline.
    expect(error.code).toBe('worker_offline');
    expect(error.message).toBe(
      `No worker can take a run on model "fake/m1". Of the workers, local doesn't offer it; own-box is offline.`,
    );

    const fake = new FakeWorker(base, secret);
    fake.onAssign = () => {};
    await fake.dialIn();
    const hello = {
      host: HOST,
      version: '0.0.0-test',
      servers: [],
      runs: [],
      models: [{ provider: 'fake', id: 'm1' }],
    };
    expect((await fake.door(WorkerDoor.Hello, hello)).status).toBe(HttpStatus.Ok);
    inBackground(base, { model: 'helper', messages: [QUESTION] });
    await fake.heard(ChannelMessageType.Assign);
    const [row] = await h.db.select({ workerId: runs.workerId }).from(runs);
    expect(row?.workerId).toBe(workerId);
  });

  it('refuses a run past the worker’s runs at once with 503 worker_busy', async () => {
    const worker = await placeOnWorker();
    const base = await startWithWorkers({ maxConcurrentRuns: 1 });
    const fake = new FakeWorker(base, worker.secret);
    fake.onAssign = () => {};
    await fake.dialIn();
    inBackground(base, { model: 'helper', messages: [QUESTION] });
    await fake.heard(ChannelMessageType.Assign);

    const response = await h.complete(base, { model: 'helper', messages: [QUESTION] });

    expect(response.status).toBe(HttpStatus.ServiceUnavailable);
    expect((await response.json()).error.code).toBe('worker_busy');
  });

  /**
   * Sets the limit a person set for a worker or a workspace, as the mutations do.
   *
   * @param limits - The worker's and the workspace's, each left alone when absent.
   */
  const setLimits = async (limits: { workerId?: string; worker?: number | null; workspace?: number | null }) => {
    if (limits.workerId !== undefined) {
      await h.db
        .update(workers)
        .set({ maxConcurrentRuns: limits.worker ?? null })
        .where(eq(workers.id, limits.workerId));
    }
    if (limits.workspace !== undefined) {
      await h.db
        .update(workspaces)
        .set({ maxConcurrentRuns: limits.workspace })
        .where(eq(workspaces.id, h.workspaceId));
    }
    await h.snapshot.rebuild();
  };

  /**
   * Asks for runs at once, and gathers the refusals.
   *
   * @param base - The router.
   * @param times - How many.
   * @returns The refusals' codes, as they come.
   */
  const askAtOnce = (base: string, times: number): string[] => {
    const refused: string[] = [];
    for (let asked = 0; asked < times; asked += 1) {
      h.complete(base, { model: 'helper', messages: [QUESTION] })
        .then(async (response) => {
          if (response.status === HttpStatus.ServiceUnavailable) {
            refused.push((await response.json()).error.code);
          }
        })
        .catch(() => {});
    }
    return refused;
  };

  it('holds a worker to the limit a person set for it, above the default', async () => {
    const worker = await placeOnWorker();
    await setLimits({ workerId: worker.id, worker: 2 });
    const base = await startWithWorkers({ maxConcurrentRuns: 8 });
    const fake = new FakeWorker(base, worker.secret);
    fake.onAssign = () => {};
    await fake.dialIn([LOCAL], [], null);

    const refused = askAtOnce(base, 3);

    await until(() => refused.length === 1 && fake.assignments.length === 2, 'two runs and one refusal');
    expect(refused).toEqual(['worker_busy']);
    expect(h.started.at(-1)?.runs.places.onWorker(worker.id)).toBe(2);
  });

  it("holds a worker to its own machine's limit where that is lower, and an older worker to 8", async () => {
    const worker = await placeOnWorker();
    const base = await startWithWorkers();
    const fake = new FakeWorker(base, worker.secret);
    fake.onAssign = () => {};
    await fake.dialIn([LOCAL], [], 1);

    const refused = askAtOnce(base, 2);

    await until(() => refused.length === 1 && fake.assignments.length === 1, 'one run and one refusal');
    expect(refused).toEqual(['worker_busy']);
    const registry = h.started.at(-1)?.runs.workers.registry;
    expect(registry?.ownRunLimit(worker.id)).toBe(1);
    await new FakeWorker(base, worker.secret).dialIn();
    expect(registry?.ownRunLimit(worker.id)).toBe(OLDER_WORKER_RUN_LIMIT);
  });

  it('refuses a run past its workspace limit with 503 workspace_busy, recording nothing, until it is raised', async () => {
    const worker = await placeOnWorker();
    await setLimits({ workspace: 1 });
    const base = await startWithWorkers();
    const fake = new FakeWorker(base, worker.secret);
    fake.onAssign = () => {};
    await fake.dialIn([LOCAL], [], null);

    const refused = askAtOnce(base, 3);

    await until(() => refused.length === 2 && fake.assignments.length === 1, 'one run and two refusals');
    expect(refused).toEqual(['workspace_busy', 'workspace_busy']);
    expect(await h.db.select({ value: count() }).from(runs)).toEqual([{ value: 1 }]);
    await setLimits({ workspace: null });
    askAtOnce(base, 1);
    await until(() => fake.assignments.length === 2, 'a run once the limit is lifted');
  });

  it('keeps a waiting run out of the count, and refuses its resume at the limit, leaving it waiting', async () => {
    const worker = await placeOnWorker();
    await setLimits({ workspace: 1 });
    const base = await startWithWorkers();
    const fake = new FakeWorker(base, worker.secret);
    await fake.dialIn([LOCAL], [], null);
    const tool = { type: 'function', function: { name: 'ask', parameters: { type: 'object', properties: {} } } };
    h.script = (body) =>
      lastMessage(body).role === 'tool' ? { content: 'thanks' } : { call: { name: 'ask', args: {} } };
    const first = await (await h.complete(base, { model: 'helper', messages: [QUESTION], tools: [tool] })).json();
    const [call] = first.choices[0].message.tool_calls;
    const answer = {
      model: 'helper',
      tools: [tool],
      messages: [QUESTION, first.choices[0].message, { role: 'tool', tool_call_id: call.id, content: 'an answer' }],
    };
    const [waiting] = await h.db.select().from(runs);
    fake.onAssign = () => {};
    inBackground(base, { model: 'helper', messages: [QUESTION] });
    await until(() => fake.assignments.length === 2, 'another run');

    const refused = await h.complete(base, answer);

    expect((await refused.json()).error.code).toBe('workspace_busy');
    expect(await h.runReaches(waiting?.id ?? '', RunStatus.Waiting)).toBeDefined();
    fake.onAssign = (assignment) => void fake.run(assignment);
    await fetch(`${base}/runs/${fake.assignments[1]?.runId}/cancel`, {
      method: 'POST',
      headers: { authorization: `Bearer ${h.keySecret}` },
    });
    await until(() => h.started.at(-1)?.runs.places.inWorkspace(h.workspaceId) === 0, 'the cancelled run to end');
    expect((await (await h.complete(base, answer)).json()).choices[0].message.content).toBe('thanks');
  });

  it("answers a worker's door for another worker's run, or none, with 404", async () => {
    const busy = await placeOnWorker('worker-b');
    const other = await createWorkerWithKey(h.db, 'worker-a');
    await h.snapshot.rebuild();
    const base = await startWithWorkers();
    const b = new FakeWorker(base, busy.secret);
    b.onAssign = () => {};
    await b.dialIn();
    inBackground(base, { model: 'helper', messages: [QUESTION] });
    await b.heard(ChannelMessageType.Assign);
    const [assignment] = b.assignments;
    const a = new FakeWorker(base, other.secret);

    const wrongWorker = await a.door(runDoorPath(assignment.runId, WorkerDoor.Events), { events: [] });
    const noRun = await b.door(runDoorPath(crypto.randomUUID(), WorkerDoor.Events), { events: [] });
    const ownRun = await b.door(runDoorPath(assignment.runId, WorkerDoor.Events), { events: [] });

    expect(wrongWorker.status).toBe(HttpStatus.NotFound);
    expect(await wrongWorker.json()).toMatchObject({ code: RUN_NOT_FOUND });
    expect(noRun.status).toBe(HttpStatus.NotFound);
    expect(ownRun.status).toBe(HttpStatus.Ok);
  });

  it("passes the model's answer back with its retry and rate-limit headers, and no other of the provider's", async () => {
    const { fake, completions } = await holdRun();
    h.script = () => ({
      content: 'from the model',
      headers: { 'retry-after': '7', 'x-ratelimit-remaining-tokens': '42', 'x-provider-trace': 'kept back' },
    });

    const response = await fake.door(completions, { model: 'fake/m1', messages: [QUESTION] });

    expect(response.status).toBe(HttpStatus.Ok);
    expect(response.headers.get('retry-after')).toBe('7');
    expect(response.headers.get('x-ratelimit-remaining-tokens')).toBe('42');
    expect(response.headers.get('x-provider-trace')).toBeNull();
    expect(await response.text()).toContain('"finish_reason":"stop"');
    expect(h.received.at(-1)).toMatchObject({ model: 'm1', messages: [QUESTION] });
  });

  it("takes a model call over the other doors' limit, and refuses one over its own with 413", async () => {
    const { fake, completions } = await holdRun({ bodyLimit: '1kb', modelBodyLimit: '4kb' });
    h.script = () => ({ content: 'ok' });
    const call = (characters: number) => ({
      model: 'fake/m1',
      messages: [{ role: 'user', content: 'x'.repeat(characters) }],
    });

    const taken = await fake.door(completions, call(2000));
    const refused = await fake.door(completions, call(8000));

    expect(taken.status).toBe(HttpStatus.Ok);
    expect(refused.status).toBe(HttpStatus.PayloadTooLarge);
    expect((await refused.json()).error).toBe("The model call's body is over 4kb.");
  });

  it("puts a worker's own server's question to the /v1 app, and its answer back, refusing a call not local", async () => {
    const worker = await placeOnWorker();
    const base = await startWithWorkers();
    const fake = new FakeWorker(base, worker.secret);
    fake.localQuestion = {
      message: 'Which box?',
      requestedSchema: { type: 'object', properties: { box: { type: 'string' } } },
    };
    await fake.dialIn();
    h.script = (body) => {
      const last = lastMessage(body);
      return last.role === 'tool'
        ? { content: `The box said: ${last.content}` }
        : { call: { name: LOCAL_TOOL, args: {} } };
    };
    const body = { model: 'helper', messages: [QUESTION], agent_core: { progress: true } };

    const first = await (await h.complete(base, body)).json();
    const [call] = first.choices[0].message.tool_calls;
    expect(call.function.name).toBe(ELICIT_TOOL);
    expect(JSON.parse(call.function.arguments).message).toBe('Which box?');
    const [assignment] = fake.assignments;
    const notLocal = await fake.door(runDoorPath(assignment.runId, WorkerDoor.Elicit), {
      call: { id: 'x', name: ECHO },
      params: { message: 'Not mine to ask' },
    });
    expect(notLocal.status).toBe(HttpStatus.BadRequest);

    const accepted = JSON.stringify({ action: 'accept', content: { box: 'gpu' } });
    const reply = { role: 'tool', tool_call_id: call.id, content: accepted };
    const second = await h.complete(base, { ...body, messages: [QUESTION, first.choices[0].message, reply] });
    const answer = await second.json();
    expect(answer.choices[0].message.content).toBe(`The box said: box heard ${accepted}`);
  });

  it("declines a worker's own server's question for an app that can't answer", async () => {
    const worker = await placeOnWorker();
    const base = await startWithWorkers();
    const fake = new FakeWorker(base, worker.secret);
    fake.localQuestion = { message: 'Which box?', requestedSchema: { type: 'object', properties: {} } };
    await fake.dialIn();
    h.script = (body) => {
      const last = lastMessage(body);
      return last.role === 'tool' ? { content: last.content } : { call: { name: LOCAL_TOOL, args: {} } };
    };

    const answer = await (await h.complete(base, { model: 'helper', messages: [QUESTION] })).json();

    expect(answer.choices[0].message.content).toBe('box heard {"action":"decline"}');
  });

  it("sends a router tool's answer headers at once, while the tool still waits on a person", async () => {
    const worker = await placeOnWorker();
    const base = await startWithWorkers();
    const fake = new FakeWorker(base, worker.secret);
    await fake.dialIn();
    const ask = 'fix_ture__ask';
    h.script = (body) => {
      const last = lastMessage(body);
      return last.role === 'tool' ? { content: last.content } : { call: { name: ask, args: {} } };
    };
    const body = { model: 'helper', messages: [QUESTION], agent_core: { progress: true } };

    const first = await (await h.complete(base, body)).json();
    const [call] = first.choices[0].message.tool_calls;
    await until(() => fake.toolCallsHeard.includes(ask), "the tool door's headers");

    const reply = { role: 'tool', tool_call_id: call.id, content: JSON.stringify({ action: 'decline' }) };
    const second = await h.complete(base, { ...body, messages: [QUESTION, first.choices[0].message, reply] });
    expect((await second.json()).choices[0].message.content).toBe('decline');
  });

  it('refuses a workspace key on the worker doors with 401', async () => {
    const base = await startWithWorkers();

    const response = await h.get(`${base}${WORKERS_PATH}${WorkerDoor.Channel}`);

    expect(response.status).toBe(HttpStatus.Unauthorized);
    expect(await response.json()).toMatchObject({ code: ErrorCode.Unauthenticated });
  });

  it('sends a cancel down the channel, and ends the run with what the worker finishes', async () => {
    const worker = await placeOnWorker();
    const base = await startWithWorkers({ cancelGraceMs: 5_000 });
    const fake = new FakeWorker(base, worker.secret);
    fake.onAssign = () => {};
    await fake.dialIn();
    const answer = h.complete(base, { model: 'helper', messages: [QUESTION] });
    await fake.heard(ChannelMessageType.Assign);
    const [assignment] = fake.assignments;

    // Answered once the run has ended, so not awaited until the worker has finished it.
    const cancelling = fetch(`${base}/runs/${assignment.runId}/cancel`, {
      method: 'POST',
      headers: { authorization: `Bearer ${h.keySecret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'enough' }),
    });
    expect(await fake.heard(ChannelMessageType.Cancel)).toEqual({
      type: ChannelMessageType.Cancel,
      runId: assignment.runId,
      reason: 'enough',
    });
    const finished = await fake.finish(assignment.runId, { ok: false, error: 'stopped', usage: undefined });

    expect(finished.status).toBe(HttpStatus.Ok);
    expect((await cancelling).status).toBe(HttpStatus.Ok);
    expect((await answer).status).toBe(HttpStatus.Conflict);
    const row = await h.runReaches(assignment.runId, RunStatus.Cancelled);
    expect(row.error).toBe('enough');
  });

  it('fails the runs of a worker whose channel drops and stays away past the grace', async () => {
    const worker = await placeOnWorker();
    const base = await startWithWorkers();
    const fake = new FakeWorker(base, worker.secret);
    fake.onAssign = () => {};
    await fake.dialIn();
    const answer = h.complete(base, { model: 'helper', messages: [QUESTION] });
    await fake.heard(ChannelMessageType.Assign);
    const [assignment] = fake.assignments;

    fake.hangUp();

    expect((await answer).status).toBe(HttpStatus.InternalServerError);
    const row = await h.runReaches(assignment.runId, RunStatus.Failed);
    expect(row.error).toBe(wentAway('gpu-box'));
  });

  it('fails at once the runs a worker that dials in again no longer holds', async () => {
    const worker = await placeOnWorker();
    const base = await startWithWorkers({ reconnectGraceMs: 60_000 });
    const before = new FakeWorker(base, worker.secret);
    before.onAssign = () => {};
    await before.dialIn();
    const answer = h.complete(base, { model: 'helper', messages: [QUESTION] });
    await before.heard(ChannelMessageType.Assign);
    const [assignment] = before.assignments;

    before.hangUp();
    // A worker that restarted: a new process, holding nothing, well inside the grace.
    await new FakeWorker(base, worker.secret).dialIn([LOCAL], []);

    expect((await answer).status).toBe(HttpStatus.InternalServerError);
    const row = await h.runReaches(assignment.runId, RunStatus.Failed);
    expect(row.error).toBe(restartedWithout('gpu-box'));
    const record = await fetch(`${base}/runs/${assignment.runId}`, {
      headers: { authorization: `Bearer ${h.keySecret}` },
    });
    expect(await record.json()).toMatchObject({ worker: 'gpu-box', error: restartedWithout('gpu-box') });
  });

  it('keeps the runs a worker that dials in again says it holds, and those an older worker says nothing of', async () => {
    const worker = await placeOnWorker();
    const base = await startWithWorkers({ reconnectGraceMs: 60_000 });
    const first = new FakeWorker(base, worker.secret);
    first.onAssign = () => {};
    await first.dialIn();
    const answer = h.complete(base, { model: 'helper', messages: [QUESTION] });
    await first.heard(ChannelMessageType.Assign);
    const [assignment] = first.assignments;

    first.hangUp();
    const holding = new FakeWorker(base, worker.secret);
    await holding.dialIn([LOCAL], [assignment.runId]);
    holding.hangUp();
    const older = new FakeWorker(base, worker.secret);
    await older.dialIn();
    const finished = await older.finish(assignment.runId, {
      ok: false,
      error: 'finished by the worker',
      usage: undefined,
    });

    // Ended by the worker's own finish, so the router kept the run until then.
    expect(finished.status).toBe(HttpStatus.Ok);
    expect((await answer).status).toBe(HttpStatus.InternalServerError);
    const row = await h.runReaches(assignment.runId, RunStatus.Failed);
    expect(row.error).toBe('finished by the worker');
  });

  it('records the models a worker whose own loop calls its model offers, and the model a run of its used', async () => {
    const worker = await placeOnWorker();
    const base = await startWithWorkers();
    const fake = new FakeWorker(base, worker.secret);
    fake.onAssign = () => {};
    await fake.dialIn([LOCAL], []);
    // It offers the agent's model, so it takes the agent's runs.
    const models = [
      { provider: 'fake', id: 'm1' },
      { provider: 'own', id: 'model-a' },
    ];
    const said = { host: HOST, version: '0.0.0-test', servers: [], runs: [], models };
    expect((await fake.door(WorkerDoor.Hello, said)).status).toBe(HttpStatus.Ok);
    const [seen] = await h.db.select().from(workers).where(eq(workers.id, worker.id));
    expect(seen?.models).toEqual(['fake/m1', 'own/model-a']);
    expect(h.snapshot.current().workers.get(worker.id)?.models).toEqual(['fake/m1', 'own/model-a']);

    const answer = h.complete(base, { model: 'helper', messages: [QUESTION] });
    await fake.heard(ChannelMessageType.Assign);
    const [assignment] = fake.assignments;
    const finished = await fake.finish(assignment.runId, {
      ok: false,
      error: 'finished by the worker',
      usage: undefined,
      model: 'own/model-b',
    });

    expect(finished.status).toBe(HttpStatus.Ok);
    expect((await answer).status).toBe(HttpStatus.InternalServerError);
    const row = await h.runReaches(assignment.runId, RunStatus.Failed);
    expect(row.model).toBe('own/model-b');
    expect(h.received).toHaveLength(0);

    // A hello that no longer says models clears them.
    expect((await fake.door(WorkerDoor.Hello, { ...said, models: undefined })).status).toBe(HttpStatus.Ok);
    const [after] = await h.db.select().from(workers).where(eq(workers.id, worker.id));
    expect(after?.models).toEqual([]);
  });

  it('keeps a run sent on the channel the hello comes on, which the worker may not have read yet', async () => {
    const worker = await placeOnWorker();
    const base = await startWithWorkers();
    const fake = new FakeWorker(base, worker.secret);
    fake.onAssign = () => {};
    await fake.dialIn([LOCAL], []);
    const answer = h.complete(base, { model: 'helper', messages: [QUESTION] });
    await fake.heard(ChannelMessageType.Assign);
    const [assignment] = fake.assignments;

    // Its tools changed, and it says hello again before it has taken the run.
    expect(
      (await fake.door(WorkerDoor.Hello, { host: HOST, version: '0.0.0-test', servers: [], runs: [] })).status,
    ).toBe(HttpStatus.Ok);
    const finished = await fake.finish(assignment.runId, {
      ok: false,
      error: 'finished by the worker',
      usage: undefined,
    });

    // Ended by the worker's own finish, so the router kept the run until then.
    expect(finished.status).toBe(HttpStatus.Ok);
    expect((await answer).status).toBe(HttpStatus.InternalServerError);
    const row = await h.runReaches(assignment.runId, RunStatus.Failed);
    expect(row.error).toBe('finished by the worker');
  });

  it('never forwards the worker key to the models', async () => {
    const worker = await placeOnWorker();
    const base = await startWithWorkers();
    await new FakeWorker(base, worker.secret).dialIn();
    h.script = () => ({ content: 'hi' });

    const response = await h.complete(base, { model: 'helper', messages: [QUESTION] });

    expect(response.status).toBe(HttpStatus.Ok);
    expect(h.receivedHeaders.length).toBeGreaterThan(0);
    for (const [index, headers] of h.receivedHeaders.entries()) {
      expect(JSON.stringify(headers)).not.toContain(worker.secret);
      expect(JSON.stringify(h.received[index])).not.toContain(worker.secret);
    }
  });

  it("sends a worker none of the host's server secrets in an assignment", async () => {
    const worker = await placeOnWorker();
    const serverSecret = 'planted-server-secret';
    const server = h.host.servers.get(SERVER);
    if (server !== undefined) {
      server.env = { TOKEN: serverSecret };
    }
    await h.snapshot.rebuild();
    const base = await startWithWorkers();
    const fake = new FakeWorker(base, worker.secret);
    fake.onAssign = () => {};
    await fake.dialIn();

    inBackground(base, { model: 'helper', messages: [QUESTION] });
    const assign = await fake.heard(ChannelMessageType.Assign);

    const said = JSON.stringify(assign);
    expect(said).not.toContain(serverSecret);
    expect(said).not.toContain(h.keySecret);
  });

  it("leaves out a worker's server whose name the router's server has, or that breaks the name rule", async () => {
    const worker = await placeOnWorker();
    const base = await startWithWorkers();
    const fake = new FakeWorker(base, worker.secret);
    fake.onAssign = () => {};
    const clash: LocalServer = { name: SERVER, tools: LOCAL.tools };
    const badName: LocalServer = { name: 'Bad Name', tools: LOCAL.tools };
    await fake.dialIn([LOCAL, clash, badName]);

    inBackground(base, { model: 'helper', messages: [QUESTION] });
    await fake.heard(ChannelMessageType.Assign);

    const [assignment] = fake.assignments;
    expect(Object.values(assignment.targets).filter((target) => target.origin === 'local')).toEqual([
      { origin: 'local', server: 'box', tool: 'uname' },
    ]);
    const notices = (await eventsOf(base, assignment.runId)).map((event) => event.text);
    expect(notices).toEqual(
      expect.arrayContaining([
        expect.stringContaining(`"${SERVER}" is left out`),
        expect.stringContaining('"Bad Name" is left out'),
      ]),
    );
  });

  it("narrows a worker's servers by agent_core.servers too", async () => {
    const worker = await placeOnWorker();
    const base = await startWithWorkers();
    const fake = new FakeWorker(base, worker.secret);
    fake.onAssign = () => {};
    await fake.dialIn();

    inBackground(base, { model: 'helper', messages: [QUESTION], agent_core: { servers: [SERVER] } });
    await fake.heard(ChannelMessageType.Assign);

    const [assignment] = fake.assignments;
    expect(Object.keys(assignment.targets)).toContain(ECHO);
    expect(Object.keys(assignment.targets)).not.toContain(LOCAL_TOOL);
  });
});
