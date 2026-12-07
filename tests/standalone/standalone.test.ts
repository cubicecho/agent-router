import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMcpHttpHandler, createMcpServer } from '@cubicecho/mcp-host';
import { sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { hashJoinSecret, joinCode } from '../../server/core/join.ts';
import { AGENT_DEPTH_META_KEY } from '../../server/core/wire.ts';
import { createStandaloneApp, type StandaloneApp } from '../../server/standalone/app.ts';
import { STANDALONE_MIGRATIONS } from '../../server/standalone/tables.ts';
import { runWorkerProgram } from '../../worker/program.ts';
import { joinSecretPath, readSavedKey } from '../../worker/saved.ts';
import { type RunningWorker, startWorker } from '../../worker/worker.ts';
import { type Reply, sse } from '../fake-host.ts';
import { closeTestDb, createTestDb, portOf, type TestDb } from '../helpers.ts';

// agent-router on its own, over HTTP, as `npm start` serves it: a person sets an agent, a workspace, its key and a
// worker up through /graphql; an app runs the agent on /v1 and reads the run on /runs; then the same agent runs on a
// remote worker, the worker program in process, calling a tool on one of its own local servers. Between the two, the
// workspace is linked to a fake mcp-router, whose tools the router lists and calls for the run.

/** The admin token the app is started with. */
const ADMIN_TOKEN = 'test-admin-token';
/** The fake provider's key, which only the provider may see. */
const PROVIDER_KEY = 'sk-provider';
/** Where the router says workers and apps reach it. */
const PUBLIC_URL = 'http://agent-router.lan:3100';
/** What the providers' keys are encrypted with. */
const SECRET_KEY = 'test-secret-key-0123456789';
/** The stdio fixture, as the worker's own local server. */
const FIXTURE = fileURLToPath(new URL('../tools/fixtures/stdio-server.ts', import.meta.url));
/** The fixture's echo tool, as the model calls it on the worker. */
const ECHO = 'fixture__echo';
/** The fake mcp-router's key. */
const MCP_KEY = 'mcp-key';
/** The fake mcp-router's echo tool, as it merges it: on its server `tools`. */
const ROUTER_ECHO = 'tools__echo';
/** Starting the worker spawns the stdio fixture, which takes seconds from a checkout on a network share. */
const WORKER_TEST_MS = 120_000;
/** Setting up builds a database, its migrations and the schema, which a loaded machine takes a while over. */
const SETUP_MS = 180_000;
/** Fast worker settings, so no test waits on a real heartbeat or retry. */
const FAST = { eventFlushMs: 10, reconnectMinMs: 20, reconnectMaxMs: 50, sendRetryMs: 10, stopDeadlineMs: 2_000 };

/** What the fake provider was sent. */
interface ProviderCall {
  path: string;
  authorization: string | undefined;
  body: Record<string, unknown>;
}

/** A tool message in a chat request, as the model would read its result. */
interface ChatMessage {
  role: string;
  content?: unknown;
}

let db: TestDb | undefined;
let standalone: StandaloneApp | undefined;
let app: Server | undefined;
let provider: Server;
let base: string;
const received: ProviderCall[] = [];
/** Empty until the setup makes it. */
let workRoot = '';
let worker: RunningWorker | undefined;
/** The fake mcp-router, which merges its servers' tools as `<server>__<tool>`. */
let mcpRouter: Server;
let mcpUrl = '';
/** Whether the fake mcp-router has its `extra` server too. */
let hasExtraServer = false;
/** The tool calls the fake mcp-router answered, with their `_meta`. */
const mcpCalls: { name: string; meta: Record<string, unknown> | undefined }[] = [];

/**
 * Reads a request's whole body.
 *
 * @param request - The request.
 * @returns Its text.
 */
async function bodyOf(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Decides the fake model's answer: echo through the worker's tool when it is offered and not yet called, then say
 * what came back; otherwise, hello.
 *
 * @param body - The chat request.
 * @returns The answer.
 */
function script(body: Record<string, unknown>): Reply {
  const messages = (body.messages ?? []) as ChatMessage[];
  const toolResult = messages.find((message) => message.role === 'tool');
  if (toolResult !== undefined) {
    return { content: `the tool said ${JSON.stringify(toolResult.content)}` };
  }
  const tools = (body.tools ?? []) as { function?: { name?: string } }[];
  if (tools.some((tool) => tool.function?.name === ROUTER_ECHO)) {
    return { call: { name: ROUTER_ECHO, args: { text: 'from mcp-router' } } };
  }
  if (tools.some((tool) => tool.function?.name === ECHO)) {
    return { call: { name: ECHO, args: { text: 'from the worker' } } };
  }
  return { content: 'hello' };
}

/**
 * Runs a GraphQL operation as the admin, and fails on any error.
 *
 * @param query - The operation.
 * @param [variables] - Its variables.
 * @returns Its data.
 */
// biome-ignore lint/suspicious/noExplicitAny: each test reads the fields its own operation asked for
async function asAdmin(query: string, variables: Record<string, unknown> = {}): Promise<any> {
  const response = await fetch(`${base}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN_TOKEN}` },
    body: JSON.stringify({ query, variables }),
  });
  const result = (await response.json()) as { data?: unknown; errors?: { message: string }[] };
  if (result.errors !== undefined) {
    throw new Error(result.errors.map(({ message }) => message).join('\n'));
  }
  return result.data;
}

