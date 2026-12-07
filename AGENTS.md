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

The folders, what each holds and what each may import are in [`_agents/map.md`](_agents/map.md#folders). Keep to
that import table: `server/runner/` imports only `server/core`, `worker/` only `server/core`, `server/runner` and
`server/tools`, and nothing in the package imports `server/standalone/`.

## Two sets of docs

- **The service:** the root's `README.md` and `_agents/docs/`, for people and agents using the standalone host. The
  root is private and nothing packs it.
- **The worker package:** `worker/README.md` and `worker/_agents/docs/`. `scripts/worker-package.ts` copies them into
  `dist-worker/`, with the licence, and writes `llms.txt` there; `npm pack` writes it again. An example under
  `worker/_agents/docs/examples/` is quoted in a page (`tests/worker/package.test.ts` compares the two), and CI
  type-checks it against the packed package.

## Rules that are easy to get wrong

Each has a decision record that says why; [`_agents/traps.md`](_agents/traps.md) has the ones that fail quietly.

- **No foreign key to a host table,** and cleanup through `ports.lifecycle` via `tellHost`
  ([0005](_agents/decisions/0005-no-foreign-key-across-packages.md)).
- **The schema holds no field of the host's;** permissions are applied inside `buildAgentRouterSchema`, and a new
  mutation is shut until `graphql/permissions.ts` names it ([0004](_agents/decisions/0004-one-graphql-schema-per-package.md)).
- **Everything the host owns comes through `server/ports.ts`;** never read a host table
  ([0001](_agents/decisions/0001-a-server-package-behind-ports.md)).
- **Only `server/standalone/` reads the environment** ([0008](_agents/decisions/0008-standalone-host-in-the-package.md)).
- **The standalone host's MCP servers are mcp-router's:** never keep a server's config here
  ([0009](_agents/decisions/0009-one-mcp-router-link-per-workspace.md)).
- **Admin roles are this package's own,** and code here checks only its own
  ([0007](_agents/decisions/0007-admin-roles-per-package.md)).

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

## Project notes

- [Vision](_agents/vision.md): what this is for, and what it won't do. A draft, for the owner to review.
- [Domain model](_agents/domain-model.md): concepts, actors, lifecycles, invariants, glossary. Use its terms.
- [Map](_agents/map.md): where things are, outside systems, and what is generated.
- [Decisions](_agents/decisions/): why things are the way they are.
- [Traps](_agents/traps.md): read before changing permissions, the snapshot, workspaces' switches or admin roles.

## Pointers

- **The order of work and what is left over:** [`_agents/plan.md`](_agents/plan.md).
- **Where the code comes from:** ai-router, before it became a UI over this service and its siblings (2026-12-05).
  The original combined code is in its history up to 0.29.
- **How a cubicecho backend is built:** the `cubicecho_backend`, `cubicecho_typescript` and `coding-standards`
  skills. Load them before writing code.
