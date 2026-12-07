import { describe, expect, it } from 'vitest';
import { WORKER_DEFAULTS } from '../../server/core/defaults.ts';
import type { SnapshotWorker } from '../../server/db/snapshot.ts';
import { LOCAL_WORKER_NAME } from '../../server/db/tables/workers.ts';
import { concurrentRunLimit } from '../../server/workers/limits.ts';
import { createRunPlaces } from '../../server/workers/places.ts';

/**
 * Makes a worker as the snapshot holds it.
 *
 * @param name - Its name, which is its id too.
 * @param maxConcurrentRuns - The limit a person set, or null.
 * @returns The worker.
 */
function worker(name: string, maxConcurrentRuns: number | null): SnapshotWorker {
  return { id: name, name, enabled: true, providers: [], models: [], maxConcurrentRuns };
}

/**
 * Stands in for the registry: what a worker's own machine said.
 *
 * @param own - Its own limit, or null for none.
 * @returns The registry's one method a limit reads.
 */
const said = (own: number | null) => ({ ownRunLimit: () => own });

describe("a worker's limit of concurrent runs", () => {
  it('is the default for a remote worker nobody set one for, and what was set otherwise', () => {
    expect(concurrentRunLimit(worker('box', null), said(null), WORKER_DEFAULTS)).toBe(
      WORKER_DEFAULTS.maxConcurrentRuns,
    );
    expect(concurrentRunLimit(worker('box', 12), said(null), WORKER_DEFAULTS)).toBe(12);
  });

  it("is held lower by the worker's own machine, never higher", () => {
    expect(concurrentRunLimit(worker('box', 12), said(2), WORKER_DEFAULTS)).toBe(2);
    expect(concurrentRunLimit(worker('box', 2), said(12), WORKER_DEFAULTS)).toBe(2);
  });

  it('is none on local unless one is set, whatever a hello says', () => {
    expect(concurrentRunLimit(worker(LOCAL_WORKER_NAME, null), said(1), WORKER_DEFAULTS)).toBeNull();
    expect(concurrentRunLimit(worker(LOCAL_WORKER_NAME, 3), said(1), WORKER_DEFAULTS)).toBe(3);
  });
});

describe('the places runs hold', () => {
  it('count on the worker and in the workspace, and are freed once however often released', () => {
    const places = createRunPlaces();
    const first = places.take('box', 'w1');
    places.take('box', 'w2');
    expect([places.onWorker('box'), places.inWorkspace('w1'), places.inWorkspace('w2')]).toEqual([2, 1, 1]);
    first.release();
    first.release();
    expect([places.onWorker('box'), places.inWorkspace('w1'), places.inWorkspace('w2')]).toEqual([1, 0, 1]);
  });
});
