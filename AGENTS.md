# AGENTS.md — agent-router

agent-router is ai-router's agent half, taken out as a **server package with no UI**: agents and their revisions,
runs, conversations, the agent loop, workspaces and workers. A host app mounts its routes, merges its GraphQL schema
with the others', applies its migrations, and hands it models and tools through ports.

## Commands

```bash
npm start            # the standalone host: DATABASE_URL, AGENT_ROUTER_SECRET_KEY, SECURE_LOCAL_NET (_agents/docs/01-install.md)
npm run dev          # the same, restarting on a change
npm run db:up        # a dev Postgres on 127.0.0.1:5441
npm run check        # codegen, biome (which writes its fixes), tsc, then the docs checks
npm test             # vitest, on PGlite with the real migrations and the test host (tests/fake-host.ts)
npm run db:generate  # the next migrations after a table change, the package's and the standalone host's; commit them
npm run worker       # the worker program, from this checkout
npm run pack:worker  # the worker package's tarball, built in dist-worker/
npm run llms         # llms.txt from _agents/docs/; gitignored
npm run docs:check   # the root's pages, links and README
npm run docs:check:worker  # the same for the built worker package; run pack:worker first
```

Node 26, TypeScript source run as it is, ESM, on Postgres 18 (PGlite 0.5 in tests). What every cubicecho backend shares (errors, operation limits, the logger, health, shutdown, database boot, columns, the schema checks) comes from `@cubicecho/server-kit`, and is not copied here. The worker package is the only thing built, and runs on Node 22.

## Layout

The same folders as ai-router's `server/`, so the host can switch to this package file for file.

| Folder | Holds | May import |
| --- | --- | --- |
| `server/core/` | config, defaults, wire constants, the caught-error reader the worker shares, name rules, the settings' rules, this package's admin roles, callers and `AgentContext` | nothing here, except types for `context.ts` |
| `server/ports.ts` | what the host hands this package: models, tools, its routing view, people, lifecycle | `core`, `tools/api` |
| `server/db/` | the tables, their relations, the migration location, the snapshot slice | `core`, `ports` |
| `server/auth/` | workspace and worker keys, and reading callers | `core`, `db`, `ports` |
| `server/models/`, `server/tools/` | the small helpers agents use from the host's areas: model and tool naming, OpenAI errors, tool results, the narrowed `ToolServices` | `core` |
| `server/runner/` | the agent loop of one stretch of a run, from a JSON assignment, through its ports | `core` (a test keeps it so) |
| `server/workers/` | where a run's loop executes: `local` in process, remote workers' registry, runs and doors, and workers' GraphQL fields | `core`, `db`, `auth`, `runner`, `models`, `agents/routes` (for express's body error words), `graphql/object-type`, `graphql/selected-id`, `graphql/write-guards` |
| `server/agents/` | revisions, layers, reach, runs, conversations, `/v1`, `/runs`, `/mcp`, and their GraphQL fields | all of the above, and `graphql/object-type`, `graphql/selected-id`, `graphql/write-guards` |
| `server/workspaces/` | workspaces' keys, worker, copy and per-agent switches, as GraphQL fields | all of the above |
| `server/graphql/` | this package's schema: building it, its abilities and permissions, write guards, database errors | everything here |
| `server/agent-router.ts` | the entry point a host calls, and what it exports | everything |
| `server/standalone/` | the MVP's minimal host: env config, its providers table and their `/graphql` fields, providers as the models port, each workspace's mcp-router link as the tools port, the admin as people, Postgres, `/graphql` with operation limits, the Express app | everything here; nothing in the package imports it |
| `server/index.ts` | boot for the standalone host (`npm start`) | `standalone`, `agent-router` |
| `worker/` | the worker program and its local servers; its package's `README.md`, `_agents/docs/` and `worker-config.example.json` | `server/core`, `server/runner`, `server/tools` |
| `scripts/` | building the worker package | |
| `tests/` | Vitest, and `worker-consumer/`, which CI runs against the packed worker | |
| `_agents/` | the plan; `_agents/docs/` is the standalone host's pages | |
| `drizzle/` | this package's migrations, committed | |
| `drizzle-standalone/` | the standalone host's own migrations (its providers and workspace links), applied after the package's, committed | |

