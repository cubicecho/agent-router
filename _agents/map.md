# Map

Where things are in agent-router. It describes the code as it is on this branch. What the concepts are is in
[domain-model.md](domain-model.md); why it is shaped this way, in [decisions/](decisions/).

## Running pieces

```mermaid
flowchart LR
  app[App] -->|/v1, /mcp, /runs + workspace key| router[agent-router in a host]
  person[Person / ai-router UI] -->|/graphql| router
  worker[Remote worker] -->|/workers channel + worker key| router
  router -->|SQL| db[(Postgres)]
  router -->|models port: OpenAI-compatible| providers[Model providers]
  router -->|tools port: MCP| mcp[mcp-router /mcp/w/slug]
  worker -->|stdio / HTTP| local[Its local MCP servers]
```

The host is the standalone host (`server/standalone/`) or another app that mounts the package. The `local` worker runs
loops inside the router's process.

## Packages

| Package | Is | Depends on |
| --- | --- | --- |
| `@cubicecho/agent-router` (the root, private) | the server package (`.`) and the standalone host; TypeScript source on Node 26 | `@cubicecho/agent-core`, `@cubicecho/server-kit`, `@cubicecho/mcp-host`, `@cubicecho/graphql-mcp`; the standalone host's announcement: `@cubicecho/discovery-core`, `@cubicecho/provider-discovery`, `bonjour-service` |
| `@cubicecho/agent-router-worker` (`worker/`, built into `dist-worker/`) | the worker program, as a command and a library; Node 22 | `@cubicecho/agent-core` (peer), `@cubicecho/discovery-core` and `bonjour-service` (finding the router), with `server/core`, `server/runner` and `server/tools` bundled in |

## Folders

Each folder may import only what its row says (the layering a host relies on to switch to this package file for file).

| Folder | Holds | May import |
| --- | --- | --- |
| `server/core/` | config, defaults, wire constants, the caught-error reader the worker shares, name rules, the settings' rules, concurrent-run limits' rules, this package's admin roles, callers and `AgentContext` | nothing here, except types for `context.ts` |
| `server/ports.ts` | what the host hands this package: models, tools, its routing view, people, lifecycle | `core`, `tools/api` |
| `server/db/` | the tables, their relations, the migration location, the snapshot | `core`, `ports` |
| `server/auth/` | workspace and worker keys, and reading callers | `core`, `db`, `ports` |
| `server/models/`, `server/tools/` | the small helpers agents use from the host's areas: model and tool naming, the session header, OpenAI errors, tool results, the narrowed `ToolServices` | `core` |
| `server/runner/` | the agent loop of one stretch of a run, from a JSON assignment, through its ports | `core` (a test keeps it so) |
| `server/workers/` | where a stretch executes: `local` in process, remote workers' registry, placement and limits, runs and doors, join requests, and workers' GraphQL fields | `core`, `db`, `auth`, `runner`, `models`, `agents/routes` (for express's body error words), `graphql/object-type`, `graphql/selected-id`, `graphql/write-guards` |
| `server/agents/` | revisions, layers, reach, runs, conversations, `/v1`, `/runs`, `/mcp`, and their GraphQL fields | all of the above, and `graphql/object-type`, `graphql/selected-id`, `graphql/write-guards` |
| `server/workspaces/` | workspaces' keys, worker pins, copy and per-agent switches, as GraphQL fields | all of the above |
| `server/graphql/` | this package's schema: building it, its abilities and permissions, write guards, database errors | everything here |
| `server/agent-router.ts` | the entry point a host calls, and what it exports | everything |
| `server/standalone/` | the standalone host: env config, its LAN announcement, its providers and MCP links tables and their `/graphql` fields, providers as the models port, the MCP links as the tools port, the admin as people, Postgres, `/graphql` with operation limits, the Express app | everything here; nothing in the package imports it |
| `server/index.ts` | boot for the standalone host (`npm start`) | `standalone`, `agent-router` |
| `worker/` | the worker program, its channel to the router, joining, finding the router on the LAN, and its local servers; its package's `README.md`, `_agents/docs/` and `worker-config.example.json` | `server/core`, `server/runner`, `server/tools` |
| `scripts/` | building the worker package | |
| `tests/` | Vitest, on PGlite with the real migrations and the test host (`tests/fake-host.ts`); `worker-consumer/`, which CI runs against the packed worker | |
| `_agents/` | these notes and the plan; `_agents/docs/` is the standalone host's user docs | |
| `drizzle/` | this package's migrations | |
| `drizzle-standalone/` | the standalone host's own migrations (providers, MCP links), applied after the package's | |

## Entry points

| Entry | Starts or exposes |
| --- | --- |
| `server/agent-router.ts` | the package's public exports (`.`), with `createAgentRouter`, which a host calls |
| `server/index.ts` | the standalone host (`npm start`, `npm run dev`) |
| `server/standalone/app.ts` | the standalone host's routes: `/graphql`, `/v1`, `/mcp`, `/runs`, `/workers`, `/healthz` |
| `server/agents/routes.ts`, `mcp.ts`, `run-records.ts` | `/v1`, `/mcp` and `/runs`, as routers a host mounts |
| `server/workers/routes.ts` | `/workers`: a worker's channel, hello, and its runs' tools, questions, events and finish; the join doors from `join-routes.ts` |
| `worker/index.ts` | the worker command (`npm run worker`), which runs `worker/program.ts`: its key, joining for one, then the worker |
| `worker/lib.ts` | the worker package's library exports (`./worker`) |

## Outside systems

| System | Direction | Through |
| --- | --- | --- |
| Postgres 18 (PGlite in tests) | read and write | `server/db/client.ts`; the standalone host's boot and advisory lock in `server/standalone/database.ts` |
| Model providers (OpenAI-compatible) | out | the `models` port; on the standalone host `server/standalone/models.ts`, `providers.ts` |
| mcp-router | out: lists and calls tools of a workspace's linked endpoint | the `tools` port; on the standalone host `server/standalone/mcp-tools.ts`, `mcp-links.ts` |
| Remote workers | in: they dial `/workers` and keep a channel open | `server/workers/routes.ts`, `registry.ts`, `remote.ts`; the other side is `worker/channel.ts` |
| A worker's local MCP servers | out, from the worker | `worker/servers.ts` |
| Apps | in | `/v1`, `/mcp`, `/runs` |
| The local network (mDNS) | out: the standalone host announces `/v1` as `_llm._tcp` and itself as `_agent-router._tcp`, behind `MDNS_ADVERTISE`; in: a joining worker with no `AGENT_ROUTER_URL` browses `_agent-router._tcp` | `server/standalone/discovery.ts`, through server-kit's `createLanAdvertiser` and discovery-core; `worker/find-router.ts` |
| The host | in process | `server/ports.ts` |

## Generated and vendored

Not edited by hand.

| Path | Made by | In git |
| --- | --- | --- |
| `llms.txt` | `npm run llms` (also part of `npm run check`) | no |
| `_agents/docs/exports/` | `npm run llms`, when the export index would make `llms.txt` too large | no |
| `dist-worker/`, `*.tgz` | `npm run pack:worker` (`build:worker`, then `npm pack`) | no |
| `drizzle/*/` | `npm run db:generate`, after a change to `server/db/tables/` | yes; a shipped one is never edited |
| `drizzle-standalone/*/` | `npm run db:generate`, after a change to `server/standalone/tables.ts` | yes; a shipped one is never edited |
| `CHANGELOG.md`, `package.json`'s version | semantic-release, on `main` | yes; never edited by hand |
