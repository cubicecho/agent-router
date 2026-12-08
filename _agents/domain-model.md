# Domain model

What agent-router is made of: its concepts, who may change them, and what always holds. It describes the code **as it
is on this branch**; a commit that changes a concept, an actor or an invariant updates it. Use these terms, and only
these, in code, tests, docs and reviews.

## Purpose

Apps run agents as if they were models, and the router keeps the agents, the history and a record of every run. Goals,
users and non-goals are in [vision.md](vision.md); where the code is, in [map.md](map.md).

## Flow

```
app request (/v1 or /mcp, workspace key)
  → workspace → workspace agent → agent's live revision
  → layers (router, agent, request) + reach (the servers it may use)
  → placement on a worker → a stretch of the agent loop
      → model calls through the host's models
      → tool calls: linked/host servers through the router, the worker's local servers, or app tools handed back
  → run events and the run's record → the answer
```

- **An app runs an agent:** it names the agent as its `model` on `/v1/chat/completions`, or calls it as a tool on
  `/mcp`. The router checks the key against the snapshot, resolves the run's layers, places it on a worker, and records
  the run and its events as the loop goes.
- **An app carries a chat on:** it sends `X-Conversation-Id`, and the router keeps the transcript, so the app sends
  only new messages.
- **An app's own tools:** the run hands their calls back and waits; the app's next request answers them and resumes it.
- **A person administers:** on `/graphql`, agents and revisions, workspaces, their agents, keys, workers and switches.
- **A worker dials in** on `/workers` with its worker key, says what it offers, and takes the stretches placed on it.
- **A worker with no key asks to join** on `/workers/join`; a person approves it on `/graphql`, and the worker
  collects its key on `/workers/join/collect`, once. Given no router address, it first looks for the one router
  announcing `_agent-router._tcp` on the local network, which the standalone host does while `MDNS_ADVERTISE` is on.

Dependencies point from the package to its host only through ports: the host knows the package's exports, and the
package knows the host only as `AgentRouterPorts`.

## Actors

Who can change things, and through what (`Caller` in `server/core/context.ts`).

| Actor | Is | Reaches the system through | May change |
| --- | --- | --- | --- |
| Person | someone the host signed in (the standalone host: its one admin) | `/graphql`, with the host's session (`people` port) | agents, revisions, workspaces, workspace agents, keys, workers, pins and switches; cancels runs |
| App | a program holding a workspace key | `/v1`, `/mcp` and `/runs` | starts, resumes and cancels its workspace's runs; its conversations, by using them |
| Run | an agent's run reaching back into the host's admin server | the host's admin server, with the roles its workspace's entry grants (`RunCaller`) | only the fields `FIELD_GRANTS` gives its roles; saves revisions as drafts, discards only its own drafts |
| Worker | a worker program on another machine | `/workers`, with its worker key (`WorkerCaller`); with none, only the two join doors | what it says about itself (host, version, models, local servers, its own run limit); the runs placed on it, by their events and answers; its own join request, and collecting its key |
| Host | the app that mounts the package | the ports it hands in | its own rows, told by `lifecycle`; the snapshot's host view, by rebuilding it |
| The router | this package's own code | — | runs, run events and conversations, which no one else writes; expires waiting runs, fails runs left by a restart, prunes old runs and idle conversations |

## Lifecycles

### Run

```
          ┌──────────── hands app tool calls back, or a server asks a question ───────────┐
          │                                                                               ▼
(request) running --answer--> completed                                              waiting
          │  │                                                                          │  │  │
          │  └─ error, timeout, router stopping --> failed      app answers (resume) ───┘  │  │
          └─ cancel, or the app disconnects --> cancelled           cancel --> cancelled ──┘  │
                                                    waited past waitTimeoutHours --> expired ─┘
```

- `running` and `waiting` are the going states (`GOING`); the rest are ended, and an ended run changes no more but for
  retention (deleted after `retentionDays`).
- A run that hands calls back keeps `resume` (its transcript and layers) and the `pendingCallIds` a resume is matched
  by. A resume starts a new **stretch**, which may run on another worker.
- A run waiting on a server's question is **parked**: its loop is held in this process. A restart can't carry a parked
  or running run on, so `recover` fails them at boot ("The router restarted while the run was going.").
- `expireOverdue` expires waiting runs; `cancel` aborts a live loop or ends a waiting run (`server/agents/run.ts`).

