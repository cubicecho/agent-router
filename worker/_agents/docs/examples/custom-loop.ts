import { type Runtime, runAgentLoop } from '@cubicecho/agent-core';
import { readWorkerConfig, startWorker } from '@cubicecho/agent-router-worker';

// agent-core's loop, with a line logged for each turn.
const runtime: Pick<Runtime, 'runAgentLoop'> = {
  runAgentLoop: (options) =>
    runAgentLoop({
      ...options,
      onTurn: (reply, turn) => console.log(`run ${options.session}, turn ${turn}: ${reply.finishReason}`),
    }),
};

const worker = await startWorker(readWorkerConfig(process.env), { runtime });

const stop = async (): Promise<void> => {
  await worker.stop();
  process.exit(0);
};
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
