import { ErrorCode } from '@cubicecho/server-kit/graphql';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readWorkerCaller } from '../../server/auth/caller.ts';
import { hashKey } from '../../server/auth/keys.ts';
import { ADMIN_ROLES } from '../../server/core/admin-roles.ts';
import { CALLER_RUN, CALLER_WORKER, type UserCaller } from '../../server/core/context.ts';
import { WORKER_DEFAULTS } from '../../server/core/defaults.ts';
import { WORKER_KEY_PREFIX } from '../../server/core/wire.ts';
import { runs } from '../../server/db/tables/runs.ts';
import { LOCAL_WORKER_NAME, workers } from '../../server/db/tables/workers.ts';
import { FakeHost } from '../fake-host.ts';
import { createClient, personCaller, type TestClient } from '../graphql-client.ts';
import {
  closeTestDb,
  createTestDb,
  createWorkspaceWithKey,
  resetTestDb,
  type TestDb,
  workspaceCaller,
} from '../helpers.ts';

const CREATE = `mutation ($name: String!) {
  createWorker(name: $name) { secret worker { id name keyPrefix keySet createdAt lastSeenAt host version } }
}`;
const ROTATE = 'mutation ($id: UUID!) { rotateWorkerKey(id: $id) { secret worker { id keyPrefix } } }';
const DELETE = 'mutation ($id: UUID!) { deleteWorker(id: $id) }';
/** A workspace's workers, in its order. */
const PINS = 'workers(orderBy: { position: { direction: asc, priority: 1 } }) { position worker { name } }';
const SET_WORKERS = `mutation ($workspaceId: UUID!, $workerIds: [UUID!]!) {
  setWorkspaceWorkers(workspaceId: $workspaceId, workerIds: $workerIds) { id ${PINS} }
}`;
const COPY = `mutation ($fromWorkspaceId: UUID!) {
  copyWorkspace(fromWorkspaceId: $fromWorkspaceId, slug: "copy", name: "Copy") { ${PINS} }
}`;
const ATTACH = `mutation ($workerId: UUID!, $name: String!) {
  attachProvider(workerId: $workerId, name: $name) { id providers(orderBy: { name: { direction: asc, priority: 1 } }) { name } }
}`;
const DETACH = `mutation ($workerId: UUID!, $name: String!) {
  detachProvider(workerId: $workerId, name: $name) { id providers { name } }
}`;
const OFFERED = '{ offeredModels { ref provider id contextLength available workers { name } } }';
/** Everything a person can read about workers, to scan for a key. */
const EVERYTHING = `{
  workers {
    id name keyPrefix keySet createdAt lastSeenAt host version createdBy models
    workspaces { workspace { slug } } providers { name } runs { id }
  }
  workspaces { slug workers { worker { name keyPrefix keySet } } }
  runs { id worker { name keyPrefix } }
}`;

let db: TestDb;
let user: UserCaller;
let client: TestClient;
let host: FakeHost;
let localId: string;
let workspaceId: string;

/**
 * Makes a worker through the API, as a person would.
 *
 * @param name - Its name.
 * @returns Its id and its key.
 */
async function addWorker(name = 'gpu-box'): Promise<{ id: string; secret: string }> {
  const { createWorker } = await client.expectOk(CREATE, { name });
  return { id: createWorker.worker.id, secret: createWorker.secret };
}

/**
 * Reads the worker a key makes, against the client's snapshot.
 *
 * @param secret - The key.
 * @returns The worker caller, or null.
 */
async function workerFrom(secret: string) {
  return readWorkerCaller((await client.snapshot()).current(), new Headers({ authorization: `Bearer ${secret}` }));
}

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(() => closeTestDb(db));

beforeEach(async () => {
  await resetTestDb(db);
  host = new FakeHost();
  user = personCaller();
  client = createClient(db, user, { host });
  const [local] = await db.select({ id: workers.id }).from(workers).where(eq(workers.name, LOCAL_WORKER_NAME));
  localId = local?.id ?? '';
  ({ workspaceId } = await createWorkspaceWithKey(db, 'min-agent'));
});

