/**
 * The worker protocol: what a remote worker and the router say to each other, shared by both ends.
 *
 * @remarks
 * A worker dials in with its worker key and holds one server-sent event stream open, the channel, which carries what
 * the router asks of it. Everything the worker says goes up as an ordinary request, each scoped to one run the router
 * assigned it. The router answers every run-scoped request for a run that is not running on that worker with 404.
 *
 * It lives beside the runner, not in `workers/`, because the worker program imports it without the router.
 */
import { z } from 'zod';
import { JoinStatus } from '../core/join.ts';
import { nameSchema } from '../core/names.ts';
import type { RunAssignment, RunOutcome } from './assignment.ts';

/** Where the worker doors are mounted. */
export const WORKERS_PATH = '/workers';

/**
 * The DNS-SD service type a router announces itself as on the local network, `_agent-router._tcp`, for a worker that
 * asks to join to find it. Its TXT record holds {@link ROUTER_TXT} and never a secret.
 */
export const ROUTER_SERVICE_TYPE = 'agent-router';

/** The keys of the `_agent-router._tcp` TXT record, and its layout's version. */
export const ROUTER_TXT = {
  /** The key the layout's version is under. */
  layoutKey: 'txtvers',
  /** The layout's version. */
  layout: '1',
  /** The key the router's release is under. */
  versionKey: 'v',
} as const;

/** The doors, under {@link WORKERS_PATH}. */
export const WorkerDoor = {
  /** `GET`: the channel, a server-sent event stream of {@link ChannelMessage}s. */
  Channel: '/channel',
  /** `POST` a {@link WorkerHello}: who the worker is and the tools it offers. */
  Hello: '/hello',
  /** The run's model calls, as an OpenAI-compatible base URL: `/chat/completions`, `/models`. */
  Model: '/model',
  /** `POST` a {@link RouterToolCall}, answered with a {@link RouterToolAnswer}. */
  Tools: '/tools/call',
  /** `POST` a {@link WorkerQuestion}, answered with an MCP `ElicitResult`. */
  Elicit: '/elicit',
  /** `POST` an {@link EventBatch}. */
  Events: '/events',
  /** `POST` the stretch's {@link RunOutcome}. */
  Finish: '/finish',
  /** `POST` a {@link JoinAsk}, with no key: a worker asking to join. Answered with a {@link JoinAnswer}. */
  Join: '/join',
  /** `POST` a {@link JoinCollect}, with no key: how the request is, and its key once approved. A {@link JoinAnswer}. */
  JoinCollect: '/join/collect',
} as const;
export type WorkerDoor = (typeof WorkerDoor)[keyof typeof WorkerDoor];

/**
 * The path of one of a run's doors, under {@link WORKERS_PATH}.
 *
 * @param runId - The run.
 * @param door - Its door.
 * @returns The path, such as `/runs/<id>/events`.
 */
export function runDoorPath(runId: string, door: WorkerDoor): string {
  return `/runs/${encodeURIComponent(runId)}${door}`;
}

/**
 * The `code` of a run door's 404 for a run that is not executing on the calling worker: the router dropped it, or
 * never assigned it there. Distinct from the models area's own 404s, which the model door passes through.
 */
export const RUN_NOT_FOUND = 'run_not_found';

/** What the channel carries, by its server-sent event name. */
export const ChannelMessageType = {
  /** A stretch of a run to execute: a {@link RunAssignment}. */
  Assign: 'assign',
  /** Stop a run: its loop, its model and tool calls. */
  Cancel: 'cancel',
  /** Nothing, so a quiet channel is known to be open. */
  Ping: 'ping',
} as const;
export type ChannelMessageType = (typeof ChannelMessageType)[keyof typeof ChannelMessageType];

/** A stretch of a run for the worker to execute. */
export interface AssignMessage {
  type: typeof ChannelMessageType.Assign;
  assignment: RunAssignment;
}

/** A run the worker must stop. It still finishes the run, with a failed outcome. */
export interface CancelMessage {
  type: typeof ChannelMessageType.Cancel;
  runId: string;
  reason: string;
}

/** A heartbeat. */
export interface PingMessage {
  type: typeof ChannelMessageType.Ping;
}

/** One message on the channel. */
export type ChannelMessage = AssignMessage | CancelMessage | PingMessage;

/** One of a local server's tools, as MCP lists it. */
export const localToolSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  inputSchema: z.record(z.string(), z.unknown()),
});
export type LocalTool = z.infer<typeof localToolSchema>;

/** One of the worker's own servers, and its tools. */
export const localServerSchema = z.object({
  name: z.string().min(1),
  tools: z.array(localToolSchema),
});
export type LocalServer = z.infer<typeof localServerSchema>;

/** What a worker says when its channel opens, and again whenever its servers or tools change. */
/** A model a worker's own loop offers: run by the worker, not through the router. */
export const offeredModelSchema = z.object({
  /**
   * The provider's name, as a model id starts. Shared by workers that offer the same models, so they take the same
   * agents' runs: not the worker's own name.
   */
  provider: nameSchema("A model's provider"),
  /** The model's id at that provider. */
  id: z.string().min(1),
});
export type OfferedModel = z.infer<typeof offeredModelSchema>;

