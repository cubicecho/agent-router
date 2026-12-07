# 0004 — Each package builds its own complete GraphQL schema, and the host merges the finished schemas

Status: Accepted · Date: 2026-11-25 · Decided by: the owner

## Context

agent-router's GraphQL fields came from ai-router's one schema, which joined agents, models, tools and people freely. A
package on its own needs a schema it can build, test and guard without the others.

## Decision

`buildAgentRouterSchema` builds the package's whole schema: `drizzle-graphql` over its tables, its hand-written fields,
and its casl permissions, applied inside the build so they hold after a host stitches it
(`tests/graphql/merged.test.ts`). A host merges the finished schemas, graphql-tools style. Fields across packages (a
workspace's servers, a row's `creator`) are not in it; a host adds them back in a links layer of its own.

## Turned down

| Option | Why not |
| --- | --- |
| A module-based composition of one schema | not ruled out: an ai-router issue was opened to look at it |
| Permissions applied by the host | a host that stitches the schema could leave fields open |

## Consequences

A new mutation is closed until `server/graphql/permissions.ts` names it. The host's handler keeps the operation's
depth, alias and cost limits and the subscription's transport; this package caps only its list sizes.