### Revision

```
(save) draft --promote--> live --another is promoted--> retired --promote--> live
         └──discard──> (gone)
```

- A person's save goes live at once. A run's save stays a draft unless the agent has `autoPromote` on
  (`savesAsDraft`). Promoting an older revision is a rollback.
- A draft is a revision never promoted and not live (`isDraft`); retired is promoted once and not live now.

### Worker

```
offline --dials in (channel opens) + hello--> online --channel closes--> offline
```

- Online means its channel is open now (`WorkerRegistry.isOnline`); `lastSeenAt`, `host`, `version` and `models` keep
  what its last hello said. `local` is always online.
- `enabled` is separate: an off worker is refused runs, and its workspaces keep it.
- A run on a remote worker that goes away ends failed ("worker <name> went away") unless the worker comes back within
  `reconnectGraceMs` (`server/workers/remote.ts`).

### Conversation

```
(first request with X-Conversation-Id) open --each request and run's end moves expiresAt on--> open
                                       open --idle past expiresAt--> (deleted)
```

## Invariants

| Invariant | Enforced by |
| --- | --- |
| One going run per conversation at a time | unique index `uq_runs_conversation_id_going` |
| A repeated `Idempotency-Key` in a workspace gets the first run's answer, within the window | `uq_runs_workspace_id_idempotency_key`, `runs.requestHash` |
| A run outlives its workspace, agent, revision and worker: it keeps their names | `runs` foreign keys `set null`, beside `workspaceName` and `agentName` |
| Only `local` has no key, and nothing else is named `local` | `ck_workers_local_keyless`, `uq_workers_name` |
| A worker a workspace is pinned to can't be deleted | `workspace_workers.worker_id` `on delete restrict` |
| Only a key's hash is kept; the secret exists only in the answer that made it | `workspace_keys.hash`, `workers.key_hash` |
| A join request's key is handed over once, made when it is collected; only the join secret's hash is kept | `collectJoin` (`server/workers/joins.ts`), `worker_join_requests.secret_hash` |
| A join request has its worker from its approval on, and only then; deleting the worker deletes it | `ck_worker_join_requests_worker`, `worker_join_requests.worker_id` `on delete cascade` |
| An agent reaches only its workspace's servers, less those turned off for it; its own `tools.servers` is never read | `resolveRun` (`server/agents/layers.ts`), `loadSnapshot` |
| A request can narrow an agent's servers, never widen them | `narrowedServers` (`server/agents/reach.ts`) |
| An app's prompt parts never overwrite or delete an agent's; they extend or replace one only where it allows | agent-core's `stackAppParts`, called by `resolveRun` |
| A run may discard only drafts its own agent saved for its own workspace | `mayDiscard` (`server/agents/revisions.ts`) |
| A run reaches only `FIELD_GRANTS` by its own package's roles | `server/graphql/permissions.ts`, `abilities.ts` |
| A new mutation is closed until the permissions name it | `server/graphql/permissions.ts` |
| A run's model calls go through the host's models; nothing above the agent layer names an endpoint or a model | `ROUTER_LAYER`, `ModelsPort.fetchFor` |
| Agents calling agents stop at a depth of `RUN_DEFAULTS.maxAgentDepth` | `server/agents/mcp.ts`, `AGENT_DEPTH_META_KEY` |
| A run starts only on a worker that offers its model, is on, online and under its limit, and within its workspace's limit | `placeRun` (`server/workers/placement.ts`), `server/workers/places.ts` |
| No foreign key names a host row | the tables in `server/db/tables/`; [decision 0005](decisions/0005-no-foreign-key-across-packages.md) |
| A host told of a delete or a copy never undoes it | `tellHost` (`server/graphql/write-guards.ts`) |
| Snapshot rebuilds run one at a time, and each reads the host's view again | `createSnapshotHost` (`server/db/snapshot.ts`) |

## Glossary

Grouped by area, in the order a newcomer meets them.

### Agents

- **Agent:** a model, a prompt and tools defined once, under a name, for any app a workspace allows to run. An app
  picks it by that name as its model. Owner: `agents` table; its content is in its revisions.
- **Agent document:** an agent's definition, a `cubicecho.agent/2` JSON document, stored as received. Owner:
  `agent_revisions.document`; parsed by agent-core's `parseSpec`.