## Two sets of docs

- **The service:** the root's `README.md` and `_agents/docs/`, for people and agents using the standalone host. The
  root is private and nothing packs it.
- **The worker package:** `worker/README.md` and `worker/_agents/docs/`. `scripts/worker-package.ts` copies them into
  `dist-worker/`, with the licence, and writes `llms.txt` there; `npm pack` writes it again. An example under
  `worker/_agents/docs/examples/` is quoted in a page (`tests/worker/package.test.ts` compares the two), and CI
  type-checks it against the packed package.

## Rules that are easy to get wrong

ai-router's `AGENTS.md` holds the invariants this code keeps. These are the ones the split adds.

- **No foreign key to a host table.** A column naming a host row (`created_by`, a switch's `server_id`) is a plain
  column. Deleting a workspace, an agent or a worker, and copying a workspace, tell the host through
  `ports.lifecycle`, after the commit and before the snapshot rebuild, through `tellHost`
  (`graphql/write-guards.ts`), which logs a failure and never fails the mutation.
- **The schema holds no field of the host's.** No relation to a host table, no `creator`, no workspace servers: the
  host adds those when it merges. A workspace's servers are read from `readHostView()`, before a transaction.
- **Permissions are applied inside `buildAgentRouterSchema`,** so they hold when a host stitches the schema. A new
  mutation is shut until `graphql/permissions.ts` names it, and a run reaches only what `FIELD_GRANTS` lists.
- **Everything the host owns comes through `server/ports.ts`.** The snapshot takes the host's view on every rebuild;
  never read a host table.
- **Only `server/standalone/` reads the environment.** The package takes everything from its host; the standalone
  host is one, and nothing outside it imports it.
- **The standalone host's MCP servers are mcp-router's.** A workspace has at most one link: an endpoint that merges
  servers (`/mcp/w/<slug>`) and its key (`server/standalone/mcp-links.ts`). The router lists and calls its tools; a
  worker never sees the link. A server is only the name before `__` in its tools, with one id per name router-wide
  (`serverIdOf`), so never keep a server's config here: that is mcp-router's job.
- **Admin roles are this package's own** (`server/core/admin-roles.ts`). A run's caller carries every package's roles,
  and code here checks only its own.

## Always

- Run `npm run check && npm test` before every commit.
- Update `_agents/docs/` with a change to the HTTP surface or its environment, and `worker/_agents/docs/` with a change
  to the worker's command, its config or its exports. A README keeps the pitch, the install and one quick start, with
  absolute links.
- Use Conventional Commits.

## Ask first

- A new dependency.
- A change to what `@cubicecho/agent-router-worker` exports, or to the HTTP surface.
- A change to `.releaserc.json` or `release.yml`: npm trusts the publish by that file's name.

## Never

- Add `Co-Authored-By` trailers or other AI attribution.
- Write the version or a list of exports in prose, or edit the version or `CHANGELOG.md`: releases write those.
- Commit or hand-edit what is generated: `llms.txt`, `dist-worker/`.
- Edit a migration that has shipped.

## Pointers

- **The plan, the decisions and the order of work:** [`_agents/plan.md`](_agents/plan.md).
- **Where the code comes from:** `../ai-router`. Its `AGENTS.md`, `HOW-IT-WORKS.md` and `.agents/domain-model.md`
  describe the concepts and invariants this package keeps. ai-router stays the whole combination until it depends on
  this package.
- **How a cubicecho backend is built:** the `cubicecho_backend`, `cubicecho_typescript` and `coding-standards`
  skills. Load them before writing code.
