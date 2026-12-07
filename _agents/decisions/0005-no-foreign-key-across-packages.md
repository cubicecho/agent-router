# 0005 — No foreign key crosses packages; cleanup is done in code

Status: Accepted · Date: 2026-11-25 · Decided by: the owner

## Context

Some of agent-router's rows name a host's rows: a revision's, key's or worker's `created_by` names a user, and a
per-agent switch's `server_id` names one of the host's MCP servers. A foreign key would tie the package's migrations to
the host's tables, against [0003](0003-migrations-per-package.md).

## Decision

A column naming a host row is a plain column. When agent-router deletes a workspace, an agent or a worker, or copies a
workspace, it tells the host through the `lifecycle` port after the transaction commits and before the snapshot
rebuild (`tellHost` in `server/graphql/write-guards.ts`). A failure there is logged with `[agent-router]` and never
fails the mutation, whose rows are already written. The host likewise deletes the switch rows of a server it deletes
or takes out of a workspace.

## Turned down

| Option | Why not |
| --- | --- |
| Foreign keys to the host's tables | the package's migrations would depend on one host's schema |

## Consequences

A host that misses a lifecycle call keeps orphaned rows, and nothing in the database stops it. The schema holds no
field of the host's either ([0004](0004-one-graphql-schema-per-package.md)).
