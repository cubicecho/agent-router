import type { WorkerSettings } from '../core/defaults.ts';
import type { SnapshotWorker } from '../db/snapshot.ts';
import { LOCAL_WORKER_NAME } from '../db/tables/workers.ts';
import type { WorkerRegistry } from './registry.ts';

/**
 * Says how many runs a worker may run at once.
 *
 * @param worker - The worker.
 * @param registry - What each remote worker said in its hello.
 * @param settings - The limit of a remote worker nobody set one for.
 * @returns The limit, or null for none: `local`, with none set.
 *
 * @remarks
 * A person sets the limit, and a remote worker's own machine may hold it lower, never higher.
 */
export function concurrentRunLimit(
  worker: SnapshotWorker,
  registry: Pick<WorkerRegistry, 'ownRunLimit'>,
  settings: Pick<WorkerSettings, 'maxConcurrentRuns'>,
): number | null {
  if (worker.name === LOCAL_WORKER_NAME) {
    return worker.maxConcurrentRuns;
  }
  const set = worker.maxConcurrentRuns ?? settings.maxConcurrentRuns;
  const own = registry.ownRunLimit(worker.id);
  return own === null ? set : Math.min(set, own);
}
