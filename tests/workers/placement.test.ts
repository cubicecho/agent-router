import { describe, expect, it } from 'vitest';
import type { SnapshotWorker, SnapshotWorkspace } from '../../server/db/snapshot.ts';
import { LOCAL_WORKER_NAME } from '../../server/db/tables/workers.ts';
import { ModelFailure } from '../../server/models/openai-error.ts';
import { offersModel, type PlacementInput, placeRun } from '../../server/workers/placement.ts';

/**
 * Makes a worker as the snapshot holds it.
 *
 * @param name - Its name, which is its id too.
 * @param [fields] - What differs from on, given no providers, and offering no models of its own.
 * @returns The worker.
 */
function worker(name: string, fields: Partial<SnapshotWorker> = {}): SnapshotWorker {
  return { id: name, name, enabled: true, providers: [], models: [], maxConcurrentRuns: null, ...fields };
}

const LOCAL = worker(LOCAL_WORKER_NAME);
/** The host's providers and pools. */
const hostHas = (name: string) => ['fake', 'other', 'fast'].includes(name);
const UNPINNED: SnapshotWorkspace = { id: 'w', slug: 'w', name: 'w', workerIds: [], maxConcurrentRuns: null };

/**
 * Places a run on `model` over some workers, every remote one online with nothing running and a limit of 2 unless
 * said, and `local` with no limit.
 *
 * @param workers - The workers.
 * @param [input] - What differs.
 * @returns Where it went.
 */
function place(workers: SnapshotWorker[], input: Partial<PlacementInput> = {}) {
  return placeRun({
    model: 'fake/m1',
    workspace: UNPINNED,
    workers: new Map(workers.map((each) => [each.id, each])),
    isOnline: () => true,
    offered: (id) => workers.find((each) => each.id === id)?.models ?? [],
    runsOn: () => 0,
    limitOf: (each) => (each.name === LOCAL_WORKER_NAME ? null : 2),
    preferred: null,
    hostHas,
    ...input,
  });
}

describe('which models a worker offers', () => {
  it("on the standard loop: every provider's and pool's when given none, else only those given", () => {
    expect(offersModel(worker('a'), [], 'fake/m1', hostHas)).toBe(true);
    expect(offersModel(worker('a'), [], 'fast', hostHas)).toBe(true);
    const given = worker('a', { providers: ['fake'] });
    expect(offersModel(given, [], 'fake/m1', hostHas)).toBe(true);
    expect(offersModel(given, [], 'other/m1', hostHas)).toBe(false);
    expect(offersModel(given, [], 'fast', hostHas)).toBe(false);
    expect(offersModel(worker('a', { providers: ['fast'] }), [], 'fast', hostHas)).toBe(true);
  });

  it("on the standard loop: never a model whose provider or pool the host doesn't have", () => {
    expect(offersModel(worker('a'), [], 'claude/sonnet', hostHas)).toBe(false);
    expect(offersModel(worker('a'), [], 'slow', hostHas)).toBe(false);
    expect(offersModel(worker('a', { providers: ['claude'] }), [], 'claude/sonnet', hostHas)).toBe(false);
  });

  it('with its own loop: only the models it offers, never a run on its own endpoint', () => {
    const own = worker('a', { providers: ['fake'] });
    expect(offersModel(own, ['own/big'], 'own/big', hostHas)).toBe(true);
    expect(offersModel(own, ['own/big'], 'fake/m1', hostHas)).toBe(false);
    expect(offersModel(own, ['own/big'], null, hostHas)).toBe(false);
    expect(offersModel(worker('a'), [], null, hostHas)).toBe(true);
  });
});

