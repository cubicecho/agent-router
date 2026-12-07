# 0009 — The standalone host keeps no MCP server configs: each workspace links to one mcp-router endpoint

Status: Accepted · Date: 2026-12-07 · Decided by: the owner (#32)

## Context

The standalone host gave runs tools only from their worker's own servers. Reaching shared MCP servers meant either
keeping server configs here, which is mcp-router's job, or reaching mcp-router.

## Decision

Each workspace has at most one link: an endpoint that merges servers (mcp-router's `/mcp/w/<slug>`) and its key,
sealed like a provider's (`standalone_workspace_mcp`). Its servers are the names before `__` in the tools it lists,
stored when the link is set or refreshed, so the snapshot never waits on the network. One name is one server
router-wide, with an id made from it (UUIDv5, `serverIdOf` in `server/standalone/mcp-tools.ts`), because `reachOf`
looks servers up by name and the per-agent switches key them by id. The router lists and calls the tools, on one
connection per workspace; a run reaches them and its worker's own servers both.

## Turned down

| Option | Why not |
| --- | --- |
| Keep MCP server configs in agent-router | duplicates mcp-router, secrets included |
| Pass the link to workers so they call servers directly | not decided: #53 looks into it |

## Consequences

Two linked endpoints with a server of the same name share one server id here, and so one set of per-agent switches. A
server added in mcp-router reaches no run until the link is refreshed. Every call to a linked server goes through the
router, even for a run on a remote worker.
