import { randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import { ErrorCode } from '@cubicecho/server-kit/graphql';
import { eq } from 'drizzle-orm';
import express from 'express';
import { type ExecutionResult, graphql } from 'graphql';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAgentRouter, WORKERS_PATH } from '../../server/agent-router.ts';
import { readWorkerCaller } from '../../server/auth/caller.ts';
import { CALLER_RUN, type Caller } from '../../server/core/context.ts';
import { JOIN_DEFAULTS, type JoinSettings } from '../../server/core/defaults.ts';
import { hashJoinSecret, JoinStatus, joinCode } from '../../server/core/join.ts';
import { HttpStatus, MS_PER_MINUTE } from '../../server/core/wire.ts';
import { createSnapshotHost } from '../../server/db/snapshot.ts';
import { workerJoinRequests } from '../../server/db/tables/worker-join-requests.ts';
import { workers } from '../../server/db/tables/workers.ts';
import { WorkerDoor } from '../../server/runner/protocol.ts';
import { FakeHost } from '../fake-host.ts';
import { personCaller } from '../graphql-client.ts';
import {
  closeTestDb,
  createTestDb,
  createWorkspaceWithKey,
  portOf,
  resetTestDb,
  type TestDb,
  workspaceCaller,
} from '../helpers.ts';

// The join doors and the GraphQL fields an admin approves with, over one agent-router on a real socket.

const LIST = '{ joinRequests { id code host address version servers requestedAt expiresAt } }';
const APPROVE = `mutation ($id: UUID!, $name: String!, $code: String) {
  approveJoin(id: $id, name: $name, code: $code) { id name host version keySet }
}`;
const REJECT = 'mutation ($id: UUID!) { rejectJoin(id: $id) }';

/** A router the tests talk to. */
interface Served {
  base: string;
  /**
   * Runs an operation on the router's schema.
   *
   * @param query - The operation.
   * @param [variables] - Its variables.
   * @param [caller] - Who calls: the admin by default.
   * @returns The result.
   */
  gql: (query: string, variables?: Record<string, unknown>, caller?: Caller) => Promise<ExecutionResult>;
  /** Reads the worker a key makes now, or null. */
  workerOf: (key: string) => string | null;
}

let db: TestDb;
let at: number;
const servers: Server[] = [];

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(() => closeTestDb(db));

beforeEach(async () => {
  await resetTestDb(db);
  at = Date.parse('2026-12-01T12:00:00Z');
});

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

/**
 * Starts a router with its worker doors, on the test's clock.
 *
 * @param [join] - Join settings that differ.
 * @returns What the tests talk to.
 */
async function serve(join: Partial<JoinSettings> = {}): Promise<Served> {
  const host = new FakeHost();
  const snapshot = await createSnapshotHost(db, async () => host.view());
  const router = await createAgentRouter({
    db,
    ports: host.ports(),
    snapshot,
    joinOverrides: join,
    now: () => new Date(at),
  });
  const app = express();
  app.use(WORKERS_PATH, router.routes.workers);
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  servers.push(server);
  const admin = personCaller();
  return {
    base: `http://127.0.0.1:${portOf(server)}`,
    gql: async (query, variables, caller = admin) =>
      graphql({
        schema: router.schema,
        source: query,
        variableValues: variables,
        contextValue: { db, snapshot, runs: router.runs, caller },
      }),
    workerOf: (key) =>
      readWorkerCaller(snapshot.current(), new Headers({ authorization: `Bearer ${key}` }))?.workerId ?? null,
  };
}

/**
 * Posts to a join door, with no key.
 *
 * @param served - The router.
 * @param door - The door.
 * @param body - What to post.
 * @returns The answer.
 */