/** The most runs a worker older than {@link WorkerHello}'s `maxConcurrentRuns` runs at once. */
export const OLDER_WORKER_RUN_LIMIT = 8;

export const workerHelloSchema = z.object({
  /** The machine it runs on, as its owner would recognise it. */
  host: z.string().min(1),
  /** The worker program's version. */
  version: z.string().min(1),
  /** The servers it offers runs, called on the worker itself. */
  servers: z.array(localServerSchema),
  /**
   * The runs it holds now. The router ends at once any run it sent this worker on an earlier channel that is not here:
   * a worker that restarted holds none. Absent, from a worker older than the field, the router keeps them.
   */
  runs: z.array(z.string().min(1)).optional(),
  /**
   * The models its own loop offers, for a worker whose loop calls its model itself rather than the router's. A worker
   * that says some takes only the runs of agents that name one of them. Absent or empty for one on the standard loop,
   * which takes the runs of agents whose model is a provider's it is given.
   */
  models: z.array(offeredModelSchema).optional(),
  /**
   * The most runs its machine's owner lets it run at once, or null for no limit of its own. Absent, from a worker older
   * than the field, it is {@link OLDER_WORKER_RUN_LIMIT}, past which such a worker fails a run it is sent.
   */
  maxConcurrentRuns: z.number().int().positive().nullable().optional(),
});
export type WorkerHello = z.infer<typeof workerHelloSchema>;

/** A worker with no key asking to join, for an admin to approve. */
export const joinAskSchema = z.object({
  /** The machine it runs on, as its owner would recognise it. */
  host: z.string().min(1),
  /** The worker program's version. */
  version: z.string().min(1),
  /** The names of the servers it offers runs. */
  servers: z.array(z.string().min(1)),
  /** SHA-256 of its join secret, in hex. The secret itself is sent only to collect. */
  secretHash: z.string().regex(/^[0-9a-f]{64}$/, "secretHash is the join secret's SHA-256, in lower-case hex."),
});
export type JoinAsk = z.infer<typeof joinAskSchema>;

/** A worker asking how its request is, with the secret whose hash it asked with. */
export const joinCollectSchema = z.object({ secret: z.string().min(1) });
export type JoinCollect = z.infer<typeof joinCollectSchema>;

/**
 * How a join request is. `approved` carries the worker key, and only once: every collect after it is `collected`.
 */
export type JoinAnswer =
  | { status: typeof JoinStatus.Approved; key: string; worker: string }
  | { status: Exclude<JoinStatus, typeof JoinStatus.Approved> };

/** A join answer as the worker reads it. */
export const joinAnswerSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal(JoinStatus.Approved), key: z.string().min(1), worker: z.string().min(1) }),
  z.object({
    status: z.enum([JoinStatus.Waiting, JoinStatus.Rejected, JoinStatus.Expired, JoinStatus.Collected]),
  }),
]);

/** A call to one of the router's servers, made for the run. */
export const routerToolCallSchema = z.object({
  /** The server's id, as the run's targets name it. */
  server: z.string().min(1),
  /** The tool's own name on its server. */
  tool: z.string().min(1),
  args: z.record(z.string(), z.unknown()),
  /** The model's call, as the loop numbered it. */
  call: z.object({ id: z.string().min(1), name: z.string().min(1) }),
});
export type RouterToolCall = z.infer<typeof routerToolCallSchema>;

/** A question one of the worker's own servers put during a call of the run's, for whoever the run answers to. */
export const workerQuestionSchema = z.object({
  /** The model's call the server was answering when it asked, as the loop numbered it. */
  call: z.object({ id: z.string().min(1), name: z.string().min(1) }),
  /** The question, as MCP's `elicitation/create` sends it. The router reads the rest of its shape. */
  params: z.looseObject({ message: z.string(), mode: z.string().optional() }),
});
export type WorkerQuestion = z.infer<typeof workerQuestionSchema>;

/** What a router tool said: its text, or the failure the model is told. */
export type RouterToolAnswer = { ok: true; text: string } | { ok: false; error: string };

/**
 * A batch of the loop's events, as agent-core's `RunEventInput`, in order. The router numbers them, so they carry no
 * `seq`, and checks only that each is an object with a `kind`.
 */
export const eventBatchSchema = z.object({
  events: z.array(z.looseObject({ kind: z.string().min(1) })),
});
export type EventBatch = z.infer<typeof eventBatchSchema>;

/** A stretch's end, as the worker reports it. The shape is the runner's {@link RunOutcome}. */
export const runOutcomeSchema = z.discriminatedUnion('ok', [
  z.looseObject({
    ok: z.literal(true),
    messages: z.array(z.unknown()),
    usage: z.unknown(),
    loaded: z.array(z.string()),
    finishReason: z.unknown(),
    handedBack: z.array(z.string()),
    model: z.string().min(1).optional(),
  }),
  // A failure's usage may be unknown, and JSON leaves an undefined one out.
  z.object({
    ok: z.literal(false),
    error: z.string(),
    usage: z.unknown().optional(),
    model: z.string().min(1).optional(),
  }),
]);

/** Re-exported so both ends name the same shapes. */
export type { RunAssignment, RunOutcome };
