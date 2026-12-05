# Call agents over MCP

`/mcp` is a stateless MCP server, over streamable HTTP, whose tools are the agents a workspace key may run. It speaks MCP 2026-07-28 and the 2025 revisions on the same URL. This page covers connecting, calling an agent, questions a tool asks, long calls as tasks, and agents that call agents.

## Connect

```ts
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const client = new Client({ name: 'my-app', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
await client.connect(
  new StreamableHTTPClientTransport(new URL('http://localhost:3100/mcp'), {
    requestInit: { headers: { authorization: `Bearer ${process.env.AGENT_ROUTER_KEY}` } },
  }),
);

const { tools } = await client.listTools();
console.log(tools.map(({ name }) => name));

const result = await client.callTool({ name: 'helper', arguments: { message: 'Say hello.' } }, { timeout: 1_800_000 });
console.log(result.content, result._meta?.runId);
await client.close();
```

Raise the client's request timeout, as above: an agent's run may take 30 minutes, and the SDK's default is 60 seconds.

`server/discover` (2026-07-28) is answered without a key, so a client can ask the door what it is first. Every other request needs a workspace key.

## Call an agent

Each agent is a tool with its name. It takes `message`, and optionally `conversation`, a name of your choosing: later calls with the same one carry the conversation on. The result is the agent's text, with the run's id in `_meta.runId`. A run that failed or was cancelled is a result with `isError`. An agent the key may not run, or an empty `message`, is a JSON-RPC invalid-params error (-32602).

A call files its run under a session, which `GET /runs?session=` and `runSessions` group by: the `conversation`, else the session the call names, else none. `/mcp` installs the `com.cubicecho/session` extension on both eras, so it advertises `capabilities.extensions["com.cubicecho/session"]`, and a client that sees it names the session as `_meta["com.cubicecho/session"] = { id }`. The id is only a label, up to 255 printable characters without spaces; one that breaks those rules, or isn't in that shape, is ignored, not refused. A run the router starts names its own session on every tool call it makes, so an agent called through `/mcp` lands in its caller's session.

A call that asks for progress hears each turn and tool step. Ending the call's request, or disconnecting, cancels the run; a 2025-era client may also cancel with `notifications/cancelled`.

The door takes POST only. There is no session, so GET and DELETE answer 405.

## Questions a tool asks

A tool behind the agent may ask for input (MCP elicitation). The door is stateless, so it reads what your client can answer from each call, not from `initialize`.

- **On 2026-07-28** the client names its capabilities on every request. A question comes back as the call's `input_required` result; the client answers and calls again with its answers, and the run carries on. The SDK's client does this for you through its `elicitation/create` handler. A run whose client doesn't call again within 30 minutes is cancelled.
- **On a 2025 revision** name it in `_meta`, under the 2026-07-28 key:

```ts
const result = await client.callTool({
  name: 'helper',
  arguments: { message: 'Open the vault.' },
  _meta: { 'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } } },
});
```

`elicitation: {}` means form only. On a 2025 revision the question arrives as `elicitation/create` on the call's stream, or on `tasks/result` for a task, and your answer goes to the tool. A call that names no `elicitation`, or not the question's mode, has it declined, and the tool carries on. `_meta["cubicecho.com/can-elicit"]: true` still means form, until every host sends the spec's key.

## Long calls as tasks

Tasks are MCP 2025-11-25's, so a 2025-era client is offered them: every tool has `execution.taskSupport: "optional"`. A call sent as a task is answered at once, and its run goes on without the connection. `tasks/get`, `tasks/result`, `tasks/list` and `tasks/cancel` read it. A task's id is its run's id, so [`/runs`](runs.md) reads it too. A 2026-07-28 client is offered no tasks.

## Agents that call agents

An agent whose worker has a server for this `/mcp` can call other agents. A client that forwards an agent's call names its depth in `_meta["cubicecho.com/agent-depth"]`, and a call past 3 is refused as an `isError` result. A call that names no depth counts as 0. A question asked under the called agent goes up through every agent between to the client at the top, if each call named `elicitation`. The worker program names none, so nothing stops two agents on a worker from calling each other without end: grant its workspace's key only agents that don't call back.
