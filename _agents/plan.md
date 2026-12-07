# agent-router: the plan

agent-router is ai-router's agent half, taken out as a **server package with no UI**: agents and their
revisions, runs, conversations, the agent loop, workspaces and workers. It runs no process of its own. A host app
(ai-router, for now) applies its migrations, mounts its routes, merges its GraphQL schema with the others', and hands
it the models and tools it calls through ports.

ai-router stays the whole combination for now: this is a copy, and ai-router keeps its own code until it switches to
depending on this package. Later, llm-router and mcp-router can become packages of the same shape, and ai-router a
thin host that merges their finished schemas.

Status (2026-11-27): **steps 1 to 4 are built.** The runner, the worker program, the tables and their migration, the
snapshot slice, `agents/`, `workers/` and `workspaces/` behind the ports, the entry point, and the package's own
GraphQL schema with its permissions, with their tests on a test host.

**The MVP runs on its own** (step 4b): `server/standalone/` is a minimal host, booted by `server/index.ts` (`npm start`),
so agent-router serves `/graphql`, `/v1`, `/mcp`, `/runs` and `/workers` without ai-router. Integration with ai-router
(step 5) comes after.

## What moved here

The folders keep ai-router's names, so a host can switch to this package file for file.

| From ai-router | Here | Notes |
| --- | --- | --- |
| `server/agents/` | `server/agents/` | all of it |
| `server/runner/` | `server/runner/` | as it was |
| `server/workers/` | `server/workers/` | all of it |
| `server/workspaces/` | `server/workspaces/` | its keys, worker, copy and switches; a workspace's server entries stay with tools |
| the parts of `server/graphql/` these use | `server/graphql/` | building this package's schema, its abilities and permissions, write guards, database errors |
| `worker/`, `scripts/worker-package.ts` | `worker/`, `scripts/` | the worker program and its package |
| the agent tables | `server/db/tables/` | `agents`, `agent_revisions`, `runs`, `run_events`, `conversations`, `workers`, `workspaces`, `workspace_agents`, `workspace_keys` and the two per-agent switch tables |
| `server/auth/caller.ts`, `keys.ts` | `server/auth/` | keys and callers; a person's session through the people port |
| the helpers agents used from `models/` and `tools/` | `server/models/`, `server/tools/` | `naming.ts`, `openai-error.ts`, `SESSION_HEADER`, tool naming and results, and the narrowed `ToolServices` |
| the parts of `server/core/` these use | `server/core/` | copied, not shared, until a common package earns its keep |
| their tests | `tests/` | on a test host (`tests/fake-host.ts`): a scripted model, and the stdio fixture behind the tools port |

## What stays in the host

- **Models:** providers, pools, the balancer, forwarding, usage, prices.
- **Tools:** MCP servers, installs, instances, `run-as-child`, secrets, workspace server entries, activity.
- **People:** better-auth, users, sessions, SSO, user roles, the router's settings row.
- **The UI,** the admin server, and merging the packages' GraphQL schemas.

## The ports: what the host hands agent-router

All of them are in `server/ports.ts`, as `AgentRouterPorts`.

