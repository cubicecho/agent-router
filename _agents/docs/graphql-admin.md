# Administer agents, workspaces and keys with GraphQL

`/graphql` is the admin's API: providers, agents and their revisions, workspaces, which agents each may run, their keys and MCP links, workers and runs. This page covers signing in, adding a provider, the router's address, setting an agent up for an app, linking a workspace to mcp-router, changing an agent, the limits on an operation, and the errors.

- [Sign in](#sign-in)
- [Add a provider](#add-a-provider)
- [The router's address](#the-routers-address)
- [Set an agent up for an app](#set-an-agent-up-for-an-app)
- [Link a workspace to mcp-router](#link-a-workspace-to-mcp-router)
- [The agent document](#the-agent-document)
- [Change an agent](#change-an-agent)
- [Other writes](#other-writes)
- [Read runs](#read-runs)
- [Limits](#limits)
- [Errors](#errors)

## Sign in

Send `Authorization: Bearer <AGENT_ROUTER_ADMIN_TOKEN>`. With `SECURE_LOCAL_NET=1`, send no credential at all. Workspace keys and worker keys can't use it.

```bash
gql() {
  curl -s localhost:3100/graphql -H 'content-type: application/json' \
    -H "authorization: Bearer $AGENT_ROUTER_ADMIN_TOKEN" -d "$1"; echo
}
```

Outside production, GraphiQL is at `/graphql` in a browser and introspection is on, which is the reference for every field and filter. With `SECURE_LOCAL_NET` on, introspection is on in production too, so a tool such as a GraphQL explorer can read the schema.

## Add a provider

A provider is an OpenAI-compatible model server, such as Ollama. An agent names its model `<provider>/<model>`, split at the first `/`, so a model's own id may hold more of them. A provider's name holds lowercase letters, digits, `.`, `-` and `_`, and starts with a letter or digit.

```bash
gql '{"query":"mutation { setProvider(name: \"ollama\", baseUrl: \"http://ollama.lan:11434/v1\") { id apiKeySet } }"}'
gql '{"query":"{ providers { name baseUrl apiKeySet } }"}'
gql '{"query":"{ providers(limit: 10, orderBy: { updatedAt: { direction: desc, priority: 1 } }) { name } }"}'
```

`setProvider` adds the provider with that name, or changes it, and agents call it from the next request. `apiKey` is sent to that provider alone, as `Authorization: Bearer`. Left out, the provider keeps the key it has; an empty string removes it. Storing a key needs `AGENT_ROUTER_SECRET_KEY` on the host, and the key is encrypted with it. No field serves a key: `apiKeySet` says whether one is set. `models` lists what the provider serves at its `/models`, each with its `ref` as an agent names it (`<provider>/<id>`); it is read at most once a minute, and is empty when the provider can't be reached. `deleteProvider(name)` removes one, and the agents naming it stop running.

`providers` pages like the other lists: `offset`, `limit` and `orderBy`, which sorts by `name`, `createdAt` or `updatedAt`, highest `priority` first, then by name. It takes no `where`.

## The router's address

`publicUrl` is where workers and apps reach the router, from `AGENT_ROUTER_PUBLIC_URL`, without a trailing slash. It is null when that is unset. A worker's `AGENT_ROUTER_URL` is this address ([Start it](workers.md#start-it)).

```bash
gql '{"query":"{ publicUrl }"}'
```

## Set an agent up for an app

An app needs an agent, a workspace, the agent granted to the workspace, and a key.

```bash
gql '{"query":"mutation ($d: JSON!) { createAgent(document: $d) { id liveRevision { warnings } } }",
      "variables":{"d":{"spec":"cubicecho.agent/2","id":"helper","name":"Helper",
        "model":{"model":"ollama/qwen3:8b"},
        "prompt":[{"role":"system","name":"identity","content":"You are brief and helpful."}]}}}'

gql '{"query":"mutation { createWorkspace(values: { slug: \"my-app\", name: \"My app\" }) { id } }"}'

gql '{"query":"mutation ($v: CreateWorkspaceAgentInput!) { createWorkspaceAgent(values: $v) { id } }",
      "variables":{"v":{"workspaceId":"<workspace id>","agentId":"<agent id>"}}}'

gql '{"query":"mutation ($w: UUID!) { createWorkspaceKey(workspaceId: $w, name: \"my-app\") { secret } }",
      "variables":{"w":"<workspace id>"}}'
```

The key's `secret` is in that answer and nowhere else. `expiresInDays` gives it an end. A new key works, and a revoked one (`revokeWorkspaceKey(id)`) is refused, from the next request.

## Link a workspace to mcp-router

A workspace's agents reach MCP servers through one link: an endpoint that merges servers and names each tool `<server>__<tool>`, such as an mcp-router workspace's `/mcp/w/<slug>`, and its key. The servers are mcp-router's: add, change or remove one there. The router lists and calls their tools for every run of the workspace, on whichever worker it runs; a worker never sees the link or its key.

```bash
gql '{"query":"mutation ($w: UUID!) { setWorkspaceMcp(workspaceId: $w, url: \"http://mcp-router.lan:3000/mcp/w/agents\", key: \"<mcp-router key>\") { keySet servers { id name } } }",
      "variables":{"w":"<workspace id>"}}'
gql '{"query":"{ workspaces { slug mcp { url keySet servers { name } listedAt } } }"}'
```

`setWorkspaceMcp` lists the endpoint's tools and stores the servers they name, and is refused when the endpoint can't be listed. A tool whose name has no server before `__`, or a server name out of the name rule, is left out. `key` is sent to that endpoint alone, as `Authorization: Bearer`. Left out, the link keeps the key it has; an empty string removes it. Storing one needs `AGENT_ROUTER_SECRET_KEY`, as a provider's key does, and no field serves it. After a server is added to or removed from mcp-router, `refreshWorkspaceMcp(workspaceId)` lists them again. `removeWorkspaceMcp(workspaceId)` removes the link, and its agents stop reaching its servers.

Every agent in the workspace reaches each server unless `setWorkspaceAgentServerEnabled` or `setWorkspaceAgentToolEnabled` turns it off for that agent, by the server's `id`. A server's id comes from its name, so it is the same in every workspace. When a server of the link and one of the worker's own have the same name, the link's wins. `copyWorkspace` copies the link without its key.

## The agent document

A document is agent-core's `cubicecho.agent/2` format. Its `id` is the agent's name here, which apps send as `model`. It can't change, and follows the name rule: lowercase letters, digits, `.`, `-` and `_`.

`checkAgent` checks a document without saving it. Errors stop a save. Warnings don't: a model no provider serves and no worker offers saves, and its runs fail. Pick the model from `offeredModels`: a model a worker's own loop offers, such as `<provider>/<model>` from its hello, runs only on the workers that offer it (see [workers](workers.md)).

```bash
gql '{"query":"query ($d: JSON!) { checkAgent(document: $d) { errors warnings } }",
      "variables":{"d":{"spec":"cubicecho.agent/2","id":"helper","name":"Helper",
        "model":{"model":"ollama/qwen3:8b"},
        "prompt":[{"role":"system","name":"identity","content":"You are brief."}]}}}'
```

- `tools.servers` in a document is ignored.
- An `endpoint.baseUrl` in a document makes the agent call that address directly, with no key.
- `model.lockedFields` names request fields an app may not set.

## Change an agent

`saveAgent(id, document, message)` saves a revision, and it goes live at once. `promoteRevision(id)` makes any revision live, which is how to roll back. A run keeps the revision it started with.

```bash
gql '{"query":"{ agent(where: { name: { eq: \"helper\" } }) { id liveRevision { id number } revisions { id number message } } }"}'
gql '{"query":"mutation { promoteRevision(id: \"<revision id>\") { liveRevision { number } } }"}'
```

## Other writes

Use the singular mutations: `updateWorkspace`, `deleteWorkspace`, `deleteAgent` and `deleteWorkspaceAgent`, each with a `where`. The generated plural and `Many` forms, such as `deleteAgents`, are in the schema and answer `FORBIDDEN`. `copyWorkspace` copies a workspace's agents, pinned workers and MCP link, and never its keys or the link's.

```bash
gql '{"query":"mutation { updateWorkspace(set: { name: \"My new app\" }, where: { slug: { eq: \"my-app\" } }) { id name } }"}'
```

## Read runs

```bash
gql '{"query":"{ runs(limit: 5, orderBy: { startedAt: { direction: desc, priority: 1 } }) { id agentName model status error } }"}'
gql '{"query":"mutation { cancelRun(id: \"<run id>\", reason: \"not needed\") { status } }"}'
```

A run's `model` is the model it called, as an agent names it (`<provider>/<model>`): what its model calls through the router asked for, or what a worker running its own loop reported. It can differ from the agent's document, and is null for a run that said neither.

`runSessions` groups runs by the session their app named. The subscription `runEvents(runId, afterSeq)` follows one run over server-sent events (`accept: text/event-stream`), ending with its `done` event.

## Limits

An operation nests at most 10 levels, uses at most 30 aliases and costs at most 50,000. Over one of those it answers 400 `QUERY_TOO_COMPLEX`. A body is at most 1 MB. A list returns 50 rows unless `limit` asks for more, up to 500; a larger `limit` is refused.

## Errors

Branch on `errors[].extensions.code`: `UNAUTHENTICATED` (no admin), `FORBIDDEN` (a key, or a write that is closed), `BAD_USER_INPUT`, `NOT_FOUND` and `CONFLICT`. A refused document carries every problem in `extensions.errors`.
