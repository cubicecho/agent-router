# 0001 — agent-router is a server package with no UI, and its host hands it everything else through ports

Status: Accepted · Date: 2026-11-25 · Decided by: the owner

## Context

ai-router held agents, models, tools, people and a UI in one server. The agent half (agents, revisions, runs,
conversations, the agent loop, workspaces and workers) was taken out so it could be developed, tested and deployed on
its own, with llm-router and mcp-router later becoming packages of the same shape.

## Decision

agent-router is a package that runs no process of its own. A host applies its migrations, mounts its routes (`/v1`,
`/mcp`, `/runs`, `/workers`), merges its GraphQL schema, and hands it what it does not own through `AgentRouterPorts`
(`server/ports.ts`): `models`, `tools`, `readHostView`, `people` and `lifecycle`. Nothing in the package reads a host
table or the environment.

## Turned down

| Option | Why not |
| --- | --- |
| Keep the agent half inside ai-router | one server for everything; the halves couldn't move or ship apart |
| Let the package read the host's tables | ties its schema to one host; the ports are only as wide as the code uses |

## Consequences

Every test runs on a test host (`tests/fake-host.ts`). A new need from the host is a port change, which every host
implements. The standalone host ([0008](0008-standalone-host-in-the-package.md)) is one host among others.
