# Install and run a worker

`@cubicecho/agent-router-worker` is agent-router's worker: a program that dials a router with a worker key and runs the agent loops of the workspaces placed on it, with its own MCP servers as their tools. This page covers the command, its environment, and placing a workspace on it.

## The command

```bash
npm install -g @cubicecho/agent-router-worker
AGENT_ROUTER_URL=http://agent-router.lan:3100 \
AGENT_ROUTER_WORKER_KEY=aiw_... \
agent-router-worker
```

Node 22 or later. npm installs the peer dependency `@cubicecho/agent-core` beside it. The worker only makes outbound HTTP requests to the router, so it needs no open port.

Once connected it prints `[worker] connected to <url> as <host>`. SIGTERM or SIGINT stops it: its runs finish as failed with `the worker is stopping`, and its servers are closed. A second signal exits at once.

## Environment

| Variable | Default | What it is |
| --- | --- | --- |
| `AGENT_ROUTER_URL` | required | The router's address. Trailing slashes are dropped. |
| `AGENT_ROUTER_WORKER_KEY` | required | The worker key, which starts `aiw_`. |
| `WORKER_CONFIG` | none | A JSON file of the worker's own servers: [local servers](local-servers.md). |
| `WORKER_ROOT` | `~/agent-router-work` | The folder checkouts go in. Made when missing. |
| `WORKER_HOST` | the machine's host name | The name the worker gives the router for its machine. Set it in a container. |
| `WORKER_MAX_CONCURRENT_RUNS` | none | The most runs this machine runs at once, a whole number from 1. The worker tells the router, which then sends no more, even where its own limit for the worker is higher. |

`WORKER_CONFIG` and `WORKER_ROOT` take `~`, `~/...`, an absolute path, or one relative to the current directory. A wrong variable or servers file prints `[worker] <what to fix>` and exits 1.

## Make a worker and place a workspace on it

The router's admin does this once, on its `/graphql`:

```graphql
mutation {
  createWorker(name: "box") {
    secret # the aiw_ key, shown only here
    worker { id }
  }
}
```

```graphql
mutation ($workspace: UUID!, $worker: UUID!) {
  setWorkspaceWorkers(workspaceId: $workspace, workerIds: [$worker]) { id }
}
```

Every run of that workspace goes to the worker from then on, when it offers the agent's model: this program offers every model of the router's providers, unless the admin gives it some with `attachProvider`. While it is offline, the router refuses them with 503 `worker_offline`. An empty `workerIds` lets the workspace's runs go to any worker.

## The Docker image

`ghcr.io/cubicecho/agent-router-worker` (amd64 and arm64) holds the same program with `git` and `ssh`. `WORKER_ROOT` is `/work`, a volume.

```bash
docker run -d --name agent-router-worker \
  -e AGENT_ROUTER_URL=http://agent-router.lan:3100 \
  -e AGENT_ROUTER_WORKER_KEY=aiw_... \
  -v agent-router-work:/work \
  ghcr.io/cubicecho/agent-router-worker
```

### Name the machine

Inside a container, the host name is the container's id, which names no machine and changes each time the container is
made again. Set `WORKER_HOST` to the machine's name (`-e WORKER_HOST=gpu-box`), or give the container one (`--hostname
gpu-box`, or compose's `hostname:`). Without either, the worker starts with `[worker] WORKER_HOST is unset, so this
worker tells the router it runs on "<id>"…`.

## As a library

To start a worker from a program, with your own agent loop, see [a custom loop](custom-loop.md). The declarations in `types/worker/lib.d.ts` document every export.

```ts
import { readWorkerConfig, startWorker } from '@cubicecho/agent-router-worker';

const worker = await startWorker(readWorkerConfig(process.env));
console.log(worker.local.listing().map(({ name }) => name));
```

`startWorker` resolves once the local servers have started. It dials the router in the background and keeps dialling.
