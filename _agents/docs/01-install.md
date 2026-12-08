# Run the standalone host

agent-router runs on its own as a standalone host: one Node process beside a Postgres 18 or later, serving the admin's GraphQL, an OpenAI-compatible agents endpoint, the same agents over MCP, run records and the worker doors. This page covers starting it, its environment, its paths, and what it leaves out.

- [With Docker](#with-docker)
- [From a checkout](#from-a-checkout)
- [Upgrading from Postgres 17](#upgrading-from-postgres-17)
- [Environment](#environment)
- [On the local network](#on-the-local-network)
- [Paths](#paths)
- [What it leaves out](#what-it-leaves-out)

## With Docker

`docker-compose.yml` in the repo runs the image `ghcr.io/cubicecho/agent-router` beside its own Postgres, on port 3100. It reads the variables below from the environment or a `.env` file.

```bash
AGENT_ROUTER_ADMIN_TOKEN=choose-a-long-token \
AGENT_ROUTER_SECRET_KEY=$(openssl rand -hex 32) \
docker compose up -d --wait
curl -s localhost:3100/healthz
```

Keep the secret key: provider keys stored under one can't be read under another. Then [add a provider](graphql-admin.md#add-a-provider).

## From a checkout

Node 26 or later. `npm run db:up` starts a development Postgres on 127.0.0.1:5441.

```bash
npm install
npm run db:up
DATABASE_URL=postgres://agents:agents@127.0.0.1:5441/agents \
SECURE_LOCAL_NET=1 \
npm start
```

Then [add a provider](graphql-admin.md#add-a-provider): until one is set, no agent can run.

At boot it waits up to 60 seconds for Postgres, creates the database when it is missing, and refuses a Postgres older than 18 before it changes anything. Then it takes an advisory lock, waiting up to 15 seconds for an agent-router that holds it to stop, applies its migrations, upgrades stored agents, and marks the runs a stopped router left going as failed. It is ready once `GET /healthz` answers 200.

It holds the lock on a connection of its own for as long as it runs. When that connection drops, as in a Postgres restart, the lock is gone and another agent-router could claim the database, so the host logs `[db] The database lock was lost` and exits with code 1. Run it under something that restarts it, as `docker-compose.yml` does with `restart: unless-stopped`: starting again takes the lock again, and marks the runs that were cut off as failed. Losing any other connection doesn't stop it: only what was running on that connection fails, and the next query opens another.

On SIGTERM or SIGINT it stops taking requests and lets those in flight finish for up to 5 seconds. Then it ends the event streams still open: workers' channels, followed runs and streamed answers. Their clients see the stream end rather than a cut connection, and a worker dials again. A second signal exits at once.

In production (`NODE_ENV=production`) it insists on TLS to a Postgres that is not on a private network, unless `DATABASE_URL` sets its own `sslmode`. A host such as `postgres`, `db.lan` or `10.0.0.5` is private.

## Upgrading from Postgres 17

Versions before this one ran on Postgres 17, and this one refuses it. 18 can't read 17's files, and its image mounts the volume at `/var/lib/postgresql`, so upgrade the volume **before** starting the new compose file, and keep the volume's name:

```bash
docker compose down
# The way back: a copy of the volume.
docker run --rm -v agent-router_agent_router_pgdata:/from -v agent-router_pgdata_17:/to alpine cp -a /from/. /to/
docker run --rm -e PGAUTO_ONESHOT=yes -e POSTGRES_USER=agents \
  -v agent-router_agent_router_pgdata:/var/lib/postgresql pgautoupgrade/pgautoupgrade:18-alpine
docker compose up -d --wait
```

If the upgrade fails, don't start 18: the half-made folder looks like an empty database. Put the copy back. The development volume is `agent-router-dev_agent_router_dev_pgdata`: upgrade it the same way, or start it empty with `docker compose -f docker-compose.dev.yml down -v`, which deletes its data.

## Environment

An empty variable counts as unset.

| Variable | Default | What it is |
| --- | --- | --- |
| `DATABASE_URL` | required | A `postgres://` URL |
| `PORT` | `3100` | Where it listens, on every interface |
| `AGENT_ROUTER_SECRET_KEY` | none | At least 16 characters. Provider keys are encrypted with it. Without it, no provider key can be stored or sent |
| `SECURE_LOCAL_NET` | off | `1` or `true`: a `/graphql` request that presents no key or token is the admin, and introspection is on even in production. Only for a private network |
| `AGENT_ROUTER_ADMIN_TOKEN` | none | A token that is the admin on `/graphql`, sent as `Authorization: Bearer` |
| `AGENT_ROUTER_PUBLIC_URL` | none | An `http` or `https` URL: where workers and apps reach the router, such as `http://agent-router.lan:3100`. `/graphql` serves it as `publicUrl`, so a UI can show a worker's start command |
| `MDNS_ADVERTISE` | off | `1` or `true`: announce `/v1`, and the router for joining workers, on the local network. See [On the local network](#on-the-local-network) |
| `NODE_ENV` | none | `production` turns GraphiQL off, and introspection too unless `SECURE_LOCAL_NET` is on. The image sets it |

Providers are not in the environment: the admin sets them on `/graphql` ([Add a provider](graphql-admin.md#add-a-provider)), and they are stored in the database.

## On the local network

With `MDNS_ADVERTISE` on, the host announces two services over mDNS on its port, both under the instance name `agent-router on <hostname>`:

| Service | TXT | For |
| --- | --- | --- |
| `_llm._tcp` | the path `/v1`, `kind=agents`, and that a call needs an `Authorization` header | An llm-router or another client that watches `_llm._tcp`, to offer the agents as a provider |
| `_agent-router._tcp` | `txtvers=1` and `v=<version>` | A [worker that asks to join](workers.md#let-a-worker-ask-to-join) with no `AGENT_ROUTER_URL`, to find the router |

Neither names a key, only the header one goes in. `/graphql` is not announced.

The announcement starts once the host listens and goes out with a goodbye first thing on shutdown. If it can't go out (the name is taken, multicast is blocked), the host logs a `[discovery]` line and serves anyway.

Docker's default bridge network drops multicast, so a container that announces runs with `network_mode: host`. Leave the switch off otherwise. A host that mounts the package decides for itself whether and how to announce: the package announces nothing.

## Paths

| Path | Credential | What it is |
| --- | --- | --- |
| `/graphql` | the admin | [Providers, agents, workspaces, keys, workers and runs](graphql-admin.md) |
| `/v1` | a workspace key | [The agents endpoint](openai-endpoint.md), OpenAI-compatible |
| `/mcp` | a workspace key | [The agents as MCP tools](mcp.md) |
| `/runs` | a workspace key | [Run records and events](runs.md) |
| `/workers` | a worker key | The doors a [worker](workers.md) dials |
| `/healthz` | none | `{ ok, version }`, or 503 with `ok: false` when the database doesn't answer. Why is in the log |

A workspace key starts `air_`, and a worker key `aiw_`. Either goes in `Authorization: Bearer` or `x-api-key`. Two different keys in one request are refused.

## What it leaves out

- **People:** one admin, with no accounts and no other roles.
- **Models:** no pools, balancing, usage or price records, or provider health checks.
- **Tools:** no MCP servers of its own. A workspace links to an mcp-router workspace, whose servers its runs reach ([Link a workspace to mcp-router](graphql-admin.md#link-a-workspace-to-mcp-router)); a run also reaches its [worker](workers.md)'s own servers, and the app's tools.
- **The rest:** no UI and no rate limiting.
