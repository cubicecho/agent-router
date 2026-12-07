# Install and run a worker

`@cubicecho/agent-router-worker` is agent-router's worker: a program that dials a router with a worker key and runs the agent loops of the workspaces placed on it, with its own MCP servers as their tools. This page covers the command, its environment, a config to start from, and placing a workspace on it.

- [The command](#the-command)
- [Environment](#environment)
- [A config to start from](#a-config-to-start-from)
- [Make a worker and place a workspace on it](#make-a-worker-and-place-a-workspace-on-it)
- [The Docker image](#the-docker-image)
- [As a library](#as-a-library)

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
| `WORKER_ROOT` | `~/agent-router-work` | The work root, where the servers keep clones and worktrees. `${WORKER_ROOT}` in the servers file becomes it. Made when missing. |
| `WORKER_HOST` | the machine's host name | The name the worker gives the router for its machine. Set it in a container. |
| `WORKER_MAX_CONCURRENT_RUNS` | none | The most runs this machine runs at once, a whole number from 1. The worker tells the router, which then sends no more, even where its own limit for the worker is higher. |

`WORKER_CONFIG` and `WORKER_ROOT` take `~`, `~/...`, an absolute path, or one relative to the current directory. A wrong variable or servers file prints `[worker] <what to fix>` and exits 1.

## A config to start from

The worker has no tools of its own: its runs get only the servers `WORKER_CONFIG` names. The package ships `worker-config.example.json`, for agents that work on code:

<!-- worker-config.example.json -->
```json
{
  "servers": {
    "git": {
      "command": "npx",
      "args": ["-y", "@cyanheads/git-mcp-server@2"],
      "env": {
        "MCP_TRANSPORT_TYPE": "stdio",
        "GIT_BASE_DIR": "${WORKER_ROOT}",
        "GIT_AUTHOR_NAME": "<bot name>",
        "GIT_AUTHOR_EMAIL": "<bot email>",
        "GIT_SIGN_COMMITS": "false"
      }
    },
    "files": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "${WORKER_ROOT}"]
    },
    "github": {
      "command": "github-mcp-server",
      "args": ["stdio"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "<token that can push branches and open PRs>" }
    }
  }
}
```

- `git` is [cyanheads/git-mcp-server](https://github.com/cyanheads/git-mcp-server): clone, worktrees, commit, push and the rest, limited to the work root by `GIT_BASE_DIR`. Set the name and email its commits carry.
- `files` is the MCP filesystem server, limited to the work root.
- `github` is [github-mcp-server](https://github.com/github/github-mcp-server), for pull requests. Install it on the worker's machine, and give it a token that can push branches and open pull requests.
- `${WORKER_ROOT}` becomes the work root when the file is read: [local servers](local-servers.md#the-work-root-in-the-file).

Copy it beside the worker, fill in the `<...>` values, and point `WORKER_CONFIG` at the copy:

```bash
cp "$(npm root -g)/@cubicecho/agent-router-worker/worker-config.example.json" ~/worker.json
WORKER_CONFIG=~/worker.json agent-router-worker
```

The first start downloads `git` and `files` through `npx`, which on a slow network can take longer than the 30 seconds a server has to start: the worker then leaves the server out with a `[worker] leaving out the local server` line. To skip the download, install them once with `npm install -g @cyanheads/git-mcp-server@2 @modelcontextprotocol/server-filesystem`, and make their `command` `git-mcp-server` and `mcp-server-filesystem`, without the `-y` and package arguments. How agents should use these servers together is in [local servers](local-servers.md#working-on-a-repo).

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

`ghcr.io/cubicecho/agent-router-worker` (amd64 and arm64) holds the same program with `git`, `ssh` and `npx`, and the example config at `/app/worker-config.example.json`. `WORKER_ROOT` is `/work`, a volume. It doesn't hold `github-mcp-server`: build an image from it that adds the binary, or drop `github` from the config.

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