describe('where a run goes', () => {
  it('goes to the least busy worker that offers its model, local first and then by name on a tie', () => {
    const workers = [worker('b'), LOCAL, worker('a')];
    expect(place(workers)).toMatchObject({ ok: true, worker: { name: LOCAL_WORKER_NAME } });
    const busy = (id: string) => (id === LOCAL_WORKER_NAME ? 3 : id === 'a' ? 1 : 0);
    expect(place(workers, { runsOn: busy })).toMatchObject({ ok: true, worker: { name: 'b' } });
  });

  it('goes to the worker the conversation last ran on when it can take it, else elsewhere', () => {
    const workers = [LOCAL, worker('a')];
    expect(place(workers, { preferred: 'a' })).toMatchObject({ ok: true, worker: { name: 'a' } });
    const offline = place(workers, { preferred: 'a', isOnline: () => false });
    expect(offline).toMatchObject({ ok: true, worker: { name: LOCAL_WORKER_NAME } });
  });

  it("goes only to a pinned worker, preferring the workspace's order on a tie", () => {
    const pinned: SnapshotWorkspace = { ...UNPINNED, workerIds: ['b', 'a'] };
    const workers = [LOCAL, worker('a'), worker('b')];
    expect(place(workers, { workspace: pinned })).toMatchObject({ ok: true, worker: { name: 'b' } });
  });

  it('goes to a worker whose own loop offers the model, and never to one whose own loop does not', () => {
    const workers = [worker(LOCAL_WORKER_NAME, { providers: ['other'] }), worker('own', { models: ['own/big'] })];
    expect(place(workers, { model: 'own/big' })).toMatchObject({ ok: true, worker: { name: 'own' } });
    const refused = place(workers, { model: 'fake/m1' });
    expect(refused).toEqual({
      ok: false,
      failure: ModelFailure.NoWorker,
      message: `No worker can take a run on model "fake/m1". Of the workers, local doesn't offer it; own doesn't offer it.`,
    });
  });

  it('is refused with the most hopeful reason, and says why of each', () => {
    const workers = [
      worker(LOCAL_WORKER_NAME, { enabled: false }),
      worker('a', { enabled: false }),
      worker('b'),
      worker('c', { providers: ['other'] }),
    ];
    const offline = place(workers, { isOnline: () => false });
    expect(offline).toMatchObject({ ok: false, failure: ModelFailure.WorkerOffline });
    expect(offline.ok === false && offline.message).toBe(
      'No worker can take a run on model "fake/m1". Of the workers, local is turned off; a is turned off; b is offline; c doesn\'t offer it.',
    );
    const busy = place(workers, { runsOn: () => 2 });
    expect(busy).toMatchObject({ ok: false, failure: ModelFailure.WorkerBusy });
    expect(busy.ok === false && busy.message).toContain('b is at its limit of 2 concurrent runs');
    expect(place([LOCAL, worker('a')].map((each) => ({ ...each, enabled: false })))).toMatchObject({
      ok: false,
      failure: ModelFailure.WorkerOff,
    });
  });

  it('passes over a worker at its own limit, local included once one is set for it', () => {
    const workers = [worker(LOCAL_WORKER_NAME, { maxConcurrentRuns: 1 }), worker('a'), worker('b')];
    const runsOn = (id: string) => (id === 'b' ? 0 : 1);
    const limitOf = (each: SnapshotWorker) => each.maxConcurrentRuns ?? (each.name === 'a' ? 1 : 5);
    expect(place(workers, { runsOn, limitOf })).toMatchObject({ ok: true, worker: { name: 'b' } });
    // With no limit, local is never full, however many it runs.
    expect(place([LOCAL], { runsOn: () => 100 })).toMatchObject({ ok: true, worker: { name: LOCAL_WORKER_NAME } });
  });

  it("names the workspace's workers when it is pinned, and judges an offline worker by its last hello", () => {
    const pinned: SnapshotWorkspace = { ...UNPINNED, workerIds: ['own'] };
    const workers = [LOCAL, worker('own', { models: ['own/big'] })];
    const refused = place(workers, { workspace: pinned, model: 'own/big', isOnline: () => false });
    expect(refused).toEqual({
      ok: false,
      failure: ModelFailure.WorkerOffline,
      message: `No worker can take a run on model "own/big". Of this workspace's workers, own is offline.`,
    });
  });

  it("is refused when no worker offers a model of a provider the host doesn't have", () => {
    const refused = place([LOCAL, worker('a')], { model: 'claude/sonnet' });
    expect(refused).toEqual({
      ok: false,
      failure: ModelFailure.NoWorker,
      message: `No worker can take a run on model "claude/sonnet". Of the workers, local doesn't offer it; a doesn't offer it.`,
    });
  });

  it('puts a run on its own endpoint only on a worker on the standard loop', () => {
    const workers = [worker(LOCAL_WORKER_NAME, { enabled: false }), worker('own', { models: ['own/big'] })];
    const refused = place(workers, { model: null });
    expect(refused).toMatchObject({ ok: false, failure: ModelFailure.WorkerOff });
    expect(refused.ok === false && refused.message).toContain('a run on its own endpoint');
  });
});
