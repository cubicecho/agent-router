# 0008 — A minimal standalone host lives in the package, and is the only code that reads the environment

Status: Accepted · Date: 2026-11-27 · Decided by: the owner

## Context

The package was only usable inside ai-router. An MVP that runs on its own needed a host with the smallest ports that
work, without ai-router's accounts, pools, usage or tools.

## Decision

`server/standalone/` is a host like any other, booted by `server/index.ts` (`npm start`). Its models are providers
the admin sets on `/graphql`, kept in its own table with their keys sealed; its people are one admin
(`SECURE_LOCAL_NET` or `AGENT_ROUTER_ADMIN_TOKEN`); its lifecycle calls are logged, but for its MCP links'. It is the
only code that reads the environment, and nothing in the package imports it. It holds the advisory lock
`agent-router`, not ai-router's, on a connection of its own, and exits when that connection drops.

## Turned down

| Option | Why not |
| --- | --- |
| Run agent-router only inside ai-router | no way to run or test it on its own |
| Carry on after losing the lock | a second host could claim the database |

## Consequences

What it leaves out (accounts and roles, pools, balancing, usage, prices, provider health, MCP server configs, a UI,
rate limiting) is listed in `_agents/docs/01-install.md`. Its own tables have their own migrations
([0003](0003-migrations-per-package.md)).
