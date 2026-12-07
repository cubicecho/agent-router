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
- [Sharing one checkout between runs](#sharing-one-checkout-between-runs)
- [Reading a token from the environment in the servers file](#reading-a-token-from-the-environment-in-the-servers-file)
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

A server that fails to start, or has a name like `My Tools`, is left out with one `[worker] leaving out the local server` line on stderr. The worker connects, and runs just lack its tools. Check what started:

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

With no `WORKER_CONFIG`, the worker starts with no servers, so its runs have no tools of the worker's, and it raises no error. A `worker.json` in the current directory isn't found by itself:

```bash
WORKER_CONFIG=./worker.json agent-router-worker
```

Start from the `worker-config.example.json` the package ships: [install and run](01-install.md#a-config-to-start-from).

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

The router sends a worker at most its limit of runs at once: 8 unless an admin set another, or lower when `WORKER_MAX_CONCURRENT_RUNS` says so. Past it, a run goes to another worker or is refused with 503 `worker_busy`, and nothing is recorded or queued, so the app tries again. Raise the limit in the router, or add a worker, for more.

## Sharing one checkout between runs

Every run on a worker sees the same work root and the same git server. Two runs that work in one clone switch each other's branch and commit each other's changes. Give each run a worktree of its own, at `${WORKER_ROOT}/wt/<branch>`, and have it pass `path` to every git tool. `git_set_working_dir` sets one folder for the whole server, so a prompt that uses it moves every other run too. The convention, and a prompt that keeps to it, are in [local servers](local-servers.md#working-on-a-repo).

## Reading a token from the environment in the servers file

`${WORKER_ROOT}` is the only name the servers file fills in. `"GITHUB_PERSONAL_ACCESS_TOKEN": "${GITHUB_TOKEN}"` refuses the file with `servers.github.env.GITHUB_PERSONAL_ACCESS_TOKEN holds ${GITHUB_TOKEN}`, and the worker exits 1. Write the token in the file, and keep the file readable only by the worker's user:

```bash
chmod 600 worker.json
```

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
