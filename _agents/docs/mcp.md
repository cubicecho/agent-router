# Call agents over MCP

`/mcp` is a stateless MCP server, over streamable HTTP, whose tools are the agents a workspace key may run. This page covers connecting, calling an agent, long calls as tasks, and agents that call agents.

## Connect

```ts
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const client = new Client({ name: 'my-app', version: '1.0.0' });
await client.connect(
  new StreamableHTTPClientTransport(new URL('http://localhost:3100/mcp'), {
    requestInit: { headers: { authorization: `Bearer ${process.env.AGENT_ROUTER_KEY}` } },
  }),
);

const { tools } = await client.listTools();
console.log(tools.map(({ name }) => name));

const result = await client.callTool({ name: 'helper', arguments: { message: 'Say hello.' } }, undefined, {
  timeout: 1_800_000,
});
console.log(result.content, result._meta?.runId);
await client.close();
```

Raise the client's request timeout, as above: an agent's run may take 30 minutes, and the SDK's default is 60 seconds.

## Call an agent

Each agent is a tool with its name. It takes `message`, and optionally `conversation`, a name of your choosing: later calls with the same one carry the conversation on. The result is the agent's text, with the run's id in `_meta.runId`. A run that failed or was cancelled is a result with `isError`. An agent the key may not run, or an empty `message`, is a JSON-RPC error.

A call that asks for progress hears each turn and tool step. Cancelling the call, or disconnecting, cancels the run.

The door takes POST only. There is no session, so GET and DELETE answer 405.

## Long calls as tasks

Every tool has `execution.taskSupport: "optional"`. A call sent as a task is answered at once, and its run goes on without the connection. `tasks/get`, `tasks/result`, `tasks/list` and `tasks/cancel` read it. A task's id is its run's id, so [`/runs`](runs.md) reads it too.

## Agents that call agents

An agent whose worker has a server for this `/mcp` can call other agents. A client that forwards an agent's call names its depth in `_meta["cubicecho.com/agent-depth"]`, and a call past 3 is refused as an `isError` result. A call that names no depth counts as 0. The worker program names none, so nothing stops two agents on a worker from calling each other without end: grant its workspace's key only agents that don't call back.