- **`models`:** `fetchFor(attribution)`, the `fetch` a run's model calls go through, and `contextLengthOf(provider,
  model)` for an agent's `/v1/models` entry.
- **`tools`:** `listTools` and `callTool`, the two parts of the host's `ToolServices` a run uses. Questions
  (elicitation) and progress ride on the call's `RunToolCall`.
- **`readHostView`:** the host's providers, pools and servers by name, each workspace's server ids, and the router's
  settings. The snapshot reads it on every rebuild, so the host rebuilds after its own writes that change it.
- **`people`:** who a request's session is, for the host's GraphQL caller (`readCaller`). Workspace and worker keys
  are checked here, against this package's own snapshot.
- **`lifecycle`:** told after a write commits, before the snapshot rebuild, so the host cleans up or copies its own
  rows in code. `workspaceDeleted`, `agentDeleted` and `workerDeleted` follow `deleteWorkspace`, `deleteAgent` and
  `deleteWorker`. `workspaceCopied(fromId, toId, workspaceAgentIds)` follows `copyWorkspace`, which copies only this
  package's rows, so the host copies its server entries; `workspaceAgentIds` maps each of the original's workspace
  agents to the copy's. A failure is logged with `[agent-router]` and the mutation still answers done: its rows are
  already written.

The entry point is `createAgentRouter({ db, ports, overrides?, workerOverrides?, runtime?, now?, snapshot?, workers? })`
in `server/agent-router.ts`. It returns the snapshot host, the run service, the routers for `/v1`, `/mcp`, `/runs`
and `/workers`, and `schema`. A host applies `AGENT_ROUTER_MIGRATIONS` and calls `upgradeStoredAgents(db)` before it.

The same file exports `buildAgentRouterSchema({ db, ports })` (the schema alone, from the database, `readHostView`
and `lifecycle`), the `AgentContext` type its resolvers read, and this package's admin roles and abilities
(`ADMIN_ROLES`, `FIELD_GRANTS`, `abilityFor`, `abilityForRoles`, `canReachField`) for the host's admin server to
union with the other packages'.

## GraphQL: one schema per package, merged by the host

Each package builds and exports its own complete GraphQL schema, and a host merges the finished schemas
([decision 0004](decisions/0004-one-graphql-schema-per-package.md)).

- This package's schema covers agents, revisions, runs, conversations, workers, workspaces, their agents, keys and
  per-agent switches.
- Its resolvers read what they need from `AgentContext` (`server/core/context.ts`): the database, the snapshot host,
  the run service, the caller, and the request, whose abort stops a subscription. A host's context carries this and
  more.
- **Its permissions travel with it.** Nothing here is admin-only; people-only mutations are listed in
  `server/graphql/permissions.ts`, and a run reaches only `FIELD_GRANTS` by its roles, reading only this package's.
- **Fields across packages go away** in the merged schema: `Workspace.serversAggregate`, a revision's, key's or
  worker's `creator` (`createdBy` stays, as a plain id), and filters through a workspace's servers. The host adds them
  back in its links layer (ai-router#75), and its UI queries are rewritten until then.
- **What the host's handler keeps:** Yoga, the operation's depth, alias and cost limits (server-kit's `useOperationLimits`), and the SSE transport of the
  subscription. This package caps only its list sizes, at server-kit's `OPERATION_LIMIT_DEFAULTS`.

## Decisions

The decisions behind this shape are recorded one per file in [`decisions/`](decisions/): the package behind ports
(0001), TypeScript source on Node 26 (0002), migrations per package (0003), one GraphQL schema per package (0004), no
foreign key across packages (0005), workspaces owned here (0006), admin roles per package (0007), the standalone host
(0008), and its one mcp-router link per workspace (0009).

## Order of work

1. The scaffold: package.json, tsconfig, Biome, Vitest, and the `core` subset. **Done.**
2. `runner/` and `worker/`, which move almost as they are. **Done.**
3. The tables and their migration, the snapshot slice, then `agents/` and `workers/` behind the ports, with their tests
   on a test host. **Done.**
4. The package's own GraphQL schema: `agents/resolvers.ts`, `run-resolvers.ts`, `workers/resolvers.ts`,
   `workspaces/`, the write guards and hooks, casl permissions, and the deletes and the copy that call `lifecycle`. A
   small host in the tests stitches it with a stand-in. **Done.**
4b. The MVP: a standalone host in this package, so it runs on its own. Its ports are as small as they can be: models
   are providers the admin sets on `/graphql`, kept in the host's own table with their keys encrypted (no pools, usage
   or health); a workspace's servers are those of its one mcp-router link ([0009](decisions/0009-one-mcp-router-link-per-workspace.md)); people are one admin, on `SECURE_LOCAL_NET` or `AGENT_ROUTER_ADMIN_TOKEN`;
   lifecycle calls are logged no-ops. An HTTP test (`tests/standalone/`) runs an agent on `/v1`, streamed and not, and
   on a remote worker calling a tool on its own server. **Done.**
5. Later, in ai-router: depend on this package, delete the copies, implement the ports over its own areas, and compare
   the merged schema with today's.

## Left over from step 4

- **`cancelRun` without a reason says "Cancelled by a person."** It named the person in ai-router, from the users
  table, which is the host's. A `people` lookup of a name would bring it back, if it is missed.
- **The admin server and workspace instances keep their tests in ai-router**, as in step 3: they need its tools area.
  Elicitation and agents calling agents are tested here, the test host reaching the router's own `/mcp`.
- **drizzle-graphql warns at build** that `workspaceKeys.hash` is excluded and required. Its inserts are reserved, so
  no generated insert exists; ai-router's build says the same.

## The standalone host (step 4b)

Why it is in the package, what it leaves out, and its advisory lock:
[decision 0008](decisions/0008-standalone-host-in-the-package.md). How its workspaces reach mcp-router's servers:
[decision 0009](decisions/0009-one-mcp-router-link-per-workspace.md). Passing the link to workers so they call servers
directly is #53.
