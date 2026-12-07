<!-- AI agents: read _agents/docs/ for this service's API, and worker/_agents/docs/ for the worker package's. -->

# agent-router

ai-router's agent half as a server package with no UI: agents and their revisions, runs, conversations, the agent loop,
workspaces and workers. Apps call its agents as if they were models, over an OpenAI-compatible endpoint or MCP, and
the router keeps the prompts, the tools, the history and a record of every run.

A host mounts the package and hands it models and tools through ports (`server/ports.ts`). It also carries a minimal
host of its own, the **standalone host**, so it runs without ai-router. The standalone host is an MVP: one admin, no
UI, no model pools, and tools from workers and from an mcp-router link per workspace.

| Published | What it is |
| --- | --- |
| `ghcr.io/cubicecho/agent-router` | the standalone host's image |
| `ghcr.io/cubicecho/agent-router-worker` | the worker program's image, for amd64 and arm64 |
| [`@cubicecho/agent-router-worker`](https://www.npmjs.com/package/@cubicecho/agent-router-worker) | the same worker on npm, as a command and a library |

## Quick start

With Node 26 or later, Docker for a development Postgres, and an OpenAI-compatible server such as Ollama. Put its
address and a model it has in place of the ones here.

```bash
git clone https://github.com/cubicecho/agent-router.git && cd agent-router
npm install
npm run db:up
DATABASE_URL=postgres://agents:agents@127.0.0.1:5441/agents \
SECURE_LOCAL_NET=1 \
npm start
```

In another terminal, with `curl` and `jq`, add the provider, make an agent, a workspace that may run it and a key, then
ask it something:

```bash
gql() { curl -s localhost:3100/graphql -H 'content-type: application/json' -d "$1"; }

gql '{"query":"mutation { setProvider(name: \"ollama\", baseUrl: \"http://127.0.0.1:11434/v1\") { id } }"}'

AGENT=$(gql '{"query":"mutation ($d: JSON!) { createAgent(document: $d) { id } }",
  "variables":{"d":{"spec":"cubicecho.agent/2","id":"helper","name":"Helper",
    "model":{"model":"ollama/qwen3:8b"},
    "prompt":[{"role":"system","name":"identity","content":"You are brief and helpful."}]}}}' | jq -r .data.createAgent.id)
WORKSPACE=$(gql '{"query":"mutation { createWorkspace(values: { slug: \"my-app\", name: \"My app\" }) { id } }"}' \
  | jq -r .data.createWorkspace.id)
gql '{"query":"mutation { createWorkspaceAgent(values: { workspaceId: \"'$WORKSPACE'\", agentId: \"'$AGENT'\" }) { id } }"}'
KEY=$(gql '{"query":"mutation { createWorkspaceKey(workspaceId: \"'$WORKSPACE'\", name: \"my-app\") { secret } }"}' \
  | jq -r .data.createWorkspaceKey.secret)

curl -s localhost:3100/v1/chat/completions \
  -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"model":"helper","messages":[{"role":"user","content":"Say hello."}]}'
```

`SECURE_LOCAL_NET=1` makes every `/graphql` request without a credential the admin. Use it only on a private network,
and `AGENT_ROUTER_ADMIN_TOKEN` anywhere else.

## Documentation

- [Run the standalone host](https://github.com/cubicecho/agent-router/blob/main/_agents/docs/01-install.md): Docker, the environment, the paths, what it leaves out
- [Administer it with GraphQL](https://github.com/cubicecho/agent-router/blob/main/_agents/docs/graphql-admin.md)
- [Call agents with an OpenAI client](https://github.com/cubicecho/agent-router/blob/main/_agents/docs/openai-endpoint.md)
- [Call agents over MCP](https://github.com/cubicecho/agent-router/blob/main/_agents/docs/mcp.md)
- [Read and cancel runs](https://github.com/cubicecho/agent-router/blob/main/_agents/docs/runs.md)
- [Give agents tools with a worker](https://github.com/cubicecho/agent-router/blob/main/_agents/docs/workers.md)
- [Common mistakes](https://github.com/cubicecho/agent-router/blob/main/_agents/docs/common-mistakes.md)
- The worker package: [README](https://github.com/cubicecho/agent-router/blob/main/worker/README.md), [pages](https://github.com/cubicecho/agent-router/tree/main/worker/_agents/docs), and [`llms.txt`](https://cdn.jsdelivr.net/npm/@cubicecho/agent-router-worker/llms.txt)
- [The plan and its decisions](https://github.com/cubicecho/agent-router/blob/main/_agents/plan.md), how a host mounts the package included
- [Changelog](https://github.com/cubicecho/agent-router/blob/main/CHANGELOG.md)

## License

[MIT](https://github.com/cubicecho/agent-router/blob/main/LICENSE)
