import type { Snapshot, SnapshotWorker, SnapshotWorkspace } from '../db/snapshot.ts';
import { LOCAL_WORKER_NAME } from '../db/tables/workers.ts';
import { splitModelId } from '../models/naming.ts';
import { ModelFailure } from '../models/openai-error.ts';

// Where a new run goes. A worker either runs the standard loop, calling the host's models through the router, or its
// own loop, which offers models of its own. A run goes to a worker that offers its agent's model, among the workspace's
// pinned workers when it has any: the one its conversation last ran on when that one can take it, else the least busy.

/** What a run is placed by. */
export interface PlacementInput {
  /**
   * The model the agent's run calls, as the agent names it. Null for an agent that calls its own endpoint, or names
   * none: only a worker on the standard loop runs one.
   */
  model: string | null;
  workspace: SnapshotWorkspace;
  /** The workers, `local` included. */
  workers: Snapshot['workers'];
  /**
   * Whether a remote worker's channel is open now. `local` always is.
   *
   * @param workerId - The worker.
   */
  isOnline(workerId: string): boolean;
  /**
   * The models a worker's own loop offers, as its hello said. None while it is offline.
   *
   * @param workerId - The worker.
   */
  offered(workerId: string): readonly string[];
  /**
   * How many runs a worker is running now.
   *
   * @param workerId - The worker, `local`'s id included.
   */
  runsOn(workerId: string): number;
  /**
   * How many runs a worker may run at once.
   *
   * @param worker - The worker, `local` included.
   * @returns The limit, or null for none.
   */
  limitOf(worker: SnapshotWorker): number | null;
  /** The worker the run's conversation last ran on, `local`'s id included. Null for none. */
  preferred: string | null;
  /**
   * Whether the host has a provider or a pool by this name. A worker on the standard loop calls the host's models, so
   * it offers only those.
   *
   * @param name - The name a model id starts with: a provider's, or a pool's when it has no `/`.
   */
  hostHas(name: string): boolean;
}

/** Where a run goes, or why it can't go anywhere. */
export type Placed =
  | { ok: true; worker: SnapshotWorker }
  | {
      ok: false;
      /** The most hopeful of the reasons: busy before offline before off, before none offering the model. */
      failure: ModelFailure;
      message: string;
    };

/** Why one worker can't take a run, in the order {@link Placed} reports them. */
const Refusal = {
  Busy: 'busy',
  Offline: 'offline',
  Off: 'off',
  NotOffered: 'not-offered',
} as const;
type Refusal = (typeof Refusal)[keyof typeof Refusal];

/** The failure each refusal answers with, when it is the most hopeful one. */
const FAILURE_OF: Readonly<Record<Refusal, ModelFailure>> = {
  [Refusal.Busy]: ModelFailure.WorkerBusy,
  [Refusal.Offline]: ModelFailure.WorkerOffline,
  [Refusal.Off]: ModelFailure.WorkerOff,
  [Refusal.NotOffered]: ModelFailure.NoWorker,
};

/**
 * Says whether a worker offers a model.
 *
 * @param worker - The worker.
 * @param own - The models its own loop offers: as its hello said while online, else as its last hello did.
 * @param model - The model the run calls, or null for an agent on its own endpoint or with none.
 * @param hostHas - Whether the host has a provider or a pool by a name.
 * @returns For a worker whose loop offers models, whether it offers this one; for one on the standard loop, whether
 * the host has the model's provider or pool and the worker is given it, or is given none, which is every one.
 */
export function offersModel(
  worker: SnapshotWorker,
  own: readonly string[],
  model: string | null,
  hostHas: (name: string) => boolean,
): boolean {
  if (own.length > 0) {
    return model !== null && own.includes(model);
  }
  if (model === null) {
    return true;
  }
  // `<provider>/<model>` goes by its provider; a name with no `/` is a pool's.
  const source = splitModelId(model)?.providerName ?? model;
  return hostHas(source) && (worker.providers.length === 0 || worker.providers.includes(source));
}