describe('the local worker', () => {
  it('is on every router, with no key', async () => {
    const { workers: listed } = await client.expectOk('{ workers { id name keyPrefix keySet } }');
    expect(listed).toEqual([{ id: localId, name: LOCAL_WORKER_NAME, keyPrefix: null, keySet: false }]);
  });

  it('is taken by no other worker, and given no key', async () => {
    const { code } = await client.expectError(CREATE, { name: LOCAL_WORKER_NAME });
    expect(code).toBe(ErrorCode.BadUserInput);
    expect((await client.expectError(ROTATE, { id: localId })).code).toBe(ErrorCode.BadUserInput);
    const keyed = db.update(workers).set({ keyHash: 'x', keyPrefix: 'x' }).where(eq(workers.id, localId));
    await expect(keyed).rejects.toThrow();
    await expect(db.insert(workers).values({ name: 'keyless' })).rejects.toThrow();
  });

  it('cannot be deleted or renamed', async () => {
    expect((await client.expectError(DELETE, { id: localId })).code).toBe(ErrorCode.BadUserInput);
    const rename = 'mutation ($id: UUID!) { updateWorker(where: { id: { eq: $id } }, set: { name: "x" }) { id } }';
    expect((await client.expectError(rename, { id: localId })).message).toContain('Cannot query field');
    await expect(db.update(workers).set({ name: 'renamed' }).where(eq(workers.id, localId))).rejects.toThrow();
  });
});

describe('setWorkerEnabled', () => {
  const SET = 'mutation ($id: UUID!, $on: Boolean!) { setWorkerEnabled(id: $id, enabled: $on) { id name enabled } }';

  it('turns a worker off and on again, local included', async () => {
    expect(await client.expectOk('{ workers { name enabled } }')).toEqual({
      workers: [{ name: LOCAL_WORKER_NAME, enabled: true }],
    });
    const off = await client.expectOk(SET, { id: localId, on: false });
    expect(off).toEqual({ setWorkerEnabled: { id: localId, name: LOCAL_WORKER_NAME, enabled: false } });
    const on = await client.expectOk(SET, { id: localId, on: true });
    expect(on.setWorkerEnabled.enabled).toBe(true);
  });

  it('answers NOT_FOUND for a worker that does not exist', async () => {
    const { code } = await client.expectError(SET, { id: '00000000-0000-4000-8000-000000000000', on: false });
    expect(code).toBe(ErrorCode.NotFound);
  });
});

describe('createWorker', () => {
  it('makes a worker whose key works at once, shown only in that answer', async () => {
    const { createWorker } = await client.expectOk(CREATE, { name: 'gpu-box' });
    const { secret, worker } = createWorker;
    expect(secret.startsWith(WORKER_KEY_PREFIX)).toBe(true);
    expect(secret.startsWith(worker.keyPrefix)).toBe(true);
    expect(worker).toMatchObject({ name: 'gpu-box', keySet: true, lastSeenAt: null, host: null, version: null });
    expect(await workerFrom(secret)).toEqual({ kind: CALLER_WORKER, workerId: worker.id, name: 'gpu-box' });
    const [row] = await db.select().from(workers).where(eq(workers.id, worker.id));
    expect(row).toMatchObject({ keyHash: hashKey(secret), createdBy: user.userId });
  });

  it.each(['Bad Name', '', '-x'])('refuses the name %j', async (name) => {
    expect((await client.expectError(CREATE, { name })).code).toBe(ErrorCode.BadUserInput);
  });

  it('says a name is taken', async () => {
    await addWorker('gpu-box');
    const { code, message } = await client.expectError(CREATE, { name: 'gpu-box' });
    expect(code).toBe(ErrorCode.BadUserInput);
    expect(message).toContain('already exists');
  });

  it('never serves the key or its hash', async () => {
    const { id, secret } = await addWorker();
    await db.insert(runs).values({ workspaceName: 'min-agent', agentName: 'a', stream: false, workerId: id });
    await client.expectOk(SET_WORKERS, { workspaceId, workerIds: [id] });
    const answer = JSON.stringify(await client.expectOk(EVERYTHING));
    expect(answer).not.toContain(secret);
    expect(answer).not.toContain(hashKey(secret));
    expect((await client.expectError('{ workers { keyHash } }')).message).toContain('Cannot query field "keyHash"');
  });
});

