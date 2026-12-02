# Run the standalone host

agent-router runs on its own as a standalone host: one Node process beside a Postgres 18 or later, serving the admin's GraphQL, an OpenAI-compatible agents endpoint, the same agents over MCP, run records and the worker doors. This page covers starting it, its environment, its paths, and what it leaves out.

## With Docker

`docker-compose.yml` in the repo runs the image `ghcr.io/cubicecho/agent-router` beside its own Postgres, on port 3100. It reads the variables below from the environment or a `.env` file.

```bash
AGENT_ROUTER_PROVIDERS='[{"name":"ollama","baseUrl":"http://ollama.lan:11434/v1"}]' \
AGENT_ROUTER_ADMIN_TOKEN=choose-a-long-token \
docker compose up -d --wait
curl -s localhost:3100/healthz
```

## From a checkout

Node 26 or later. `npm run db:up` starts a development Postgres on 127.0.0.1:5441.

```bash
npm install
npm run db:up
DATABASE_URL=postgres://agents:agents@127.0.0.1:5441/agents \
AGENT_ROUTER_PROVIDERS='[{"name":"ollama","baseUrl":"http://ollama.lan:11434/v1"}]' \
SECURE_LOCAL_NET=1 \
npm start
```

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
| `AGENT_ROUTER_PROVIDERS` | none | A JSON list of OpenAI-compatible providers, each `{ "name", "baseUrl", "apiKey"? }`. The key goes only to its own provider |
| `SECURE_LOCAL_NET` | off | `1` or `true`: a `/graphql` request that presents no key or token is the admin. Only for a private network |
| `AGENT_ROUTER_ADMIN_TOKEN` | none | A token that is the admin on `/graphql`, sent as `Authorization: Bearer` |
| `NODE_ENV` | none | `production` turns GraphiQL and introspection off. The image sets it |

A provider's name holds lowercase letters, digits, `.`, `-` and `_`, and starts with a letter or digit. An agent names its model `<provider>/<model>`, split at the first `/`, so a model's own id may hold more of them.

## Paths

| Path | Credential | What it is |
| --- | --- | --- |
| `/graphql` | the admin | [Agents, workspaces, keys, workers and runs](graphql-admin.md) |
| `/v1` | a workspace key | [The agents endpoint](openai-endpoint.md), OpenAI-compatible |
| `/mcp` | a workspace key | [The agents as MCP tools](mcp.md) |
| `/runs` | a workspace key | [Run records and events](runs.md) |
| `/workers` | a worker key | The doors a [worker](workers.md) dials |
| `/healthz` | none | `{ ok, version }`, or 503 with `ok: false` when the database doesn't answer. Why is in the log |

A workspace key starts `air_`, and a worker key `aiw_`. Either goes in `Authorization: Bearer` or `x-api-key`. Two different keys in one request are refused.

## What it leaves out

- **People:** one admin, with no accounts and no other roles.
- **Models:** no pools, balancing, usage or price records, or provider health checks.
- **Tools:** no MCP servers of its own. A run's tools come from its [worker](workers.md), or from the app that asked.
- **The rest:** no UI and no rate limiting.
