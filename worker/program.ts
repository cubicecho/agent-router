import type { WorkerSetup } from './config.ts';
import { WORKER_PROGRAM_DEFAULTS } from './defaults.ts';
import { joinRouter } from './join.ts';
import { forgetKey, readSavedKey, savedKeyPath } from './saved.ts';
import { type RunningWorker, startWorker, type WorkerDeps } from './worker.ts';

/** The worker program can't go on: the message says why, and what to do. */
export class WorkerStopError extends Error {
  /**
   * @param message - Why, and what to do.
   */
  constructor(message: string) {
    super(message);
    this.name = 'WorkerStopError';
  }
}

/** What the worker program runs with besides its setup. Tests pass stand-ins. */
export interface ProgramDeps extends Omit<WorkerDeps, 'onKeyRefused'> {
  /** Stops the program: its join, or its worker. */
  signal: AbortSignal;
}

/** The key the worker dials in with, and whether it is one it saved when it joined. */
interface ChosenKey {
  key: string;
  isSaved: boolean;
}

/**
 * Picks the key to dial in with: `AGENT_ROUTER_WORKER_KEY`, else the one saved when the worker joined, else a new one,
 * asked for and collected now.
 *
 * @param setup - The worker's setup.
 * @param deps - The fetch, the settings and the signal.
 * @returns The key.
 * @throws WorkerStopError when there is none and the worker may not ask to join.
 */
async function chooseKey(setup: WorkerSetup, deps: ProgramDeps): Promise<ChosenKey> {
  if (setup.key !== null) {
    return { key: setup.key, isSaved: false };
  }
  const saved = readSavedKey(setup.root);
  if (saved !== null) {
    console.log(`[worker] dialling in with the key saved in ${savedKeyPath(setup.root)}`);
    return { key: saved, isSaved: true };
  }
  if (setup.join === false) {
    throw new WorkerStopError(
      'The worker has no key: set AGENT_ROUTER_WORKER_KEY, or AGENT_ROUTER_JOIN=1 to ask the router to join.',
    );
  }
  const key = await joinRouter({
    url: setup.url,
    root: setup.root,
    host: setup.host,
    servers: Object.keys(setup.servers),
    pollMs: deps.settings?.joinPollMs ?? WORKER_PROGRAM_DEFAULTS.joinPollMs,
    signal: deps.signal,
    ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
  });
  return { key, isSaved: true };
}

/**
 * Runs the worker program: picks its key, joining for one when it may, and runs the worker until the signal stops it.
 * When the router refuses a saved key, the worker asks to join again while `AGENT_ROUTER_JOIN` is set, and stops
 * otherwise. A key `AGENT_ROUTER_WORKER_KEY` sets is dialled with however often it is refused, as before joining was.
 *
 * @param setup - The worker's setup.
 * @param deps - The signal, and stand-ins for what the worker talks to.
 * @returns Resolves once the signal has stopped the worker.
 * @throws WorkerStopError or JoinRefusedError when the program can't go on.
 */
export async function runWorkerProgram(setup: WorkerSetup, deps: ProgramDeps): Promise<void> {
  const { signal, ...workerDeps } = deps;
  const stopped = new Promise<'stopped'>((resolve) => {
    signal.addEventListener('abort', () => resolve('stopped'), { once: true });
  });
  while (signal.aborted === false) {
    let chosen: ChosenKey;
    try {
      chosen = await chooseKey(setup, deps);
    } catch (error) {
      if (signal.aborted) {
        return;
      }
      throw error;
    }
    let onKeyRefused = (): void => undefined;
    const refused = new Promise<'refused'>((resolve) => {
      onKeyRefused = () => resolve('refused');
    });
    const worker: RunningWorker = await startWorker(
      { ...setup, key: chosen.key },
      { ...workerDeps, ...(chosen.isSaved ? { onKeyRefused } : {}) },
    );
    console.log(
      `[worker] working in ${setup.root}; servers: ${worker.local
        .listing()
        .map(({ name }) => name)
        .join(', ')}`,
    );
    const outcome = await Promise.race([stopped, refused]);
    await worker.stop();
    if (outcome === 'stopped') {
      return;
    }
    forgetKey(setup.root);
    if (setup.join === false) {
      throw new WorkerStopError(
        `The router refused the key saved in ${savedKeyPath(setup.root)}: its worker was deleted, or its key rotated. ` +
          'The key is deleted. Set AGENT_ROUTER_JOIN=1 to ask to join again, or AGENT_ROUTER_WORKER_KEY to a key.',
      );
    }
    console.warn(
      '[worker] the router refused the saved key: its worker was deleted, or its key rotated. Asking to join again.',
    );
  }
}