describe('rotateWorkerKey', () => {
  it('gives a new key and refuses the old one from then on', async () => {
    const { id, secret } = await addWorker();
    const { rotateWorkerKey } = await client.expectOk(ROTATE, { id });
    expect(rotateWorkerKey.secret).not.toBe(secret);
    expect(await workerFrom(secret)).toBeNull();
    expect(await workerFrom(rotateWorkerKey.secret)).toMatchObject({ workerId: id });
  });

  it('answers NOT_FOUND for a worker that does not exist', async () => {
    const { code } = await client.expectError(ROTATE, { id: crypto.randomUUID() });
    expect(code).toBe(ErrorCode.NotFound);
  });
});

describe('deleteWorker', () => {
  it('removes a worker and its key, leaving its runs naming none', async () => {
    const { id, secret } = await addWorker();
    const [run] = await db
      .insert(runs)
      .values({ workspaceName: 'min-agent', agentName: 'a', stream: false, workerId: id })
      .returning();
    expect(await client.expectOk(DELETE, { id })).toEqual({ deleteWorker: true });
    expect(await workerFrom(secret)).toBeNull();
    const [kept] = await db
      .select({ workerId: runs.workerId })
      .from(runs)
      .where(eq(runs.id, run?.id ?? ''));
    expect(kept).toEqual({ workerId: null });
    expect(await client.expectOk(DELETE, { id })).toEqual({ deleteWorker: false });
    expect(host.deleted).toEqual([{ kind: 'worker', id }]);
  });

  it('is done when the host fails to clean up, which is logged', async () => {
    const { id } = await addWorker();
    host.lifecycleFailure = new Error('the host is down');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await client.expectOk(DELETE, { id })).toEqual({ deleteWorker: true });
      expect(logged).toHaveBeenCalledWith(expect.stringContaining('lifecycle.workerDeleted'), 'the host is down');
    } finally {
      logged.mockRestore();
    }
    expect(await db.select().from(workers).where(eq(workers.id, id))).toEqual([]);
  });

  it('is refused while a workspace is pinned to it', async () => {
    const { id } = await addWorker();
    await client.expectOk(SET_WORKERS, { workspaceId, workerIds: [id] });
    const { code, message } = await client.expectError(DELETE, { id });
    expect(code).toBe(ErrorCode.Conflict);
    expect(message).toContain('min-agent');
    expect(host.deleted).toEqual([]);
  });
});

describe("a workspace's workers", () => {
  it('are none until pinned, in the order given, once each, and go into the snapshot', async () => {
    const { id } = await addWorker();
    const snapshot = await client.snapshot();
    await snapshot.rebuild();
    expect(snapshot.current().workspaces.get(workspaceId)?.workerIds).toEqual([]);
    const { setWorkspaceWorkers } = await client.expectOk(SET_WORKERS, { workspaceId, workerIds: [id, localId, id] });
    expect(setWorkspaceWorkers).toEqual({
      id: workspaceId,
      workers: [
        { position: 0, worker: { name: 'gpu-box' } },
        { position: 1, worker: { name: LOCAL_WORKER_NAME } },
      ],
    });
    expect(snapshot.current().workspaces.get(workspaceId)?.workerIds).toEqual([id, localId]);
  });

  it('are unpinned by an empty list', async () => {
    const { id } = await addWorker();
    await client.expectOk(SET_WORKERS, { workspaceId, workerIds: [id] });
    const { setWorkspaceWorkers } = await client.expectOk(SET_WORKERS, { workspaceId, workerIds: [] });
    expect(setWorkspaceWorkers.workers).toEqual([]);
    expect((await client.snapshot()).current().workspaces.get(workspaceId)?.workerIds).toEqual([]);
  });

  it('answer NOT_FOUND for an unknown worker or workspace, and change nothing', async () => {
    const { id } = await addWorker();
    await client.expectOk(SET_WORKERS, { workspaceId, workerIds: [id] });
    const unknownWorker = await client.expectError(SET_WORKERS, {
      workspaceId,
      workerIds: [localId, crypto.randomUUID()],
    });
    expect(unknownWorker.code).toBe(ErrorCode.NotFound);
    expect((await client.snapshot()).current().workspaces.get(workspaceId)?.workerIds).toEqual([id]);
    const unknownWorkspace = await client.expectError(SET_WORKERS, { workspaceId: crypto.randomUUID(), workerIds: [] });
    expect(unknownWorkspace.code).toBe(ErrorCode.NotFound);
  });

  it('are copied with the workspace, in order', async () => {
    const { id } = await addWorker();
    await client.expectOk(SET_WORKERS, { workspaceId, workerIds: [localId, id] });
    const { copyWorkspace } = await client.expectOk(COPY, { fromWorkspaceId: workspaceId });
    expect(copyWorkspace.workers).toEqual([
      { position: 0, worker: { name: LOCAL_WORKER_NAME } },
      { position: 1, worker: { name: 'gpu-box' } },
    ]);
  });
});