- **Revision (draft, live, retired):** one saved version of an agent. Every save makes one and every earlier one is
  kept. The live one is what runs; a draft has never gone live; a retired one went live before. Owner:
  `agent_revisions`; `agents.live_revision_id`; `server/agents/revisions.ts`.
- **Auto-promote:** a person's choice that an agent's drafts go live without review. Owner: `agents.auto_promote`.
- **Prompt part:** a named piece of an agent's prompt; the document says whether an app may extend or replace it.
  Owner: agent-core's `StackedPrompt`; `agentPartRules`.
- **Layer:** one level a run's agent is resolved from: the router's (its models), the agent's own, and the request's
  (sampling and a narrowing of servers). Higher layers change only what lower ones allow. Owner:
  `server/agents/layers.ts`; `ROUTER_LAYER`, `resolveRun`.

### Workspaces

- **Workspace:** what one app sees: the agents it may run and the servers they reach. It owns nothing it lists. Owner:
  `workspaces`; GraphQL fields in `server/workspaces/`.
- **Workspace agent:** an agent a workspace's apps may run. Removing it changes nothing else. Owner:
  `workspace_agents`.
- **Workspace key (key):** the secret an app sends with every request, which says which workspace it is. Deleting it
  revokes it. Owner: `workspace_keys`; checked in `server/auth/keys.ts`.
- **Server:** an MCP server whose tools a run may call, known by name; a tool is named `<server>__<tool>`. Servers are
  the host's (on the standalone host, those behind a workspace's MCP link), or a worker's local servers. Owner:
  `HostServer` (`server/ports.ts`), `SnapshotServer`.
- **Reach:** the servers a run may use: its workspace's servers, less those turned off for its agent, as the request
  narrowed them. Owner: `reachOf`, `narrowedServers` (`server/agents/reach.ts`).
- **Switch (turned off):** a person's choice that one agent in one workspace doesn't reach a server, or one tool of it.
  Everything is on unless turned off. Owner: `workspace_agent_disabled_servers`, `workspace_agent_disabled_tools`.
- **MCP link:** on the standalone host, a workspace's one mcp-router endpoint and key; its servers are the workspace's
  servers. Owner: `server/standalone/mcp-links.ts`, `mcp-tools.ts`; table `standalone_workspace_mcp`.

### Runs

- **Run:** one agent answering one request from an app: what it was asked, what it did, what it answered, its tokens
  and why it ended. Owner: `runs`; `server/agents/run.ts`.
- **Run status:** `running`, `waiting`, `completed`, `failed`, `cancelled` or `expired` (see Lifecycles). Owner:
  `RunStatus` (`server/db/tables/runs.ts`).
- **Run event:** one thing a run did, in order: a model's output or thinking, a tool call, its result, the end. Read
  live or stored on `/runs`. Owner: `run_events`; agent-core's `RunEvent`; `server/agents/run-bus.ts`.
- **App tool (handed back):** a tool the app sent with its request. The run hands its calls back to the app and waits
  for the answer. Owner: `HandedBackCall`, `RunResume` (`server/db/tables/runs.ts`); pruning against the agent's own
  tools in `server/agents/app-tools.ts`.
- **Question (elicitation):** a server asking the person behind the app something mid-call; the run waits, parked,
  until the app answers or declines. Owner: `RunResume.parked`; reading the answer in `server/agents/elicit.ts`.
- **Conversation:** one chat an app keeps going with one agent, named by its `X-Conversation-Id`, so it sends only new
  messages. Deleted once idle past its time. Owner: `conversations`; `server/agents/conversation.ts`.
