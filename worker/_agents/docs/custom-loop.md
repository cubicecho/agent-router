# Run a worker with your own loop

`startWorker` runs each assignment on agent-core's `runAgentLoop`, or on the one its `runtime` names. This page covers replacing the loop, what a replacement must do, and testing one with `executeRun` and no router.

- [Replace the loop](#replace-the-loop)
- [What a loop must do](#what-a-loop-must-do)
- [Test a loop without a router](#test-a-loop-without-a-router)
- [Other things startWorker takes](#other-things-startworker-takes)

## Replace the loop

<!-- example: examples/custom-loop.ts -->
```ts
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
```

Install `@cubicecho/agent-core` in your program, in the range this package's `peerDependencies` name, so both use one copy.

## What a loop must do

The options are agent-core's `AgentLoopOptions`, and the result its `AgentLoopResult`. A loop that wraps `runAgentLoop` and passes `...options` on does all of this already. One written from scratch must:

- **Call the model through `options.config.fetch`.** `config.baseUrl` is an address nothing answers, and only that `fetch` reaches the router's models. It refuses every other address. A call's body may be up to 32 MB, and its answer keeps the provider's `retry-after`, `retry-after-ms` and `x-ratelimit-*` headers. An agent with an endpoint of its own has its own `baseUrl` and no `fetch`.
- **Run tools through `options.dispatch`,** which knows which tools are the worker's and which the router's. When its answer carries `end`, stop the loop: the call is the app's, handed back.
- **Report through `options.onEvent`,** agent-core's `RunEventInput`s. They are the run's record on the router.
- **Report what the run made.** Return it as `artifacts` and say each one as an `artifact` event: agent-core's `ArtifactLedger` keeps the merge rules, and `artifactEvent` builds the event. Put each dispatch answer's `links` and `artifacts` in it, and whatever your loop reads off a write as a `detected` draft.
- **Tell the model of `options.artifacts.tool`, when set,** the app tool it records what it made with: agent-core's `artifactToolPrompt` is the line. Never call it yourself.
- **Stop on `options.signal`.** It fires on a cancel and when the worker stops. The run is then finished as failed with the reason, whatever the loop returns.
- **Return `messages`, `usage`, `loaded` and `turn`.** A throw fails the run with its message.
- **Offer your models, if you call them yourself.** A loop that calls its model through `options.config.fetch` needs do nothing: the worker offers the router's models, and the router records the model each call asks for. One that calls models of its own passes them to `startWorker` as `models`, each an `OfferedModel` (`{ provider, id }`). The router then sends this worker only runs of agents whose model is one of them, named `<provider>/<id>`, and none other. Run the one `options.config.model` names. Use a provider name every worker serving the same models shares, not the worker's own, so they share the runs.
- **Say the exact model.** A loop that calls a model of its own adds the model it ran to its result as `model`, typed by `LoopRuntime`, and the run records that.

```ts
import type { LoopRuntime, OfferedModel } from '@cubicecho/agent-router-worker';

const models: OfferedModel[] = [{ provider: 'my-provider', id: 'large' }];
const runtime: LoopRuntime = {
  // options.config.model is 'my-provider/large'.
  runAgentLoop: async (options) => ({ ...(await callMyOwnModel(options)), model: 'my-provider/large-2026-01' }),
};
// startWorker(config, { runtime, models })
```

## Test a loop without a router

`executeRun` runs one assignment on a loop, as the worker would, against ports you supply. It never rejects: check `outcome.ok`.

<!-- example: examples/test-loop.ts -->
```ts
import { runAgentLoop, stamp } from '@cubicecho/agent-core';
import { AGENT_SPEC, resolveAgentSpec } from '@cubicecho/agent-core/spec';
import { executeRun, type RunAssignment, type RunPorts, TOOL_ORIGIN_LOCAL } from '@cubicecho/agent-router-worker';

// The address an assignment's model calls carry. Nothing answers it: `modelFetch` does.
const MODELS_BASE_URL = 'http://models.ai-router.invalid/v1';

const assignment: RunAssignment = {
  runId: 'run-1',
  config: resolveAgentSpec([{ spec: AGENT_SPEC, endpoint: { baseUrl: MODELS_BASE_URL }, model: { model: 'fake/m1' } }]),
  prompt: [],
  messages: [{ role: 'user', content: 'What is in the work root?' }],
  loaded: [],
  tools: [{ type: 'function', function: { name: 'files__list_directory', parameters: { type: 'object' } } }],
  catalog: [
    { id: 'files', label: 'files', tools: [{ name: 'files__list_directory', description: 'Lists a folder.' }] },
  ],
  targets: { files__list_directory: { origin: TOOL_ORIGIN_LOCAL, server: 'files', tool: 'list_directory' } },
  appTools: [],
};

/** One streamed chat completion that says `text`. */
const streamed = (text: string): Response => {
  const chunks = [
    { choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  ];
  const lines = chunks.map(
    (chunk) => `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', ...chunk })}`,
  );
  return new Response(`${lines.join('\n\n')}\n\ndata: [DONE]\n\n`, {
    headers: { 'content-type': 'text/event-stream' },
  });
};

let seq = 0;
const ports: RunPorts = {
  modelFetch: async (url) =>
    String(url).endsWith('/chat/completions') ? streamed('Nothing yet.') : new Response('not found', { status: 404 }),
  callRouterTool: async (server, tool) => `${server} has no ${tool} here`,
  callLocalTool: async () => '[FILE] notes.txt',
  publish: (event) => {
    seq += 1;
    return stamp(event, assignment.runId, seq, Date.now());
  },
  signal: new AbortController().signal,
};

const outcome = await executeRun(assignment, ports, { runAgentLoop });
if (outcome.ok === false) {
  throw new Error(outcome.error);
}
console.log(outcome.finishReason, outcome.messages.at(-1)?.content);
```

`RunPorts.elicit` is the router's side of a worker server's question, so a test's ports may leave it out. The worker program asks the router itself, from inside `options.dispatch`.

Set the endpoint's `baseUrl` to exactly `http://models.ai-router.invalid/v1`, as the router's assignments do. `executeRun` hands `modelFetch` only to endpoints at that address, and the loop calls any other directly.

## Other things startWorker takes

`deps` also takes `models`, the models a loop of your own offers, which the hello says; `fetch` for the requests to the router, `baseEnv` for what command servers inherit, and `settings` to change timeouts and limits. The declarations document each field.

```ts
import { readWorkerConfig, startWorker } from '@cubicecho/agent-router-worker';

const worker = await startWorker(readWorkerConfig(process.env), {
  settings: { reconnectMaxMs: 10_000, stopDeadlineMs: 4_000 },
});
console.log(worker.runs.held(), worker.channel.isOpen());
```