function post(served: Served, door: WorkerDoor, body: unknown): Promise<Response> {
  return fetch(`${served.base}${WORKERS_PATH}${door}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/**
 * Asks to join with a new secret.
 *
 * @param served - The router.
 * @param [host] - The machine it says.
 * @returns The secret, and the code it goes by.
 */
async function askToJoin(served: Served, host = 'desk'): Promise<{ secret: string; code: string }> {
  const secret = randomBytes(32).toString('base64url');
  const secretHash = hashJoinSecret(secret);
  const response = await post(served, WorkerDoor.Join, { host, version: '1.2.3', servers: ['files'], secretHash });
  expect(response.status).toBe(HttpStatus.Ok);
  expect(await response.json()).toEqual({ status: JoinStatus.Waiting });
  return { secret, code: joinCode(secretHash) };
}

/**
 * Collects a request.
 *
 * @param served - The router.
 * @param secret - Its secret.
 * @returns The status and the body.
 */
async function collect(served: Served, secret: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await post(served, WorkerDoor.JoinCollect, { secret });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/**
 * Reads the requests waiting.
 *
 * @param served - The router.
 * @returns The requests.
 */
async function waiting(served: Served): Promise<Record<string, unknown>[]> {
  const result = await served.gql(LIST);
  expect(result.errors).toBeUndefined();
  return (result.data?.joinRequests ?? []) as Record<string, unknown>[];
}

describe('asking to join', () => {
  it('records the request with no key, and lists it with its code but never its secret', async () => {
    const served = await serve();
    const { code } = await askToJoin(served);
    const [listed] = await waiting(served);
    expect(listed).toMatchObject({ code, host: 'desk', version: '1.2.3', servers: ['files'] });
    expect(listed?.address).toMatch(/127\.0\.0\.1/);
    const sdl = await served.gql('{ __type(name: "JoinRequest") { fields { name } } }');
    expect(JSON.stringify(sdl.data)).not.toContain('secret');
    expect(await collect(served, 'not the secret')).toMatchObject({ status: HttpStatus.NotFound });
  });

  it('records a secret asked with twice once', async () => {
    const served = await serve();
    const secretHash = hashJoinSecret('same');
    const body = { host: 'desk', version: '1', servers: [], secretHash };
    expect((await post(served, WorkerDoor.Join, body)).status).toBe(HttpStatus.Ok);
    expect((await post(served, WorkerDoor.Join, body)).status).toBe(HttpStatus.Ok);
    expect(await waiting(served)).toHaveLength(1);
  });

  it('refuses a request that is not one', async () => {
    const served = await serve();
    const response = await post(served, WorkerDoor.Join, { host: 'desk', secretHash: 'nope' });
    expect(response.status).toBe(HttpStatus.BadRequest);
    expect(await response.json()).toMatchObject({ code: ErrorCode.BadUserInput });
  });

  it('refuses a request past the most that may wait', async () => {
    const served = await serve({ maxWaiting: 2 });
    await askToJoin(served, 'a');
    await askToJoin(served, 'b');
    const secretHash = hashJoinSecret('third');
    const response = await post(served, WorkerDoor.Join, { host: 'c', version: '1', servers: [], secretHash });
    expect(response.status).toBe(HttpStatus.TooManyRequests);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('2 workers already wait') });
  });

  it('limits the requests and collects of one address', async () => {
    const served = await serve({ asksPerWindow: 1, collectsPerWindow: 2 });
    const { secret } = await askToJoin(served);
    const again = await post(served, WorkerDoor.Join, { host: 'b', version: '1', servers: [], secretHash: 'x' });
    expect(again.status).toBe(HttpStatus.TooManyRequests);
    expect(Number(again.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await collect(served, secret)).status).toBe(HttpStatus.Ok);
    expect((await collect(served, secret)).status).toBe(HttpStatus.Ok);
    expect((await collect(served, secret)).status).toBe(HttpStatus.TooManyRequests);
    at += JOIN_DEFAULTS.windowMinutes * MS_PER_MINUTE;
    expect((await collect(served, secret)).status).toBe(HttpStatus.Ok);
  });

  it('still asks for a key at every other worker door', async () => {
    const served = await serve();
    const response = await post(served, WorkerDoor.Hello, {});
    expect(response.status).toBe(HttpStatus.Unauthorized);
  });
});

describe('approving a request', () => {
  it('needs the code, makes the worker, and hands its key over once', async () => {
    const served = await serve();
    const { secret, code } = await askToJoin(served);
    const [{ id } = {}] = await waiting(served);
    expect(await collect(served, secret)).toEqual({ status: HttpStatus.Ok, body: { status: JoinStatus.Waiting } });

    const missing = await served.gql(APPROVE, { id, name: 'desk' });
    expect(missing.errors?.[0]?.extensions.code).toBe(ErrorCode.BadUserInput);
    const wrong = await served.gql(APPROVE, { id, name: 'desk', code: 'AAAA-AAAA' });
    expect(wrong.errors?.[0]?.message).toContain("isn't this request's");

    const approved = await served.gql(APPROVE, { id, name: 'desk', code: code.toLowerCase().replace('-', '') });
    expect(approved.errors).toBeUndefined();
    expect(approved.data?.approveJoin).toMatchObject({ name: 'desk', host: 'desk', version: '1.2.3', keySet: true });
    expect(await waiting(served)).toEqual([]);

    const first = await collect(served, secret);
    expect(first.body).toMatchObject({
      status: JoinStatus.Approved,
      worker: 'desk',
      key: expect.stringMatching(/^aiw_/),
    });
    const workerId = (approved.data?.approveJoin as { id: string } | undefined)?.id;
    expect(served.workerOf(String(first.body.key))).toBe(workerId);
    expect((await collect(served, secret)).body).toEqual({ status: JoinStatus.Collected });
  });

  it('goes without the code when the host does not require it, but refuses a wrong one', async () => {
    const served = await serve({ requireCode: false });
    const { secret } = await askToJoin(served);
    const [{ id } = {}] = await waiting(served);
    const wrong = await served.gql(APPROVE, { id, name: 'desk', code: 'AAAA-AAAA' });
    expect(wrong.errors?.[0]?.extensions.code).toBe(ErrorCode.BadUserInput);
    expect((await served.gql(APPROVE, { id, name: 'desk' })).errors).toBeUndefined();
    expect((await collect(served, secret)).body.status).toBe(JoinStatus.Approved);
  });

  it('refuses a name a worker has, leaving the request waiting', async () => {
    const served = await serve({ requireCode: false });
    await askToJoin(served);
    const [{ id } = {}] = await waiting(served);
    const taken = await served.gql(APPROVE, { id, name: 'local' });
    expect(taken.errors?.[0]?.extensions.code).toBe(ErrorCode.BadUserInput);
    expect(await waiting(served)).toHaveLength(1);
  });

  it('ends a request whose worker is deleted before it collects', async () => {
    const served = await serve({ requireCode: false });
    const { secret } = await askToJoin(served);
    const [{ id } = {}] = await waiting(served);
    await served.gql(APPROVE, { id, name: 'desk' });
    await db.delete(workers).where(eq(workers.name, 'desk'));
    expect((await collect(served, secret)).status).toBe(HttpStatus.NotFound);
  });
});

describe('rejecting and expiry', () => {
  it('rejects a request, which its worker hears and an admin can no longer approve', async () => {
    const served = await serve({ requireCode: false });
    const { secret } = await askToJoin(served);
    const [{ id } = {}] = await waiting(served);
    expect((await served.gql(REJECT, { id })).data).toEqual({ rejectJoin: true });
    expect((await served.gql(REJECT, { id })).data).toEqual({ rejectJoin: false });
    expect((await collect(served, secret)).body).toEqual({ status: JoinStatus.Rejected });
    const late = await served.gql(APPROVE, { id, name: 'desk' });
    expect(late.errors?.[0]?.extensions.code).toBe(ErrorCode.Conflict);
  });

  it('expires a request no admin approved in time, then clears it', async () => {
    const served = await serve({ requireCode: false });
    const { secret } = await askToJoin(served);
    const [{ id } = {}] = await waiting(served);
    at += JOIN_DEFAULTS.expiryMinutes * MS_PER_MINUTE;
    expect(await waiting(served)).toEqual([]);
    expect((await collect(served, secret)).body).toEqual({ status: JoinStatus.Expired });
    expect((await served.gql(APPROVE, { id, name: 'desk' })).errors?.[0]?.message).toContain('expired');
    at += (JOIN_DEFAULTS.keepMinutes + 1) * MS_PER_MINUTE;
    await askToJoin(served, 'other');
    expect(await db.select().from(workerJoinRequests)).toHaveLength(1);
    expect((await collect(served, secret)).status).toBe(HttpStatus.NotFound);
  });

  it('expires an approved request whose worker never collected its key', async () => {
    const served = await serve({ requireCode: false });
    const { secret } = await askToJoin(served);
    const [{ id } = {}] = await waiting(served);
    at += (JOIN_DEFAULTS.expiryMinutes - 1) * MS_PER_MINUTE;
    await served.gql(APPROVE, { id, name: 'desk' });
    at += JOIN_DEFAULTS.expiryMinutes * MS_PER_MINUTE;
    expect((await collect(served, secret)).body).toEqual({ status: JoinStatus.Expired });
  });
});

describe('who may', () => {
  it('lets only people list, approve and reject requests', async () => {
    const served = await serve();
    await askToJoin(served);
    const [{ id } = {}] = await waiting(served);
    const { workspaceId, keyId } = await createWorkspaceWithKey(db, 'apps');
    const run: Caller = {
      kind: CALLER_RUN,
      runId: id as string,
      workspaceId,
      agentId: id as string,
      roles: ['admin'],
      depth: 0,
    };
    for (const caller of [workspaceCaller(workspaceId, keyId), run]) {
      for (const [query, variables] of [
        [LIST, {}],
        [APPROVE, { id, name: 'x' }],
        [REJECT, { id }],
      ] as const) {
        const result = await served.gql(query, variables, caller);
        expect(result.errors?.[0]?.extensions.code).toBe(ErrorCode.Forbidden);
      }
    }
    expect(await waiting(served)).toHaveLength(1);
  });
});
