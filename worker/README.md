<!-- AI agents: read llms.txt and _agents/docs/ for the full, version-matched API. -->

# @cubicecho/agent-router-worker

The worker program of [agent-router](https://github.com/cubicecho/agent-router). It dials a router with a worker key and
runs the agent loops of the workspaces placed on it, with its own MCP servers as their tools.

An agent's tools are often on another machine than its router. Run a worker where the files, repos and programs are,
and the agents of a workspace use them there. It opens no port, and it keeps dialling when the router
goes away. It is a command, and a library for a program that runs a worker with its own agent loop.

## Install

```bash
npm install -g @cubicecho/agent-router-worker
```

Node 22 or later. `@cubicecho/agent-core` is a peer dependency, which npm installs beside it.

## Quick start

Make a worker on the router's `/graphql`, and keep its `secret`:

```graphql
mutation { createWorker(name: "box") { secret worker { id } } }
```

Then start it, on the machine with the tools:

```bash
cat > worker.json <<'JSON'
{ "servers": { "files": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "."] } } }
JSON

AGENT_ROUTER_URL=http://agent-router.lan:3100 \
AGENT_ROUTER_WORKER_KEY=aiw_... \
WORKER_CONFIG=./worker.json \
agent-router-worker
```

Or leave the key out and set `AGENT_ROUTER_JOIN=1`: the worker asks the router to join, logs a join code, and collects its own key once the admin approves it with that code ([ask to join](https://github.com/cubicecho/agent-router/blob/main/worker/_agents/docs/01-install.md#ask-to-join-instead)). Leave `AGENT_ROUTER_URL` out too, and it finds the router on the local network over mDNS ([find the router](https://github.com/cubicecho/agent-router/blob/main/worker/_agents/docs/01-install.md#find-the-router-on-the-local-network)); in Docker that needs `network_mode: host`.

It prints the servers that started, and `connected to` once the router has answered. For agents that work on code, start
from the package's `worker-config.example.json`: a git server, a filesystem server and GitHub's. Pin a workspace to it with
`setWorkspaceWorkers`, and that workspace's runs go there.

## Documentation

- [Install and run](https://github.com/cubicecho/agent-router/blob/main/worker/_agents/docs/01-install.md): the command, its environment, the Docker image
- [Local servers](https://github.com/cubicecho/agent-router/blob/main/worker/_agents/docs/local-servers.md): `WORKER_CONFIG`, `${WORKER_ROOT}`, and working on a repo
- [A custom loop](https://github.com/cubicecho/agent-router/blob/main/worker/_agents/docs/custom-loop.md): the library
- [Common mistakes](https://github.com/cubicecho/agent-router/blob/main/worker/_agents/docs/common-mistakes.md)
- [`llms.txt`](https://cdn.jsdelivr.net/npm/@cubicecho/agent-router-worker/llms.txt), the index of these for agents
- [Changelog](https://github.com/cubicecho/agent-router/blob/main/CHANGELOG.md)

## License

[MIT](https://github.com/cubicecho/agent-router/blob/main/LICENSE)