/**
 * Asks the agent something on /v1 with the workspace key.
 *
 * @param key - The workspace key.
 * @param [extra] - More request fields, such as `stream`.
 * @returns The response.
 */
function ask(key: string, extra: Record<string, unknown> = {}): Promise<Response> {
  return fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: 'helper', messages: [{ role: 'user', content: 'hi' }], ...extra }),
  });
}

/**
 * Reads one run's record with the workspace key.
 *
 * @param key - The workspace key.
 * @param runId - The run.
 * @returns The record.
 */
async function runRecord(key: string, runId: string): Promise<Record<string, unknown>> {
  const response = await fetch(`${base}/runs/${runId}`, { headers: { authorization: `Bearer ${key}` } });
  expect(response.status).toBe(200);
  return (await response.json()) as Record<string, unknown>;
}

beforeAll(async () => {
  provider = createServer(async (request, response) => {
    const text = request.method === 'POST' ? await bodyOf(request) : '{}';
    const body = JSON.parse(text) as Record<string, unknown>;
    const path = (request.url ?? '').replace(/^\/v1/, '');
    received.push({ path, authorization: request.headers.authorization, body });
    if (path === '/models') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ object: 'list', data: [{ id: 'm1', context_length: 8_192 }] }));
      return;
    }
    response.setHeader('content-type', 'text/event-stream');
    response.end(sse(script(body)));
  });
  await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));

  const mcpHandler = createMcpHttpHandler(
    createMcpServer({
      name: 'mcp-router',
      version: '1.0.0',
      register: (server) => {
        server.registerTool(
          ROUTER_ECHO,
          { description: 'Answers with its text.', inputSchema: z.object({ text: z.string() }) },
          (args, ctx) => {
            mcpCalls.push({ name: ROUTER_ECHO, meta: ctx.mcpReq._meta });
            return { content: [{ type: 'text', text: args.text }] };
          },
        );
        server.registerTool('web__fetch', { description: 'Fetches nothing.' }, () => ({ content: [] }));
        // Neither names a server agent-router can: both are left out.
        server.registerTool('unprefixed', { description: 'No server.' }, () => ({ content: [] }));
        server.registerTool('Bad__name', { description: 'A server name out of rule.' }, () => ({ content: [] }));
        if (hasExtraServer) {
          server.registerTool('extra__ping', { description: 'Pings.' }, () => ({ content: [] }));
        }
      },
    }),
  );
  mcpRouter = createServer((request, response) => {
    if (request.headers.authorization !== `Bearer ${MCP_KEY}`) {
      response.statusCode = 401;
      response.end();
      return;
    }
    void mcpHandler(request, response);
  });
  await new Promise<void>((resolve) => mcpRouter.listen(0, '127.0.0.1', resolve));
  mcpUrl = `http://127.0.0.1:${portOf(mcpRouter)}/mcp/w/agents`;

  db = await createTestDb();
  await migrate(db, STANDALONE_MIGRATIONS);
  standalone = await createStandaloneApp({
    db,
    config: {
      secretKey: SECRET_KEY,
      secureLocalNet: false,
      adminToken: ADMIN_TOKEN,
      isProduction: false,
      publicUrl: PUBLIC_URL,
    },
    log: () => undefined,
  });
  const listening = standalone.app.listen(0, '127.0.0.1');
  app = listening;
  await new Promise<void>((resolve) => listening.once('listening', resolve));
  base = `http://127.0.0.1:${portOf(listening)}`;
  workRoot = await mkdtemp(join(tmpdir(), 'agent-router-standalone-'));
}, SETUP_MS);

