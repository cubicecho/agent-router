/** The HTTP statuses this server sends by hand. */
export const HttpStatus = {
  Ok: 200,
  Accepted: 202,
  Found: 302,
  BadRequest: 400,
  Unauthorized: 401,
  Forbidden: 403,
  NotFound: 404,
  MethodNotAllowed: 405,
  Conflict: 409,
  PayloadTooLarge: 413,
  UnprocessableEntity: 422,
  TooManyRequests: 429,
  InternalServerError: 500,
  BadGateway: 502,
  ServiceUnavailable: 503,
  GatewayTimeout: 504,
} as const;
export type HttpStatus = (typeof HttpStatus)[keyof typeof HttpStatus];

/** The `code` a REST door answers its own failure with, as Yoga masks one on /graphql. The log says why. */
export const INTERNAL_ERROR = 'INTERNAL_SERVER_ERROR' as const;

/** What every workspace key starts with, so a leaked one is recognisable as the router's. */
export const KEY_PREFIX = 'air_';
/** What every worker key starts with, so no door for apps or people mistakes one for theirs. */
export const WORKER_KEY_PREFIX = 'aiw_';

/**
 * The address a run's endpoint points at when it uses the router's models. No server answers it: the run's model
 * `fetch` hands every call to the models area. `.invalid` is reserved, so a call that escaped would go nowhere.
 */
export const MODELS_BASE_URL = 'http://models.ai-router.invalid/v1';

/** Milliseconds in one second. */
export const MS_PER_SECOND = 1000;
/** Milliseconds in one minute. */
export const MS_PER_MINUTE = 60_000;
/** Milliseconds in one hour. */
export const MS_PER_HOUR = 3_600_000;
/** Seconds in one minute. */
export const SECONDS_PER_MINUTE = 60;
/** Seconds in one day. */
export const SECONDS_PER_DAY = 86_400;
/** Milliseconds in one day. */
export const MS_PER_DAY = 86_400_000;

/**
 * The `_meta` key a run's tool call carries its depth under: how many agents deep the agent it would start is. `/mcp`
 * reads it to refuse calls past `RUN_DEFAULTS.maxAgentDepth`. Only the number is sent, never a run's id.
 */
export const AGENT_DEPTH_META_KEY = 'cubicecho.com/agent-depth';

/**
 * The `_meta` key a tool call names the session it was made in under: the app's conversation that the calling run
 * belongs to. `/mcp` files the run a call starts under it, so one session's runs group together however many agents
 * they passed through. agent-core exports the same key as `SESSION_META_KEY`. A label only.
 */
export const SESSION_META_KEY = 'com.cubicecho/session';

/**
 * The `_meta` key that ties a message to the task it is about, in MCP's 2025-11-25 tasks. SDK 2 keeps parsing task
 * vocabulary but no longer serves it, so `/mcp` names the key itself.
 */
export const RELATED_TASK_META_KEY = 'io.modelcontextprotocol/related-task';

/** The `_meta` key a task's progress notification carries the run's `RunEvent` under. */
export const RUN_EVENT_META_KEY = 'cubicecho.com/run-event';

/**
 * The `_meta` key every request names its client's capabilities under, as MCP's 2026-07-28 revision has it. `/mcp` is
 * stateless, so a caller says on each call whether it can answer a server's questions, and in which modes.
 */
export const CLIENT_CAPABILITIES_META_KEY = 'io.modelcontextprotocol/clientCapabilities';

/**
 * The `_meta` key a tool call said its caller can answer a server's questions under, in form mode, before MCP named
 * {@link CLIENT_CAPABILITIES_META_KEY}.
 *
 * @deprecated Read until ai-router's tools area sends the spec's key; send {@link CLIENT_CAPABILITIES_META_KEY}.
 */
export const CAN_ELICIT_META_KEY = 'cubicecho.com/can-elicit';

/** The ways a server may ask a question: a form the client fills in, or a URL it opens. */
export const ElicitMode = { Form: 'form', Url: 'url' } as const;
export type ElicitMode = (typeof ElicitMode)[keyof typeof ElicitMode];
