# 0003 — Each package ships its own Drizzle migrations, recorded in a table of its own

Status: Accepted · Date: 2026-11-25 · Decided by: the owner

## Context

A host's database holds several packages' tables. If one migration history covered them all, each package's release
would have to be coordinated with every other's.

## Decision

agent-router's migrations are committed in `drizzle/` (made by `npm run db:generate`), exported as
`AGENT_ROUTER_MIGRATIONS` (`server/db/client.ts`), and recorded in `__agent_router_migrations`. A host applies each
package's set with its own driver. The standalone host's own tables have their own set in `drizzle-standalone/`,
applied after the package's.

## Turned down

| Option | Why not |
| --- | --- |
| One migration history kept by the host | every package's change becomes a host change |

## Consequences

A shipped migration is never edited; a change is a new migration. No migration reaches into another package's tables,
which [0005](0005-no-foreign-key-across-packages.md) also requires.
