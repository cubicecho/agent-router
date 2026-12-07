# Call agents with an OpenAI client

`/v1` is an OpenAI-compatible endpoint whose models are the agents a workspace key may run. This page covers calling it, streaming, the app's own tools, questions a tool asks, conversations, retries, which request fields are taken, and the errors.

- [Call an agent](#call-an-agent)
- [Streaming](#streaming)
- [The app's own tools](#the-apps-own-tools)
- [Questions a tool asks](#questions-a-tool-asks)
- [Conversations and sessions](#conversations-and-sessions)
- [Safe retries](#safe-retries)
- [Request fields](#request-fields)
- [Errors](#errors)

## Call an agent

Send the workspace key as `Authorization: Bearer` or `x-api-key`. `model` is the agent's name, not a provider's model.

```bash
curl -si localhost:3100/v1/chat/completions \
  -H "authorization: Bearer $AGENT_ROUTER_KEY" -H 'content-type: application/json' \
  -d '{"model":"helper","messages":[{"role":"user","content":"Say hello."}]}'

curl -s localhost:3100/v1/models -H "authorization: Bearer $AGENT_ROUTER_KEY"
```

With the `openai` package:

```ts
import OpenAI from 'openai';

const client = new OpenAI({ baseURL: 'http://localhost:3100/v1', apiKey: process.env.AGENT_ROUTER_KEY });
const { data, response } = await client.chat.completions
  .create({ model: 'helper', messages: [{ role: 'user', content: 'Say hello.' }] })
  .withResponse();
console.log(data.choices[0]?.message.content, response.headers.get('x-run-id'));
```

`X-Run-Id` names the run, for [its record](runs.md). `GET /v1/models` lists the agents the key may run, with `context_length` where the provider states one. It serves only `models`, `models/<agent>` and `chat/completions`.

A run lasts at most 30 minutes. It is cancelled when the app disconnects, unless the request carried an `Idempotency-Key`.

## Streaming

With `"stream": true` the answer is `chat.completion.chunk` events, ending `data: [DONE]`. The agent's thinking and its tool steps arrive as `delta.reasoning_content`. `stream_options.include_usage` adds a usage chunk. A run that fails midway sends an `error` event and no `[DONE]`.

With `"agent_core": { "progress": true }`, each run event arrives instead as a chunk with empty `choices` and the event in `agent_core.event`. Not streamed, the events are in the answer's `agent_core.events`.

## The app's own tools

Send them as `tools`. When the agent calls one, the answer ends with `finish_reason: "tool_calls"` and the run waits, up to 24 hours. Send the conversation again with the assistant message and one `tool` message for each call, and the same run carries on under the same `X-Run-Id`.

```ts
import OpenAI from 'openai';

const client = new OpenAI({ baseURL: 'http://localhost:3100/v1', apiKey: process.env.AGENT_ROUTER_KEY });
const tools: OpenAI.ChatCompletionTool[] = [
  {
    type: 'function',
    function: {
      name: 'get_answer',
      description: 'Asks the user a question.',
      parameters: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] },
    },
  },
];
const messages: OpenAI.ChatCompletionMessageParam[] = [{ role: 'user', content: 'Ask me which one.' }];

for (;;) {
  const { choices } = await client.chat.completions.create({ model: 'helper', messages, tools });
  const message = choices[0]?.message;
  if (message?.tool_calls === undefined) {
    console.log(message?.content);
    break;
  }
  messages.push(message);
  for (const call of message.tool_calls) {
    messages.push({ role: 'tool', tool_call_id: call.id, content: 'The red one.' });
  }
}
```

- Answer every call of the last answer at once, under the ids it gave.
- The agent decides when it calls a tool: `tool_choice` may only be `auto`. At most 128 tools.
- An app tool with the name of one of the agent's own is left out and named in `X-AI-Router-Pruned-Tools`. The agent's answers it.
- `agent_core.artifactTool` names the app tool the agent records what it made with, such as an app's `record_artifact`. The run's loop tells the model of it and never calls it itself. It must be one of the request's `tools`, and a resume without `tools` keeps the run's.
- What the run made comes back as `artifact` events. One a tool linked has `link`. One the loop read off a write has `source: "detected"` and `action` (`created`, `updated`, `moved`, `deleted`), and one an app's answer named has `source: "declared"`.

## Questions a tool asks

A tool behind the agent may ask for input (MCP elicitation), from the router's servers, a worker's own, or an agent the agent called. With `agent_core.progress`, the answer then ends with `finish_reason: "tool_calls"` and one call of `agent_core_elicit`, whose arguments are the question: `message`, and `requestedSchema` for a form. Answer it as an app tool, with a `tool` message whose content is the answer as JSON, such as `{"action":"accept","content":{"code":"42"}}`, or `{"action":"decline"}`. The same tool call then carries on. Without `progress`, every question is declined. The run records the question, the action and the names of the fields filled in, never their values.

## Conversations and sessions

Without a header, a request is stateless and sends its whole conversation. With `X-Conversation-Id: <a name of your choosing>`, the router keeps the history: send only the new user messages. One conversation belongs to one agent, takes one run at a time, and is deleted after 72 idle hours.

`X-Session-Id` only labels the run, for `GET /runs?session=` and `runSessions`. A conversation's id is its session. Both are up to 255 printable characters without spaces.

## Safe retries

Send `Idempotency-Key` (up to 255 characters). A repeat with the same body answers with the same run, waiting for it if it is still going. A different body answers 422 `idempotency_key_reused`; `stream` and `stream_options` may differ. A key is kept for 24 hours after its run ends.

## Request fields

| Field | What the router does |
| --- | --- |
| `temperature`, `max_tokens` or `max_completion_tokens`, `reasoning_effort` | sets them for the agent's model |
| any other sampling field, `response_format`, `parallel_tool_calls` | passes it to the model |
| `user` | records it on the run |
| leading `system` and `developer` messages | stacks them under the agent's own prompt, as its `app_system` part |
| `agent_core.prompt` | stacks the app's named parts, as the agent's parts allow |
| `agent_core.servers` | narrows the run to these tool servers, and never adds one |
| `agent_core.progress` | sends the run's events |
| `agent_core.artifactTool` | tells the agent which app tool records what it made |
| `n` above 1, `functions`, `function_call`, `stream_options` other than `include_usage`, `ai_router`, a field the agent locks | refuses with 400 naming the field |

A body is at most 8 MB. A field sent as null counts as not sent.

## Errors

OpenAI's envelope, `{ error: { message, type, param, code } }`. Branch on `code`:

| Status | `code` | When |
| --- | --- | --- |
| 400 | `invalid_request` | a field is refused, named in `param` |
| 401 | `invalid_api_key` | no live workspace key |
| 404 | `model_not_found` | no such agent, or not granted to this workspace |
| 409 | `run_cancelled`, `run_in_progress`, `run_expired` | the run the request names ended or isn't waiting |
| 409 | `conversation_busy` | the conversation has a run going or waiting |
| 413 | `request_too_large` | the body is too big |
| 422 | `idempotency_key_reused` | the key started a run with another body |
| 500 | `run_failed` | the run failed: the message says why, a provider's error included |
| 503 | `worker_offline`, `worker_off`, `worker_busy`, `no_worker` | no [worker](workers.md) that offers the agent's model can take the run; the message says why of each. Nothing was recorded, so try again |
| 503 | `workspace_busy` | the workspace is at its [limit of runs at once](workers.md#limit-the-runs-at-once). Nothing was recorded, so try again when a run ends |