describe("a worker's providers", () => {
  it('are given and taken back by name, once each, and go into the snapshot', async () => {
    const { id } = await addWorker();
    await client.expectOk(ATTACH, { workerId: id, name: 'fake' });
    const { attachProvider } = await client.expectOk(ATTACH, { workerId: id, name: 'other' });
    expect(attachProvider.providers).toEqual([{ name: 'fake' }, { name: 'other' }]);
    await client.expectOk(ATTACH, { workerId: id, name: 'fake' });
    const snapshot = await client.snapshot();
    expect(snapshot.current().workers.get(id)?.providers).toEqual(['fake', 'other']);
    const { detachProvider } = await client.expectOk(DETACH, { workerId: id, name: 'other' });
    expect(detachProvider.providers).toEqual([{ name: 'fake' }]);
    expect(snapshot.current().workers.get(id)?.providers).toEqual(['fake']);
  });

  it('answer NOT_FOUND for an unknown worker, and BAD_USER_INPUT for a name that breaks the rule', async () => {
    const unknown = await client.expectError(ATTACH, { workerId: crypto.randomUUID(), name: 'fake' });
    expect(unknown.code).toBe(ErrorCode.NotFound);
    const { id } = await addWorker();
    const badName = await client.expectError(ATTACH, { workerId: id, name: 'Not A Name' });
    expect(badName.code).toBe(ErrorCode.BadUserInput);
  });
});

describe('the models workers offer', () => {
  it("lists every provider's models on a worker given none, and only its given ones on one given some", async () => {
    client.host.providers.set('other', { name: 'other', enabled: true });
    const { id } = await addWorker();
    const { offeredModels } = await client.expectOk(OFFERED);
    // The host lists only `fake`'s models; `other` lists none.
    expect(offeredModels).toEqual([
      {
        ref: 'fake/m1',
        provider: 'fake',
        id: 'm1',
        contextLength: expect.any(Number),
        available: true,
        workers: [{ name: LOCAL_WORKER_NAME }, { name: 'gpu-box' }],
      },
    ]);
    await client.expectOk(ATTACH, { workerId: id, name: 'other' });
    const narrowed = await client.expectOk(OFFERED);
    expect(narrowed.offeredModels[0].workers).toEqual([{ name: LOCAL_WORKER_NAME }]);
  });

  it("lists a pool by its name, and a worker's own models as its last hello said them, unavailable while offline", async () => {
    client.host.pools.set('fast', { name: 'fast', enabled: true, targets: [{ providerName: 'fake', model: 'm1' }] });
    const { id } = await addWorker();
    await db
      .update(workers)
      .set({ models: ['own/big'] })
      .where(eq(workers.id, id));
    const { offeredModels } = await client.expectOk(OFFERED);
    expect(offeredModels.map((model: { ref: string }) => model.ref)).toEqual(['fake/m1', 'fast', 'own/big']);
    const own = offeredModels.find((model: { ref: string }) => model.ref === 'own/big');
    expect(own).toEqual({
      ref: 'own/big',
      provider: 'own',
      id: 'big',
      contextLength: null,
      available: false,
      workers: [{ name: 'gpu-box' }],
    });
    // A worker offering models of its own offers no provider's.
    const fast = offeredModels.find((model: { ref: string }) => model.ref === 'fast');
    expect(fast.workers).toEqual([{ name: LOCAL_WORKER_NAME }]);
  });
});