afterAll(async () => {
  await worker?.stop();
  await standalone?.router.runs.stop();
  await standalone?.mcp.close();
  mcpRouter?.closeAllConnections();
  await new Promise((resolve) => (mcpRouter === undefined ? resolve(undefined) : mcpRouter.close(resolve)));
  app?.closeAllConnections();
  await new Promise((resolve) => (app === undefined ? resolve(undefined) : app.close(resolve)));
  await new Promise((resolve) => provider.close(resolve));
  if (db !== undefined) {
    await closeTestDb(db);
  }
  if (workRoot !== '') {
    await rm(workRoot, { recursive: true, force: true });
  }
}, SETUP_MS);

describe('agent-router on its own', () => {
  let workspaceId: string;
  let workspaceAgentId: string;
  let key: string;

  it('answers /healthz', async () => {
    const response = await fetch(`${base}/healthz`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true });
  });

  it('refuses /graphql to a request with no admin token', async () => {
    for (const headers of [{}, { authorization: 'Bearer wrong-token' }] as Record<string, string>[]) {
      for (const query of ['{ agents { id } }', '{ providers { name } }', '{ publicUrl }']) {
        const response = await fetch(`${base}/graphql`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify({ query }),
        });
        const result = (await response.json()) as { errors?: { extensions?: { code?: string } }[] };
        expect(result.errors?.[0]?.extensions?.code).toBe('UNAUTHENTICATED');
      }
    }
  });

  it('sets a provider up through /graphql, keeping its key encrypted and unserved', async () => {
    const { setProvider } = await asAdmin(
      'mutation ($baseUrl: String!, $apiKey: String) { setProvider(name: "fake", baseUrl: $baseUrl, apiKey: $apiKey) { name baseUrl apiKeySet } }',
      { baseUrl: `http://127.0.0.1:${portOf(provider)}/v1`, apiKey: PROVIDER_KEY },
    );
    expect(setProvider).toEqual({ name: 'fake', baseUrl: expect.stringContaining('/v1'), apiKeySet: true });
    const { providers } = await asAdmin('{ providers { name models { id ref contextLength } } }');
    expect(providers).toEqual([{ name: 'fake', models: [{ id: 'm1', ref: 'fake/m1', contextLength: 8_192 }] }]);
    const stored = await db?.execute<{ api_key_sealed: string }>(sql`select api_key_sealed from standalone_providers`);
    const sealed = stored?.rows[0]?.api_key_sealed ?? '';
    expect(sealed).toMatch(/^v1:/);
    expect(sealed).not.toContain(PROVIDER_KEY);
    expect(standalone?.router.snapshot.current().providers.has('fake')).toBe(true);
  });

  it('refuses a bad provider, and keeps the key when one is left out', async () => {
    await expect(asAdmin('mutation { setProvider(name: "bad", baseUrl: "not a url") { id } }')).rejects.toThrow(
      'absolute URL',
    );
    const { setProvider } = await asAdmin(
      'mutation ($baseUrl: String!) { setProvider(name: "fake", baseUrl: $baseUrl) { apiKeySet } }',
      { baseUrl: `http://127.0.0.1:${portOf(provider)}/v1` },
    );
    expect(setProvider.apiKeySet).toBe(true);
    const { providers } = await asAdmin('{ providers { name } }');
    expect(providers).toEqual([{ name: 'fake' }]);
  });

  it('adds and removes a provider, which the snapshot follows', async () => {
    await asAdmin('mutation { setProvider(name: "spare", baseUrl: "http://127.0.0.1:1/v1", apiKey: "") { id } }');
    expect(standalone?.router.snapshot.current().providers.has('spare')).toBe(true);
    const { deleteProvider } = await asAdmin('mutation { deleteProvider(name: "spare") }');
    expect(deleteProvider).toBe(true);
    expect(standalone?.router.snapshot.current().providers.has('spare')).toBe(false);
  });

  it('pages and sorts the providers as the generated lists do', async () => {
    for (const name of ['alpha', 'zulu']) {
      await asAdmin('mutation ($name: String!) { setProvider(name: $name, baseUrl: "http://127.0.0.1:1/v1") { id } }', {
        name,
      });
    }
    try {
      const names = async (args: string) =>
        (await asAdmin(`{ providers${args} { name } }`)).providers.map(({ name }: { name: string }) => name);
      expect(await names('')).toEqual(['alpha', 'fake', 'zulu']);
      expect(await names('(orderBy: { name: { direction: desc, priority: 1 } })')).toEqual(['zulu', 'fake', 'alpha']);
      // `fake` was created first, so it leads; the other two follow by name.
      expect(await names('(orderBy: { createdAt: { direction: asc, priority: 1 } })')).toEqual([
        'fake',
        'alpha',
        'zulu',
      ]);
      expect(await names('(limit: 1, offset: 1)')).toEqual(['fake']);
      await expect(names('(limit: 501)')).rejects.toThrow("'limit' of 501 exceeds the maximum of 500.");
      await expect(names('(offset: -1)')).rejects.toThrow("'offset' must not be negative.");
    } finally {
      for (const name of ['alpha', 'zulu']) {
        await asAdmin('mutation ($name: String!) { deleteProvider(name: $name) }', { name });
      }
    }
  });

  it('serves the address workers and apps reach it at', async () => {
    expect(await asAdmin('{ publicUrl }')).toEqual({ publicUrl: PUBLIC_URL });
  });

  it('sets an agent, a workspace and its key up through /graphql', async () => {
    const { createAgent } = await asAdmin('mutation ($document: JSON!) { createAgent(document: $document) { id } }', {
      document: {
        spec: 'cubicecho.agent/2',
        id: 'helper',
        name: 'Helper',
        model: { model: 'fake/m1' },
        prompt: [{ role: 'system', name: 'identity', content: 'You help.' }],
      },
    });
    const { createWorkspace } = await asAdmin(
      'mutation { createWorkspace(values: { slug: "app", name: "App" }) { id } }',
    );
    workspaceId = createWorkspace.id;
    const { createWorkspaceAgent } = await asAdmin(
      'mutation ($v: CreateWorkspaceAgentInput!) { createWorkspaceAgent(values: $v) { id } }',
      { v: { workspaceId, agentId: createAgent.id } },
    );
    workspaceAgentId = createWorkspaceAgent.id;
    const { createWorkspaceKey } = await asAdmin(
      'mutation ($workspaceId: UUID!) { createWorkspaceKey(workspaceId: $workspaceId, name: "app") { secret } }',
      { workspaceId },
    );
    key = createWorkspaceKey.secret;
    expect(key.startsWith('air_')).toBe(true);
  });

  it("lists the agent on /v1/models, with its provider's context length", async () => {
    const response = await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer ${key}` } });
    const listing = (await response.json()) as { data: { id: string; context_length?: number }[] };
    expect(listing.data).toEqual([expect.objectContaining({ id: 'helper', context_length: 8_192 })]);
  });

  it('runs the agent on /v1, sending the provider its own key and model id', async () => {
    const response = await ask(key);
    expect(response.status).toBe(200);
    const answer = (await response.json()) as { choices: { message: { content: string } }[] };
    expect(answer.choices[0]?.message.content).toBe('hello');
    const call = received.findLast((each) => each.path === '/chat/completions');
    expect(call).toMatchObject({ authorization: `Bearer ${PROVIDER_KEY}`, body: { model: 'm1' } });
    const runId = response.headers.get('x-run-id') ?? '';
    expect(await runRecord(key, runId)).toMatchObject({
      id: runId,
      agent: 'helper',
      workspace: 'app',
      worker: 'local',
      status: 'completed',
    });
  });

  it('streams the answer', async () => {
    const response = await ask(key, { stream: true });
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const text = await response.text();
    const content = text
      .split('\n')
      .filter((line) => line.startsWith('data: {'))
      .map((line) => JSON.parse(line.slice('data: '.length)) as { choices: { delta?: { content?: string } }[] })
      .map((chunk) => chunk.choices[0]?.delta?.content ?? '')
      .join('');
    expect(content).toBe('hello');
    expect(text).toContain('data: [DONE]');
    const runId = response.headers.get('x-run-id') ?? '';
    await vi.waitFor(async () => expect(await runRecord(key, runId)).toMatchObject({ status: 'completed' }));
  });

  /** What `Workspace.mcp` and the link's mutations select. */
  const LINK = '{ url keySet servers { id name } listedAt }';

  it("refuses a link whose tools can't be listed, and stores nothing", async () => {
    await expect(
      asAdmin(
        `mutation ($w: UUID!, $url: String!) { setWorkspaceMcp(workspaceId: $w, url: $url, key: "wrong") ${LINK} }`,
        {
          w: workspaceId,
          url: mcpUrl,
        },
      ),
    ).rejects.toThrow(`Couldn't list the tools at ${mcpUrl}`);
    const { workspace } = await asAdmin(
      `query ($id: UUID!) { workspace(where: { id: { eq: $id } }) { mcp ${LINK} } }`,
      {
        id: workspaceId,
      },
    );
    expect(workspace.mcp).toBeNull();
  });

  it('links the workspace to mcp-router, naming its servers by their tools and never serving the key', async () => {
    const { setWorkspaceMcp } = await asAdmin(
      `mutation ($w: UUID!, $url: String!, $key: String) { setWorkspaceMcp(workspaceId: $w, url: $url, key: $key) ${LINK} }`,
      { w: workspaceId, url: mcpUrl, key: MCP_KEY },
    );
    expect(setWorkspaceMcp).toMatchObject({
      url: mcpUrl,
      keySet: true,
      servers: [
        { id: expect.any(String), name: 'tools' },
        { id: expect.any(String), name: 'web' },
      ],
    });
    const { workspace } = await asAdmin(
      `query ($id: UUID!) { workspace(where: { id: { eq: $id } }) { mcp ${LINK} } }`,
      {
        id: workspaceId,
      },
    );
    expect(workspace.mcp).toEqual(setWorkspaceMcp);
    expect(JSON.stringify(workspace)).not.toContain(MCP_KEY);
  });

  it("runs the agent on the router, calling a tool of the workspace's mcp-router", async () => {
    const response = await ask(key);
    expect(response.status).toBe(200);
    const answer = (await response.json()) as { choices: { message: { content: string } }[] };
    expect(answer.choices[0]?.message.content).toContain('from mcp-router');
    expect(mcpCalls.at(-1)).toMatchObject({ name: ROUTER_ECHO, meta: { [AGENT_DEPTH_META_KEY]: 1 } });
    const runId = response.headers.get('x-run-id') ?? '';
    expect(await runRecord(key, runId)).toMatchObject({ worker: 'local', status: 'completed' });
  });

  it("turns one of mcp-router's servers off for the agent, by the id the link names it with", async () => {
    const { workspace } = await asAdmin(
      `query ($id: UUID!) { workspace(where: { id: { eq: $id } }) { mcp ${LINK} } }`,
      {
        id: workspaceId,
      },
    );
    const serverId = workspace.mcp.servers.find((server: { name: string }) => server.name === 'tools').id;
    const toggle = (enabled: boolean) =>
      asAdmin(
        'mutation ($a: UUID!, $s: UUID!, $on: Boolean!) { setWorkspaceAgentServerEnabled(workspaceAgentId: $a, serverId: $s, enabled: $on) }',
        { a: workspaceAgentId, s: serverId, on: enabled },
      );
    expect(await toggle(false)).toEqual({ setWorkspaceAgentServerEnabled: false });
    const calls = mcpCalls.length;
    const answer = (await (await ask(key)).json()) as { choices: { message: { content: string } }[] };
    expect(answer.choices[0]?.message.content).toBe('hello');
    expect(mcpCalls).toHaveLength(calls);
    expect(await toggle(true)).toEqual({ setWorkspaceAgentServerEnabled: true });
  });

  it('lists the servers again on refresh, after mcp-router gains one', async () => {
    hasExtraServer = true;
    const { refreshWorkspaceMcp } = await asAdmin(
      `mutation ($w: UUID!) { refreshWorkspaceMcp(workspaceId: $w) ${LINK} }`,
      { w: workspaceId },
    );
    expect(refreshWorkspaceMcp.servers.map((server: { name: string }) => server.name)).toEqual([
      'extra',
      'tools',
      'web',
    ]);
  });

  it('copies the link with a copied workspace, but not its key', async () => {
    const { copyWorkspace } = await asAdmin(
      `mutation ($from: UUID!) { copyWorkspace(fromWorkspaceId: $from, slug: "app-copy", name: "App copy") { id mcp ${LINK} } }`,
      { from: workspaceId },
    );
    expect(copyWorkspace.mcp).toMatchObject({ url: mcpUrl, keySet: false });
    expect(copyWorkspace.mcp.servers.map((server: { name: string }) => server.name)).toEqual(['extra', 'tools', 'web']);
    await asAdmin('mutation ($id: UUID!) { deleteWorkspace(where: { id: { eq: $id } }) { id } }', {
      id: copyWorkspace.id,
    });
  });

  it('removes the link, after which the agent reaches none of its servers', async () => {
    expect(await asAdmin('mutation ($w: UUID!) { removeWorkspaceMcp(workspaceId: $w) }', { w: workspaceId })).toEqual({
      removeWorkspaceMcp: true,
    });
    const answer = (await (await ask(key)).json()) as { choices: { message: { content: string } }[] };
    expect(answer.choices[0]?.message.content).toBe('hello');
  });

  it(
    "runs the agent on a remote worker, calling a tool on the worker's own server",
    async () => {
      const { createWorker } = await asAdmin('mutation { createWorker(name: "box") { secret worker { id } } }');
      const workerId = createWorker.worker.id;
      await asAdmin(
        'mutation ($workspaceId: UUID!, $workerIds: [UUID!]!) { setWorkspaceWorkers(workspaceId: $workspaceId, workerIds: $workerIds) { id } }',
        { workspaceId, workerIds: [workerId] },
      );
      worker = await startWorker(
        {
          url: base,
          key: createWorker.secret,
          root: workRoot,
          host: 'test-host',
          servers: { fixture: { command: process.execPath, args: [FIXTURE] } },
        },
        { settings: FAST },
      );
      await vi.waitFor(
        async () => {
          const { worker: online } = await asAdmin(
            'query ($id: UUID!) { worker(where: { id: { eq: $id } }) { id online localServers } }',
            { id: workerId },
          );
          expect(online).toMatchObject({ online: true, localServers: expect.arrayContaining(['fixture']) });
        },
        { timeout: WORKER_TEST_MS / 2 },
      );

      const response = await ask(key);
      expect(response.status).toBe(200);
      const answer = (await response.json()) as { choices: { message: { content: string } }[] };
      expect(answer.choices[0]?.message.content).toContain('from the worker');
      const runId = response.headers.get('x-run-id') ?? '';
      expect(await runRecord(key, runId)).toMatchObject({ worker: 'box', status: 'completed' });
    },
    WORKER_TEST_MS,
  );

  it(
    'lets a worker ask to join, and dial in with the key it collects once the admin approves with its code',
    async () => {
      const root = await mkdtemp(join(workRoot, 'joining-'));
      const stopping = new AbortController();
      const running = runWorkerProgram(
        { url: base, key: null, join: true, root, host: 'join-box', servers: {} },
        { signal: stopping.signal, settings: { ...FAST, joinPollMs: 20 } },
      );
      try {
        const listed = await vi.waitFor(async () => {
          const { joinRequests } = await asAdmin('{ joinRequests { id code host } }');
          expect(joinRequests).toHaveLength(1);
          return joinRequests[0] as { id: string; code: string; host: string };
        });
        // The code the worker logged, read from its secret as the worker reads it.
        const code = joinCode(hashJoinSecret((await readFile(joinSecretPath(root), 'utf8')).trim()));
        expect(listed).toMatchObject({ code, host: 'join-box' });
        const approve =
          'mutation ($id: UUID!, $code: String) { approveJoin(id: $id, name: "joined", code: $code) { id } }';
        await expect(asAdmin(approve, { id: listed.id })).rejects.toThrow('join code');
        await expect(asAdmin(approve, { id: listed.id, code: 'AAAA-AAAA' })).rejects.toThrow("isn't this request's");
        const { approveJoin } = await asAdmin(approve, { id: listed.id, code });
        await vi.waitFor(
          async () => {
            const { worker: online } = await asAdmin(
              'query ($id: UUID!) { worker(where: { id: { eq: $id } }) { id online } }',
              { id: approveJoin.id },
            );
            expect(online).toMatchObject({ online: true });
          },
          { timeout: WORKER_TEST_MS / 2 },
        );
        expect(readSavedKey(root)).toMatch(/^aiw_/);
      } finally {
        stopping.abort();
        await running;
      }
    },
    WORKER_TEST_MS,
  );
});
