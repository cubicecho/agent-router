import { errorMessage } from '../server/core/error-message.ts';
import { readWorkerSetup, type WorkerSetup } from './config.ts';
import { runWorkerProgram } from './program.ts';

/** Exits with this when the worker can't start or go on, or is stopped twice. */
const EXIT_FAILED = 1;

let setup: WorkerSetup;
try {
  setup = readWorkerSetup(process.env);
} catch (error) {
  console.error(`[worker] ${errorMessage(error)}`);
  process.exit(EXIT_FAILED);
}

const stopping = new AbortController();
/**
 * Stops the worker: its runs are finished as failed, its servers closed. A second signal exits at once.
 *
 * @param signal - What arrived.
 */
const stop = (signal: NodeJS.Signals): void => {
  if (stopping.signal.aborted) {
    process.exit(EXIT_FAILED);
  }
  console.log(`[worker] ${signal}: stopping`);
  stopping.abort();
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

try {
  await runWorkerProgram(setup, { signal: stopping.signal });
} catch (error) {
  console.error(`[worker] ${errorMessage(error)}`);
  process.exit(EXIT_FAILED);
}
console.log('[worker] stopped');
process.exit(0);