describe('the limits of concurrent runs', () => {
  const LIMIT_WORKER = `mutation ($id: UUID!, $max: Int) {
    setWorkerMaxConcurrentRuns(id: $id, maxConcurrentRuns: $max) { id maxConcurrentRuns concurrentRunLimit }
  }`;
  const LIMIT_WORKSPACE = `mutation ($id: UUID!, $max: Int) {
    updateWorkspace(where: { id: { eq: $id } }, set: { maxConcurrentRuns: $max }) { maxConcurrentRuns }
  }`;

  it('are set and cleared on a worker, local included, and go into the snapshot', async () => {
    const { id } = await addWorker();
    const limits = '{ workers { id name concurrentRuns concurrentRunLimit } }';
    // A remote worker nobody set one for, and that never dialled in, has the default; local has none.
    expect((await client.expectOk(limits)).workers).toEqual([
      { id: localId, name: LOCAL_WORKER_NAME, concurrentRuns: 0, concurrentRunLimit: null },
      { id, name: 'gpu-box', concurrentRuns: 0, concurrentRunLimit: WORKER_DEFAULTS.maxConcurrentRuns },
    ]);
    for (const workerId of [id, localId]) {
      const { setWorkerMaxConcurrentRuns } = await client.expectOk(LIMIT_WORKER, { id: workerId, max: 12 });
      expect(setWorkerMaxConcurrentRuns).toMatchObject({ maxConcurrentRuns: 12, concurrentRunLimit: 12 });
      expect((await client.snapshot()).current().workers.get(workerId)?.maxConcurrentRuns).toBe(12);
      await client.expectOk(LIMIT_WORKER, { id: workerId, max: null });
      expect((await client.snapshot()).current().workers.get(workerId)?.maxConcurrentRuns).toBeNull();
    }
  });

  it('are set on a workspace, go into the snapshot, and are copied with it', async () => {
    const { updateWorkspace } = await client.expectOk(LIMIT_WORKSPACE, { id: workspaceId, max: 2 });
    expect(updateWorkspace).toEqual({ maxConcurrentRuns: 2 });
    expect((await client.snapshot()).current().workspaces.get(workspaceId)?.maxConcurrentRuns).toBe(2);
    const copy = `mutation ($id: UUID!) {
      copyWorkspace(fromWorkspaceId: $id, slug: "copy", name: "Copy") { maxConcurrentRuns }
    }`;
    expect((await client.expectOk(copy, { id: workspaceId })).copyWorkspace.maxConcurrentRuns).toBe(2);
  });

  it.each([0, -1])('refuse %d', async (max) => {
    const { id } = await addWorker();
    expect((await client.expectError(LIMIT_WORKER, { id, max })).code).toBe(ErrorCode.BadUserInput);
    expect((await client.expectError(LIMIT_WORKSPACE, { id: workspaceId, max })).code).toBe(ErrorCode.BadUserInput);
  });

  it('answer NOT_FOUND for a worker that does not exist', async () => {
    const { code } = await client.expectError(LIMIT_WORKER, { id: '00000000-0000-4000-8000-000000000000', max: 1 });
    expect(code).toBe(ErrorCode.NotFound);
  });
});

describe('who reaches workers', () => {
  it('is people only: a workspace key and an agent run with every role are refused', async () => {
    const { id } = await addWorker();
    const app = createClient(db, workspaceCaller(workspaceId, crypto.randomUUID()), { host });
    const run = createClient(
      db,
      {
        kind: CALLER_RUN,
        runId: crypto.randomUUID(),
        workspaceId,
        agentId: crypto.randomUUID(),
        roles: ADMIN_ROLES,
        depth: 0,
      },
      { host },
    );
    const operations: [string, Record<string, unknown>][] = [
      ['{ workers { id } }', {}],
      ['{ runs { worker { id } } }', {}],
      [CREATE, { name: 'mine' }],
      [ROTATE, { id }],
      [DELETE, { id }],
      [SET_WORKERS, { workspaceId, workerIds: [id] }],
      [ATTACH, { workerId: id, name: 'fake' }],
      [DETACH, { workerId: id, name: 'fake' }],
      [OFFERED, {}],
      ['mutation ($id: UUID!) { setWorkerMaxConcurrentRuns(id: $id, maxConcurrentRuns: 1) { id } }', { id }],
      ['{ workers { id concurrentRuns concurrentRunLimit } }', {}],
    ];
    await db
      .insert(runs)
      .values({ workspaceId, workspaceName: 'min-agent', agentName: 'a', stream: false, workerId: id });
    for (const caller of [app, run]) {
      for (const [query, variables] of operations) {
        expect((await caller.expectError(query, variables)).code, query).toBe(ErrorCode.Forbidden);
      }
    }
  });
});
