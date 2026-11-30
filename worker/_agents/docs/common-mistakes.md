# Common mistakes with the worker

Each entry is a mistake made running a worker or building on its library, what happens, and the fix.

- [Setting a server's token in the worker's environment](#setting-a-servers-token-in-the-workers-environment)
- [Trusting the start to mean every server started](#trusting-the-start-to-mean-every-server-started)
- [Forgetting WORKER_CONFIG](#forgetting-worker_config)
- [Writing cwd relative to the shell](#writing-cwd-relative-to-the-shell)
- [Giving the worker a workspace key](#giving-the-worker-a-workspace-key)
- [Reading a process that stays up as connected](#reading-a-process-that-stays-up-as-connected)
- [Running two workers on one key](#running-two-workers-on-one-key)
- [Expecting runs to queue](#expecting-runs-to-queue)
- [Expecting open_repo to update a checkout](#expecting-open_repo-to-update-a-checkout)
- [Calling the model without config.fetch](#calling-the-model-without-configfetch)
- [Awaiting executeRun for a throw](#awaiting-executerun-for-a-throw)
- [Reading the config to check it](#reading-the-config-to-check-it)
- [Bundling a second agent-core](#bundling-a-second-agent-core)

## Setting a server's token in the worker's environment

A command server inherits only `PATH`, `HOME`, `LANG`, `TERM` and `USER`. A token exported before `agent-router-worker` never reaches it, so it starts and then fails its calls. Put it in the server's `env`:

```json
{ "servers": { "github": { "command": "github-mcp-server", "args": ["stdio"], "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "ghp_..." } } } }
```

## Trusting the start to mean every server started

A server that fails to start, is named `workdir`, or has a name like `My Tools` is left out with one `[worker] leaving out the local server` line on stderr. The worker connects, and runs just lack its tools. Check what started:

```ts
import { readWorkerConfig, startWorker } from '@cubicecho/agent-router-worker';

const config = readWorkerConfig(process.env);
const worker = await startWorker(config);
const started = new Set(worker.local.listing().map(({ name }) => name));
const missing = Object.keys(config.servers).filter((name) => started.has(name) === false);
if (missing.length > 0) {
  await worker.stop();
  throw new Error(`These servers did not start: ${missing.join(', ')}`);
}
```

## Forgetting WORKER_CONFIG

With no `WORKER_CONFIG`, the worker starts with `workdir` alone and raises no error. A `worker.json` in the current directory isn't found by itself:

```bash
WORKER_CONFIG=./worker.json agent-router-worker
```

## Writing cwd relative to the shell

A server's `cwd` is relative to the folder that holds the config file, not to where the worker was started. `WORKER_CONFIG` itself is relative to where it was started. Write an absolute path, or one from the file:

```json
{ "servers": { "notes": { "command": "npx", "args": ["-y", "some-mcp"], "cwd": "../notes" } } }
```

## Giving the worker a workspace key

A workspace key (`air_`) is refused at boot with `must be a worker key, which starts "aiw_"`. Make a worker and use its `secret`:

```graphql
mutation { createWorker(name: "box") { secret worker { id } } }
```

## Reading a process that stays up as connected

A router that is down and a wrong or rotated key look the same from outside: the process stays up and dials again, waiting up to 30 seconds. The log says `the router answered 401` for a bad key. Wait for the `[worker] connected to` line, or ask the router:

```graphql
{ workers { id name online } }
```

## Running two workers on one key

The router keeps one channel per worker. A second process on the same key takes it, the first dials back and takes it again, and they go on like that about once a second. Make one worker, with its own key, per process.

## Expecting runs to queue

A worker runs 8 at once. The router refuses one past that with 503 `worker_busy`, and nothing is recorded or queued, so the app tries again. Changing `maxRunsAtOnce` in the worker's `settings` doesn't change the router's 8: a lower one makes the worker fail what the router sends past it, with `this worker is busy`. Use a second worker for more.

## Expecting open_repo to update a checkout

`workdir__open_repo` clones once. After that it returns the checkout as the last run left it, `cloned: false`, branch and changes included. Give the agent a tool that runs git, or remove the checkout under `WORKER_ROOT`, to start fresh.

## Calling the model without config.fetch

An assignment's `config.baseUrl` is `http://models.ai-router.invalid/v1`, which no server answers. A custom loop that builds its own client from `baseUrl` alone fails on every call. Pass the run's `fetch`:

```ts
import OpenAI from 'openai';
import type { Runtime } from '@cubicecho/agent-core';

export const firstTurn = ({ config, messages }: Parameters<Runtime['runAgentLoop']>[0]) => {
  const client = new OpenAI({ baseURL: config.baseUrl, apiKey: config.apiKey || 'none', fetch: config.fetch });
  return client.chat.completions.create({ model: 'model' in config ? config.model : '', messages });
};
```

## Awaiting executeRun for a throw

`executeRun` never rejects. A failed loop resolves with `{ ok: false, error }`, so a test that only awaits it passes. Check `ok`:

```ts
import { executeRun, type RunAssignment, type RunPorts } from '@cubicecho/agent-router-worker';
import { runAgentLoop } from '@cubicecho/agent-core';

export async function runOrThrow(assignment: RunAssignment, ports: RunPorts): Promise<string> {
  const outcome = await executeRun(assignment, ports, { runAgentLoop });
  if (outcome.ok === false) {
    throw new Error(outcome.error);
  }
  return String(outcome.messages.at(-1)?.content);
}
```

## Reading the config to check it

`readWorkerConfig` creates `WORKER_ROOT` as it reads, `~/agent-router-work` by default. In a test, point it at a temporary folder:

```ts
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readWorkerConfig } from '@cubicecho/agent-router-worker';

const config = readWorkerConfig({
  AGENT_ROUTER_URL: 'http://router.lan:3100',
  AGENT_ROUTER_WORKER_KEY: 'aiw_test',
  WORKER_ROOT: mkdtempSync(join(tmpdir(), 'worker-')),
});
console.log(config.root);
```

## Bundling a second agent-core

The loop and its types are agent-core's, and it is a peer dependency. A program that bundles or pins another copy runs a loop whose types and errors may not match the ones the worker reads. Install it once, in the range `npm view @cubicecho/agent-router-worker peerDependencies` prints, and check with `npm ls @cubicecho/agent-core`.
