# Vision

> **Draft for the owner to review.** Drafted from the README and `plan.md` on 2026-12-07. The purpose, the goals and
> the non-goals are the owner's to state: change or confirm them, then remove this note.

What agent-router is for. It is the owner's statement of purpose: change a goal or a non-goal only with their
agreement. What it is made of is in [domain-model.md](domain-model.md); where its code is, in [map.md](map.md).

## Purpose

Let a network's apps use agents (a model, a prompt and tools, defined once) as if they were models, over an
OpenAI-compatible endpoint or MCP, while the router keeps the prompts, the tools, the history and a record of every
run.

## Who uses it

| Who | Uses it to |
| --- | --- |
| An app, with a workspace key | run the workspace's agents on `/v1` or `/mcp`, and read or cancel its runs on `/runs` |
| A person, the admin | define agents and their revisions, workspaces, keys and workers, and read runs, on `/graphql` |
| A worker, on another machine | run agent loops next to the files, repos and programs their tools need |
| A host app | mount the package and hand it models, tools and people through its ports |
| ai-router's UI | show and change all of the above, as one of its three services |

## Goals

- Agents are defined once and run by any app a workspace allows, by name, with no prompt or tool wiring in the app.
- Every run is recorded: what it was asked, each event, what it answered, its tokens and why it ended.
- Agent loops run where the tools are: in the router (`local`) or on remote workers that dial in.
- The package runs inside a host that owns models, tools and people, and on its own through the standalone host.

## Non-goals

- **Not a model router.** Providers, pools, balancing, usage and prices belong to the host's models area (llm-router).
  The standalone host keeps only a list of providers.
- **Not an MCP server registry.** Server configs, installs and secrets belong to mcp-router. A workspace links to one
  mcp-router endpoint instead ([decision 0009](decisions/0009-one-mcp-router-link-per-workspace.md)).
- **No accounts or roles of people.** Sign-in belongs to the host; the standalone host has one admin.
- **No UI.** ai-router is the UI.
- **No rate limiting, and no queueing of runs** (a run no worker can take is refused; #50 looks at queueing).

## Stage

In use, early: the standalone host is an MVP, released with semantic-release on a 0.x version, and breaking changes
are still made, marked with `!` and a note in the changelog. The worker package is published on npm and as an image,
so its exports and config change only with care.
