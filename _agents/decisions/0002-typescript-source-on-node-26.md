# 0002 — The package is TypeScript source, run on Node 26 with no build step

Status: Accepted · Date: 2026-11-25 · Decided by: the owner

## Context

Node 26 runs TypeScript directly by stripping its types. A build step would add a `dist/` to keep in step with the
source, and a second shape of every import for a host to depend on.

## Decision

The package ships its `.ts` source (`exports` in `package.json` points at `server/agent-router.ts`), and a host runs it
as it is on Node 26. Imports name their `.ts` files, and `tsconfig.base.json` sets `erasableSyntaxOnly`. The only thing
built is the worker package (`npm run pack:worker`), because it is published to npm and runs on Node 22.

## Turned down

| Option | Why not |
| --- | --- |
| Compile to JavaScript and publish a `dist/` | a build step for no runtime gain on Node 26 |

## Consequences

A host must run Node 26 or later. Syntax that type stripping can't erase (enums, parameter properties, namespaces) is
not used. Code the worker imports (`server/core`, `server/runner`, `server/tools`) must still work on Node 22 once
built.
