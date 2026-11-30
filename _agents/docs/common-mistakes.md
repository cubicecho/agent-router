# Common mistakes with the standalone host

Each entry is a mistake an agent or app makes against the standalone host, what happens, and the fix.

- [Setting up no admin](#setting-up-no-admin)
- [Sending a wrong token on a trusted network](#sending-a-wrong-token-on-a-trusted-network)
- [Using a workspace key on /graphql, or no key on /v1](#using-a-workspace-key-on-graphql-or-no-key-on-v1)
- [Naming a model without its provider](#naming-a-model-without-its-provider)
- [Sending a provider's model to /v1](#sending-a-providers-model-to-v1)
- [Not granting the agent to the workspace](#not-granting-the-agent-to-the-workspace)
- [Expecting tools on the local worker](#expecting-tools-on-the-local-worker)
- [Listing servers in the agent's document](#listing-servers-in-the-agents-document)
- [Sending history again to a conversation](#sending-history-again-to-a-conversation)
- [Answering only some tool calls](#answering-only-some-tool-calls)
- [Forcing a tool call](#forcing-a-tool-call)
- [Asking for online without id](#asking-for-online-without-id)
- [Starting a second router on one database](#starting-a-second-router-on-one-database)

## Setting up no admin

With neither `SECURE_LOCAL_NET` nor `AGENT_ROUTER_ADMIN_TOKEN`, the host starts, logs `[auth] Nobody can use /graphql`, and every `/graphql` request answers `UNAUTHENTICATED`. Set the token:

```bash
AGENT_ROUTER_ADMIN_TOKEN=choose-a-long-token docker compose up -d
```

## Sending a wrong token on a trusted network

`SECURE_LOCAL_NET` makes the admin of a request that presents nothing. One with a wrong or stale `Authorization`, such as a client's leftover default, answers `UNAUTHENTICATED`. Drop the header:

```bash
curl -s localhost:3100/graphql -H 'content-type: application/json' -d '{"query":"{ agents { id name } }"}'
```

## Using a workspace key on /graphql, or no key on /v1

A workspace key (`air_`) answers `FORBIDDEN` on `/graphql`, and `SECURE_LOCAL_NET` never opens `/v1`, `/mcp` or `/runs`: those answer 401 without a key. Make a key for each app:

```bash
curl -s localhost:3100/graphql -H 'content-type: application/json' \
  -H "authorization: Bearer $AGENT_ROUTER_ADMIN_TOKEN" \
  -d '{"query":"mutation { createWorkspaceKey(workspaceId: \"<workspace id>\", name: \"my-app\") { secret } }"}'
```

## Naming a model without its provider

`"model": "qwen3:8b"` in a document saves with a warning, and every run fails with `No model is named "qwen3:8b". This host has no pools`. Name it `<provider>/<model>`, and read the warnings:

```json
{ "model": { "model": "ollama/qwen3:8b" } }
```

## Sending a provider's model to /v1

`/v1` runs agents, not models. `"model": "ollama/qwen3:8b"` answers 404 `model_not_found`. Send the agent's name:

```json
{ "model": "helper", "messages": [{ "role": "user", "content": "Say hello." }] }
```

## Not granting the agent to the workspace

A new agent belongs to no workspace, so its name answers the same 404 `model_not_found` as one that doesn't exist. Grant it:

```graphql
mutation {
  createWorkspaceAgent(values: { workspaceId: "<workspace id>", agentId: "<agent id>" }) { id }
}
```

## Expecting tools on the local worker

A workspace with no worker set runs inside the router, where this host has no tools, and no error says so. Make a [worker](workers.md) and place the workspace on it:

```graphql
mutation {
  setWorkspaceWorker(workspaceId: "<workspace id>", workerId: "<worker id>") { id }
}
```

## Listing servers in the agent's document

`tools.servers` in a document is ignored, with a warning. Every agent of a workspace reaches all its worker's servers. Narrow one request instead:

```json
{ "model": "helper", "messages": [{ "role": "user", "content": "Hi" }], "agent_core": { "servers": ["files"] } }
```

## Sending history again to a conversation

With `X-Conversation-Id`, a request holding assistant or tool messages is refused with 400 once the conversation has history, because the router keeps it. Send only the new message:

```bash
curl -s localhost:3100/v1/chat/completions \
  -H "authorization: Bearer $AGENT_ROUTER_KEY" -H 'content-type: application/json' \
  -H 'x-conversation-id: chat-42' \
  -d '{"model":"helper","messages":[{"role":"user","content":"And then?"}]}'
```

The exception is the answer to a run that waits: send its assistant message and `tool` messages.

## Answering only some tool calls

A run that handed back several calls is refused a partial answer with 400, and keeps waiting. Send one `tool` message for each id in `tool_calls`, in one request, as [the endpoint's page](openai-endpoint.md#the-apps-own-tools) shows.

## Forcing a tool call

`tool_choice: "required"`, or one naming a function, answers 400. The agent decides. Leave it out, and say what you want in the message.

## Asking for online without id

`{ workers { name online } }` answers `BAD_USER_INPUT`: `Select the worker's id alongside online.` The same holds for `localServers`, and for a run's `events`.

```graphql
{ workers { id name online localServers } }
```

## Starting a second router on one database

A second process on the same database stops at boot with `Another agent-router is already using this database`. Run one, and stop the old one before a new one starts.
