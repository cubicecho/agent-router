# Read and cancel runs

`/runs` serves the runs of the workspace a key belongs to: their records, their events, live or stored, and a cancel. This page covers each path and the statuses.

## Paths

| Request | Answers |
| --- | --- |
| `GET /runs?session=&limit=` | `{ runs }`, the newest first. `limit` is 1 to 100, 25 by default |
| `GET /runs/<id>` | one record |
| `GET /runs/<id>/events?after=` | `{ runId, events }`, from after that `seq` |
| `GET /runs/<id>/events` with `accept: text/event-stream` | every event, then live ones, until the run ends |
| `POST /runs/<id>/cancel` | the record. The body, `{ "reason" }`, may be left out |

```bash
curl -s localhost:3100/runs/$RUN_ID -H "authorization: Bearer $AGENT_ROUTER_KEY"
curl -sN localhost:3100/runs/$RUN_ID/events \
  -H "authorization: Bearer $AGENT_ROUTER_KEY" -H 'accept: text/event-stream'
curl -s -X POST localhost:3100/runs/$RUN_ID/cancel \
  -H "authorization: Bearer $AGENT_ROUTER_KEY" -H 'content-type: application/json' \
  -d '{"reason":"the user closed the window"}'
```

The run's id is the `X-Run-Id` header of a `/v1` answer, or `_meta.runId` of an MCP result.

## Records

A record holds `id`, `agent`, `agentId`, `revisionId`, `workspace`, `worker`, `conversation`, `session`, `status`, `input`, `user`, `startedAt`, `waitingSince`, `finishedAt`, `usage` and `error`. `session` is the conversation's key, else `X-Session-Id` on `/v1` or `_meta["com.cubicecho/session"].id` on `/mcp`. `worker` is `local` for a run inside the router. The answer's text isn't in it: it is in the `/v1` answer and the `output` events. Records are kept for 30 days.

| `status` | Means |
| --- | --- |
| `running` | going now |
| `waiting` | it handed the app's tool calls back, and waits for their answers |
| `completed` | it answered |
| `failed` | it ended with `error` |
| `cancelled` | it was cancelled, `error` saying why |
| `expired` | nobody answered its tool calls in 24 hours |

Cancelling a run that has ended changes nothing, and answers its record.

## Events

Events are agent-core's `RunEvent`s: `seq` orders them, `kind` says what happened, and the last is `done`. `seq` may skip numbers, since stretches of streamed output are stored joined. A client that reconnects sends `Last-Event-ID`, or `after`, with the last `seq` it has.

## Errors

`{ error, code }`, with `UNAUTHENTICATED` (401), `NOT_FOUND` (404, another workspace's run included) or `BAD_USER_INPUT` (400).