- **Session:** runs of one workspace the app said belong together (the conversation's key, else `X-Session-Id`). A
  label only. Owner: `runs.session_key`; `server/agents/run-sessions.ts`.
- **Idempotency key:** an app's `Idempotency-Key`, so a repeated request gets the first run's answer. Owner:
  `runs.idempotency_key`, `request_hash`.

### Workers

- **Worker:** where agent loops run. Owner: `workers`; `server/workers/`.
- **Local worker (`local`):** the built-in worker, inside the router's process. It has no key and no local servers.
  Owner: `LOCAL_WORKER_NAME`; `server/workers/local.ts`.
- **Remote worker:** the worker program (`@cubicecho/agent-router-worker`) on another machine, dialling in with its
  worker key and keeping a channel open. Owner: `server/workers/remote.ts`, `registry.ts`; `worker/`.
- **Worker key:** the secret a remote worker dials in with. Owner: `workers.key_hash`.
- **Join request:** a remote worker with no key asking to join, until a person approves or rejects it and the worker
  hears so. It waits `JOIN_DEFAULTS.expiryMinutes` for a person, and once approved as long again for the worker to
  collect its key. Owner: `worker_join_requests`; `server/workers/joins.ts`, `worker/join.ts`.
- **Join secret, join code:** the secret a joining worker makes and keeps in its work root, which only it can collect
  its key with; and the eight letters read from its hash, which the worker logs and the person gives to approve.
  Owner: `server/core/join.ts`, `worker/saved.ts`.
- **Local server:** an MCP server a remote worker runs for its runs, from its `WORKER_CONFIG`, where `${WORKER_ROOT}`
  is filled in. Owner: `worker/config.ts`, `worker/servers.ts`.
- **Standard loop, own loop:** a worker either runs agent-core's loop, calling models through the router with the
  providers it is given, or its own loop, which offers models of its own. Owner: `workers.models`,
  `worker_providers`; `worker/run.ts`.
- **Pin:** a workspace's choice of the workers its runs go to, in order. With none, any worker that offers the model.
  Owner: `workspace_workers`.
- **Concurrent run limit:** the most runs a worker, or a workspace across all workers, may run at once. A run over it
  is refused, not queued. Owner: `workers.max_concurrent_runs`, `workspaces.max_concurrent_runs`;
  `server/workers/limits.ts`.
- **Placement:** choosing the worker a stretch runs on. Owner: `placeRun` (`server/workers/placement.ts`).

### Hosts

- **Host:** the app that mounts agent-router and owns models, tools and people. Owner: whoever calls
  `createAgentRouter` (`server/agent-router.ts`).
- **Port:** one thing a host hands the package: `models`, `tools`, `readHostView`, `people`, `lifecycle`. Owner:
  `AgentRouterPorts` (`server/ports.ts`).
- **Host view:** the host's providers, pools, servers, each workspace's servers, and the router's settings, as agents
  read them. Owner: `HostView` (`server/ports.ts`).
- **Provider, pool:** a host's source of models, and a group of them; a model is named `<provider or pool>/<model>`.
  Owner: the host; `HostProvider`, `HostPool`.
- **Router settings:** the admin's choices for `/v1`: how many app tools a request may send, and what unlisted fields
  get. Owner: `RouterSettings` (`server/core/defaults.ts`), from the host view.
- **Standalone host:** the minimal host in this repo, so agent-router runs on its own: one admin, providers on
  `/graphql`, an MCP link per workspace. Owner: `server/standalone/`.

### Internals

- **Snapshot:** an in-memory copy of everything a request reads (workspaces, keys, workers, agents with their live
  documents and reach, and the host view), rebuilt after each write. Owner: `server/db/snapshot.ts`.
- **Stretch:** one stretch of a run's loop, from its start or resume to its end or wait; the unit placed on a worker.
  Owner: `server/runner/` (the assignment), `server/workers/places.ts`.
- **Caller:** who a request is: `user`, `workspace`, `run` or `worker`. Owner: `Caller` (`server/core/context.ts`).
- **Admin roles:** this package's roles for runs reaching the admin server: `agents:read`, `agents:manage`,
  `runs:read`. Owner: `server/core/admin-roles.ts`.
- **Lifecycle call:** telling the host of a delete or a copy, after the commit. Owner: `LifecyclePort`, `tellHost`.

## Explain test

A person defines an **agent** on `/graphql`; each save is a **revision**, and the live one runs. They make a
**workspace**, let it run the agent (a **workspace agent**), and give an app a **workspace key**. The app names the
agent as its model on `/v1`, or calls it on `/mcp`, and starts a **run**. The router resolves the run's **layers**,
works out its **reach** from the workspace's **servers** less any **switch** turned off, and **places** a **stretch**
on a **worker** (the **local worker**, or a **remote worker** with its **local servers**) under the **concurrent run
limits**. The loop calls models through the **host**'s `models` **port** and tools through the router or the worker,
writes **run events**, and ends the run `completed`, `failed` or `cancelled`, or leaves it `waiting` on **app tools**
or a **question** until the app answers or it `expired`. A **conversation** keeps the transcript between runs. Every
request reads the **snapshot**, which the router rebuilds after a write, reading the **host view** again.
