# 0006 — agent-router owns workspaces, their agents, keys, workers and per-agent switches

Status: Accepted · Date: 2026-11-25 · Decided by: the owner

## Context

In ai-router a workspace joined agents, models and tools. Splitting off the agent half meant choosing which package
keeps the workspace itself.

## Decision

agent-router owns `workspaces`, `workspace_agents`, `workspace_keys`, the workers a workspace's runs are pinned to
(`workspace_workers`), and the per-agent switches (`workspace_agent_disabled_servers`,
`workspace_agent_disabled_tools`). Which servers are in a workspace stays on the tools side: the host's
`workspaceServers` in its view, or, on the standalone host, the workspace's mcp-router link
([0009](0009-one-mcp-router-link-per-workspace.md)).

## Turned down

| Option | Why not |
| --- | --- |
| `workspace_servers` here too | server entries carry the tools area's env, secrets and roles, which are the host's |

## Consequences

A workspace's servers are read from `readHostView()`, before a transaction, never from a table here. Copying a
workspace copies only this package's rows, and the host copies its own through `lifecycle.workspaceCopied`.
