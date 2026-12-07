# Traps

Things in agent-router that are easy to get wrong, because the code doesn't make them obvious. Read the entries for the
area you are about to change. When the code is fixed so a trap can no longer happen, remove its entry.

## A new mutation answers "forbidden"

- **Symptom:** a mutation you added is in the schema, and every call to it is refused, a person's included.
- **Cause:** permissions are applied inside `buildAgentRouterSchema`, and a mutation the permissions don't name is
  shut ([decision 0004](decisions/0004-one-graphql-schema-per-package.md)).
- **Avoid it by:** naming it in `server/graphql/permissions.ts` (people-only, or a field a run reaches through
  `FIELD_GRANTS` in `abilities.ts`), in the same commit.
- **Where:** `server/graphql/permissions.ts`, `server/graphql/abilities.ts`

## A write that changes what runs see takes no effect

- **Symptom:** a change saved on `/graphql` (an agent, a switch, a host's provider or server) answers done, and runs go
  on as before.
- **Cause:** every request reads the in-memory snapshot, and the host's view is read only when it is rebuilt.
- **Avoid it by:** calling `ctx.snapshot.rebuild()` after the write commits and before answering, in this package and
  in a host's own fields (`server/standalone/host-fields.ts` does).
- **Where:** `server/db/snapshot.ts`, `server/ports.ts` (`HostView`)

## Reading the host's view inside a transaction

- **Symptom:** a mutation holds its transaction open while the host reads its own database or the network.
- **Cause:** `readHostView()` is the host's code; a workspace's servers come only from it, never from a table here.
- **Avoid it by:** reading it before `db.transaction(…)`, as `setWorkspaceAgentServerEnabled` does.
- **Where:** `server/workspaces/resolvers.ts`

## Checking a role that isn't this package's

- **Symptom:** a run reaches a field here through a role another package granted it.
- **Cause:** a run's caller carries every package's admin roles as plain strings
  ([decision 0007](decisions/0007-admin-roles-per-package.md)).
- **Avoid it by:** checking only `AdminRole` from `server/core/admin-roles.ts`, through `abilityForRoles`.
- **Where:** `server/core/admin-roles.ts`, `server/graphql/abilities.ts`

## Expecting a failed lifecycle call to fail the mutation

- **Symptom:** a host's cleanup failed, and the delete or copy still answered done.
- **Cause:** by design: `tellHost` runs after the commit and only logs a failure with `[agent-router]`, because the
  rows are already written ([decision 0005](decisions/0005-no-foreign-key-across-packages.md)).
- **Avoid it by:** making the host's lifecycle handlers safe to rerun, and watching the log.
- **Where:** `server/graphql/write-guards.ts`
