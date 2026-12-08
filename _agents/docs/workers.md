# Give agents tools with a worker

A worker is a program on another machine that runs the agent loop and its own MCP servers, so an agent's tools can come from there as well as from its workspace's [mcp-router link](graphql-admin.md#link-a-workspace-to-mcp-router). This page covers making one, letting one ask to join, where runs go, pinning a workspace to workers, giving a worker providers, limiting the runs at once, and what happens to runs when one goes away.

- [Make a worker](#make-a-worker)
- [Start it](#start-it)
- [Let a worker ask to join](#let-a-worker-ask-to-join)
- [Where runs go](#where-runs-go)
- [Pin a workspace](#pin-a-workspace)
- [Give a worker providers](#give-a-worker-providers)
- [See what they offer](#see-what-they-offer)
- [Turn one off](#turn-one-off)
- [Limit the runs at once](#limit-the-runs-at-once)
- [When none can take a run, or one goes away](#when-none-can-take-a-run-or-one-goes-away)

## Make a worker

```bash
gql() {
  curl -s localhost:3100/graphql -H 'content-type: application/json' \
    -H "authorization: Bearer $AGENT_ROUTER_ADMIN_TOKEN" -d "$1"; echo
}
gql '{"query":"mutation { createWorker(name: \"box\") { secret worker { id } } }"}'
```

`secret` is the worker key, shown once. `rotateWorkerKey(id)` replaces it, and the old one stops working at once. A worker can't be deleted while a workspace is pinned to it.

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

## Let a worker ask to join

A worker started with `AGENT_ROUTER_JOIN=1` and no key asks the router to join, and collects its own key once you
approve it. It logs a join code:

```text
[worker] asking http://agent-router.lan:3100 to join as gpu-box, with join code K7QF-3M2X
```

List the requests waiting, then approve one with a name and that code, or reject it:

```bash
gql '{"query":"{ joinRequests { id code host address version servers requestedAt expiresAt } }"}'
gql '{"query":"mutation ($id: UUID!) { approveJoin(id: $id, name: \"gpu-box\", code: \"K7QF-3M2X\") { id name } }","variables":{"id":"<request id>"}}'
gql '{"query":"mutation ($id: UUID!) { rejectJoin(id: $id) }","variables":{"id":"<request id>"}}'
```

`approveJoin` makes the worker as `createWorker` does. The worker collects its key on its next poll, a few seconds
later, saves it in its work root and dials in. The key is handed over once, and made only then: no key is stored.

- **The code.** Compare `code` with the worker's log before approving: it is read from the worker's secret, so a
  request someone else made has another one. The standalone host refuses an approval without the code, or with a wrong
  one. With `SECURE_LOCAL_NET` on, anyone on the network is the admin, so the code is only shown, and a wrong one is
  still refused.
- **Expiry.** A request waits 15 minutes for an admin. Once approved, the worker has another 15 minutes to collect its
  key. Past either, the worker says the request expired and stops; started again, it asks again. A worker approved but
  never collected keeps a key nobody has: delete it, or `rotateWorkerKey`.
- **Limits.** At most 20 requests wait at once; past that, a new one is refused with 429. Each address may ask 10 times
  and collect 60 times a minute, past which it gets 429 with `Retry-After`.
- **The doors.** `POST /workers/join` and `POST /workers/join/collect` are the only worker doors that take no key. A
  collect with a secret no request has answers 404.
- **Finding the router.** A joining worker with no `AGENT_ROUTER_URL` looks for the router over mDNS. Start the router
  with `MDNS_ADVERTISE=1` and it announces itself as `_agent-router._tcp` on its port, under `agent-router on
  <hostname>`, with TXT `txtvers=1` and `v=<version>` and never a secret ([on the local
  network](01-install.md#on-the-local-network)). The worker uses the one router it finds in 5 seconds; finding none, or
  more than one, it exits asking for `AGENT_ROUTER_URL`. mDNS needs the host's network: in Docker, both run with
  `network_mode: host`.

What it doesn't protect against:

- **A spoofed router.** The worker trusts the router at `AGENT_ROUTER_URL`, or the one it found on the network.
  Something that answers at that name, or announces `_agent-router._tcp`, could take its request, give it a key of its
  own and send it runs, as it could a worker started with a key.
- **A sniffed secret.** The join secret crosses plain HTTP, as a worker key does. Someone reading the network could
  collect the key before the worker does. The worker then hears that the key was already collected, and says so
  loudly: delete that worker and let it ask again. Put the router behind HTTPS where the network isn't trusted.

## Where runs go

Every model reaches agents through a worker, and a run goes to a worker that offers its agent's model:

- **A worker on the standard loop** (`local`, or this program as it ships) offers the models of the providers and pools it is given, and its model calls go through the router: a call's body may be up to 32 MB, and its answer keeps the provider's `retry-after`, `retry-after-ms` and `x-ratelimit-*` headers. Given none, it offers every one the router has. A model whose provider or pool the router doesn't have is offered by no worker on this loop.
- **A worker running its own loop** offers the models it lists in its hello, as `<provider>/<model>`, and calls them itself. It takes only runs of agents that name one of them. Workers that list the same models share their runs.

Of the workers that offer the model, and are on, online and below their limit, a run goes to the one its conversation last ran on, else to the least busy. A resumed run stays where it ran. When none can take it, it is refused with 503 and a message that says why of each worker.

## Pin a workspace

A workspace with no workers pinned runs on any worker. Pin it to some, in the order to prefer them, when its runs need their machines' repos or servers:

```bash
gql '{"query":"mutation ($w: UUID!, $k: [UUID!]!) { setWorkspaceWorkers(workspaceId: $w, workerIds: $k) { id } }",
      "variables":{"w":"<workspace id>","k":["<worker id>"]}}'
```

Include `local`'s id to let its runs run inside the router too. An empty list unpins it. `workspace { workers { position worker { name } } }` reads them.

## Give a worker providers

```bash
gql '{"query":"mutation ($id: UUID!) { attachProvider(workerId: $id, name: \"gufo\") { providers { name } } }","variables":{"id":"<worker id>"}}'
```

The name is a provider's or a pool's, as a model id starts. The first one given narrows the worker to it; `detachProvider` takes one back, and taking the last gives it every one again. A worker running its own loop reads none of these.

## See what they offer

```bash
gql '{"query":"{ workers { id name online localServers host version models enabled providers { name } lastSeenAt } }"}'
gql '{"query":"{ offeredModels { ref contextLength available workers { name } } }"}'
```

Select `id` whenever you select `online` or `localServers`. `local` is the built-in worker inside the router: always online, with no servers.

`models` is what a worker running its own loop listed in its last hello; empty on the standard loop. `offeredModels` is the catalog an agent picks its model from: each model, the workers that offer it, and whether one of them can take a run now. A provider's models are listed when the host can list them. A run's own `model` says what it called.

Every agent of the workspace reaches all the worker's servers, as `<server>__<tool>`. A request narrows them with `agent_core.servers`. A question one of them asks goes to whoever called the agent, as [on `/v1`](openai-endpoint.md#questions-a-tool-asks) or [on `/mcp`](mcp.md#questions-a-tool-asks).

## Turn one off

`setWorkerEnabled` turns a worker on or off, `local` included. Off, it takes no new run: the run goes to another worker that offers its model, or is refused. Its pins and providers stay. Runs already going carry on. Turn `local` off to make sure no agent loop runs inside the router:

```bash
gql '{"query":"mutation ($id: UUID!) { setWorkerEnabled(id: $id, enabled: false) { name enabled } }","variables":{"id":"<local id>"}}'
```

## Limit the runs at once

A remote worker runs at most 8 runs at once, and `local` has no limit. `setWorkerMaxConcurrentRuns` sets another limit for one, `local` included; null puts it back. A worker's own machine may hold it lower with `WORKER_MAX_CONCURRENT_RUNS`, which it says when it dials in, never higher. A workspace's `maxConcurrentRuns` caps its runs on every worker together; null, the default, is no limit. A copied workspace keeps it.

```bash
gql '{"query":"mutation ($id: UUID!) { setWorkerMaxConcurrentRuns(id: $id, maxConcurrentRuns: 4) { name concurrentRunLimit } }","variables":{"id":"<worker id>"}}'
gql '{"query":"mutation ($id: UUID!) { updateWorkspace(where: { id: { eq: $id } }, set: { maxConcurrentRuns: 2 }) { slug maxConcurrentRuns } }","variables":{"id":"<workspace id>"}}'
gql '{"query":"{ workers { id name concurrentRuns concurrentRunLimit } }"}'
```

A worker at its limit is passed over. A run past its workspace's limit is refused with 503 `workspace_busy`, and nothing is recorded. A run waiting on its app counts toward neither limit, and its resume is refused the same way while either is full, leaving it waiting. Runs are counted in the router's process, as they go. Select `id` with `concurrentRuns` or `concurrentRunLimit`.

## When none can take a run, or one goes away

A refusal's code is the most hopeful reason among the workers that might have taken it, and the run is not recorded:

| Code | The best of them |
| --- | --- |
| 503 `worker_busy` | is at its limit of runs at once ([Limit the runs at once](#limit-the-runs-at-once)) |
| 503 `worker_offline` | is offline |
| 503 `worker_off` | is turned off |
| 503 `no_worker` | none offers the agent's model |

| What happens | The run |
| --- | --- |
| Its worker's channel drops, and it dials back within 60 seconds | carries on |
| It stays away longer | fails, `worker <name> went away` |
| It restarts | fails at once, `worker <name> restarted, and lost the run` |