/**
 * Lists the workers a workspace's run may go to, in the order to prefer them when they are as busy.
 *
 * @param workspace - The workspace.
 * @param workers - Every worker.
 * @returns Its pinned workers in its order; with none pinned, every worker, `local` first, then by name.
 */
function candidatesOf(workspace: SnapshotWorkspace, workers: Snapshot['workers']): SnapshotWorker[] {
  if (workspace.workerIds.length > 0) {
    return workspace.workerIds.flatMap((id) => workers.get(id) ?? []);
  }
  const rank = (worker: SnapshotWorker): number => (worker.name === LOCAL_WORKER_NAME ? 0 : 1);
  return [...workers.values()].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

/** What a refused worker is said to be, for the message. */
const SAID: Readonly<Record<Refusal, (name: string, limit: number | null) => string>> = {
  [Refusal.Busy]: (name, limit) => `${name} is at its limit of ${limit} concurrent runs`,
  [Refusal.Offline]: (name) => `${name} is offline`,
  [Refusal.Off]: (name) => `${name} is turned off`,
  [Refusal.NotOffered]: (name) => `${name} doesn't offer it`,
};

/**
 * Says whether a worker runs as many runs as it may.
 *
 * @param worker - The worker.
 * @param input - How many it runs, and its limit.
 * @returns True at its limit; never for a worker with none.
 */
export function isAtLimit(worker: SnapshotWorker, input: Pick<PlacementInput, 'runsOn' | 'limitOf'>): boolean {
  const limit = input.limitOf(worker);
  return limit !== null && input.runsOn(worker.id) >= limit;
}

/**
 * Places a new run on a worker.
 *
 * @param input - The run's model, its workspace, and the workers as they are now.
 * @returns The worker, or the failure and a message that says why each candidate can't take it.
 */
export function placeRun(input: PlacementInput): Placed {
  const { model, workspace } = input;
  const candidates = candidatesOf(workspace, input.workers);
  const refusals: { worker: SnapshotWorker; refusal: Refusal }[] = [];
  const takers: SnapshotWorker[] = [];
  for (const worker of candidates) {
    const isLocal = worker.name === LOCAL_WORKER_NAME;
    const isOnline = isLocal || input.isOnline(worker.id);
    const own = isLocal ? [] : isOnline ? input.offered(worker.id) : worker.models;
    let refusal: Refusal | null = null;
    if (offersModel(worker, own, model, input.hostHas) === false) {
      refusal = Refusal.NotOffered;
    } else if (worker.enabled === false) {
      refusal = Refusal.Off;
    } else if (isOnline === false) {
      refusal = Refusal.Offline;
    } else if (isAtLimit(worker, input)) {
      refusal = Refusal.Busy;
    }
    if (refusal === null) {
      takers.push(worker);
    } else {
      refusals.push({ worker, refusal });
    }
  }
  const preferred = takers.find((worker) => worker.id === input.preferred);
  if (preferred !== undefined) {
    return { ok: true, worker: preferred };
  }
  // The least busy; `reduce` keeps the earlier of two as busy, so the candidates' order breaks a tie.
  const least = takers.reduce<SnapshotWorker | null>(
    (best, worker) => (best === null || input.runsOn(worker.id) < input.runsOn(best.id) ? worker : best),
    null,
  );
  if (least !== null) {
    return { ok: true, worker: least };
  }
  const order = Object.values(Refusal);
  const most = refusals.reduce<Refusal>(
    (best, { refusal }) => (order.indexOf(refusal) < order.indexOf(best) ? refusal : best),
    Refusal.NotOffered,
  );
  const what = model === null ? 'its own endpoint' : `model "${model}"`;
  const where = workspace.workerIds.length > 0 ? "this workspace's workers" : 'the workers';
  const reasons = refusals.map(({ worker, refusal }) => SAID[refusal](worker.name, input.limitOf(worker)));
  const message =
    reasons.length === 0
      ? `No worker can take a run on ${what}: there are none.`
      : `No worker can take a run on ${what}. Of ${where}, ${reasons.join('; ')}.`;
  return { ok: false, failure: FAILURE_OF[most], message };
}
