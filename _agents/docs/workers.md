# Give agents tools with a worker

The standalone host has no MCP servers of its own, so an agent's tools come from a worker: a program on another machine that runs the agent loop and its own MCP servers. This page covers making one, placing a workspace on it, and what happens to runs when it goes away.

## Make a worker

```bash
gql() {
  curl -s localhost:3100/graphql -H 'content-type: application/json' \
    -H "authorization: Bearer $AGENT_ROUTER_ADMIN_TOKEN" -d "$1"; echo
}
gql '{"query":"mutation { createWorker(name: \"box\") { secret worker { id } } }"}'
gql '{"query":"mutation ($w: UUID!, $k: UUID) { setWorkspaceWorker(workspaceId: $w, workerId: $k) { id } }",
      "variables":{"w":"<workspace id>","k":"<worker id>"}}'
```

`secret` is the worker key, shown once. `rotateWorkerKey(id)` replaces it, and the old one stops working at once. A worker can't be deleted while a workspace is on it.

## Start it

On the machine with the tools:

```bash
npm install -g @cubicecho/agent-router-worker
cat > worker.json <<'JSON'
{ "servers": { "files": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/srv/notes"] } } }
JSON
AGENT_ROUTER_URL=http://agent-router.lan:3100 AGENT_ROUTER_WORKER_KEY=aiw_... \
WORKER_CONFIG=./worker.json agent-router-worker
```

In a container, set `WORKER_HOST` to the machine's name: the container's own host name is its id, and that is what the router would show as the worker's `host`.

From a checkout, `npm run worker` is the same program. The package's own pages cover [its environment](https://github.com/cubicecho/agent-router/blob/main/worker/_agents/docs/01-install.md), [its servers](https://github.com/cubicecho/agent-router/blob/main/worker/_agents/docs/local-servers.md) and [a custom loop](https://github.com/cubicecho/agent-router/blob/main/worker/_agents/docs/custom-loop.md).

## See what it offers

```bash
gql '{"query":"{ workers { id name online localServers host version model lastSeenAt } }"}'
```

Select `id` whenever you select `online` or `localServers`. `local` is the built-in worker inside the router: always online, with no servers.

`model` is set only for a worker that runs its own agent loop, with a provider and model set inside it: what its hello said. Such a worker never calls the model in the agent's document. A run's own `model` says what it called.

Every agent of the workspace reaches all the worker's servers, as `<server>__<tool>`. A request narrows them with `agent_core.servers`.

## Turn one off

`setWorkerEnabled` turns a worker on or off, `local` included. Off, a run that would go to it is refused, and the
workspaces on it keep it, so turning it on again restores them. Runs already going carry on. Turn `local` off to make
sure no agent loop runs inside the router:

```bash
gql '{"query":"mutation ($id: UUID!) { setWorkerEnabled(id: $id, enabled: false) { name enabled } }","variables":{"id":"<local id>"}}'
```

`workers { id name enabled }` lists them.

## When it goes away

| What happens | The run |
| --- | --- |
| The worker is offline when a run would start | refused with 503 `worker_offline`, and not recorded |
| The worker is turned off | refused with 503 `worker_off`, and not recorded |
| It has 8 runs going | refused with 503 `worker_busy`, and not recorded |
| Its channel drops, and it dials back within 60 seconds | carries on |
| It stays away longer | fails, `worker <name> went away` |
| It restarts | fails at once, `worker <name> restarted, and lost the run` |
