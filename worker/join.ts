import { setTimeout as delay } from 'node:timers/promises';
import { errorMessage } from '../server/core/error-message.ts';
import { hashJoinSecret, JoinStatus, joinCode } from '../server/core/join.ts';
import { HttpStatus } from '../server/core/wire.ts';
import {
  type JoinAnswer,
  type JoinAsk,
  joinAnswerSchema,
  WORKERS_PATH,
  WorkerDoor,
} from '../server/runner/protocol.ts';
import { forgetJoinSecret, joinSecret, savedKeyPath, saveKey } from './saved.ts';
import { workerVersion } from './version.ts';

/** What a worker asks to join with. */
export interface JoinOptions {
  /** The router's address, with no trailing slash. */
  url: string;
  /** The work root, where the secret and then the key are kept. */
  root: string;
  /** The machine it runs on. */
  host: string;
  /** The names of its own servers, for the admin to see. */
  servers: readonly string[];
  /** How often it asks how the request is. */
  pollMs: number;
  /** Stops the asking. */
  signal: AbortSignal;
  /**
   * Makes the requests.
   *
   * @defaultValue `globalThis.fetch`
   */
  fetch?: typeof globalThis.fetch;
}

/** The request to join has ended without a key: the message says why, and what to do. */
export class JoinRefusedError extends Error {
  /**
   * @param message - Why, and what to do.
   */
  constructor(message: string) {
    super(message);
    this.name = 'JoinRefusedError';
  }
}

/** What the worker says when a request ended without a key, by how it ended. */
const ENDED: Readonly<Record<Exclude<JoinStatus, typeof JoinStatus.Approved | typeof JoinStatus.Waiting>, string>> = {
  [JoinStatus.Rejected]: 'An admin rejected the request to join. Start the worker again to ask again.',
  [JoinStatus.Expired]:
    'The request to join expired: no admin approved it in time, or its key was not collected in time. Start the ' +
    'worker again to ask again.',
  [JoinStatus.Collected]:
    "THE ROUTER ALREADY HANDED THIS REQUEST'S KEY TO SOMEONE ELSE. Something else on the network may have read the " +
    'join secret and collected the key first. Delete that worker in the router, and start this one again to ask again.',
};

/** What the worker says when the router has no request for its secret. */
const UNKNOWN =
  'The router has no request to join with this secret: it ended and was cleared. Start the worker again to ask again.';

/** What a join door is posted. */
type JoinBody = JoinAsk | { secret: string };

/**
 * Whether an answer is one to try again after: the router busy, limiting, or failing.
 *
 * @param status - The answer's status.
 * @returns True for 429 and every 5xx.
 */
function isPassing(status: number): boolean {
  return status === HttpStatus.TooManyRequests || status >= HttpStatus.InternalServerError;
}

/**
 * Reads a refusal's message.
 *
 * @param response - The answer.
 * @returns Its `error`, or its status.
 */
async function refusalOf(response: Response): Promise<string> {
  const body: unknown = await response.json().catch(() => undefined);
  const said = typeof body === 'object' && body !== null && 'error' in body ? body.error : undefined;
  return typeof said === 'string' ? said : `the router answered ${response.status}`;
}

/**
 * Asks the router to join, and waits for an admin to approve or reject it. The secret is made on the first ask and
 * kept in the work root, so a worker that restarts while it waits carries on with the same request and code.
 *
 * @param options - The router, the work root, what the worker says of itself, and how often to ask.
 * @returns The worker key, saved in the work root, once the request is approved. The secret is then deleted.
 * @throws JoinRefusedError when the request is rejected or expires, its key was collected by someone else, or the
 * router refuses the request itself; the secret is deleted then too. Rejects with the signal's reason when it aborts.
 */
export async function joinRouter(options: JoinOptions): Promise<string> {
  const { url, root, host, servers, pollMs, signal, fetch = globalThis.fetch } = options;
  const secret = joinSecret(root);
  const secretHash = hashJoinSecret(secret);
  const code = joinCode(secretHash);
  const ask: JoinAsk = { host, version: workerVersion(), servers: [...servers], secretHash };
  console.log(`[worker] asking ${url} to join as ${host}, with join code ${code}`);
  console.log(`[worker] waiting for an admin to approve it with approveJoin, giving the code ${code}`);

  /**
   * Ends the request without a key: the secret goes, so the next start asks again.
   *
   * @param message - Why.
   * @returns Never: it throws.
   */
  const end = (message: string): never => {
    forgetJoinSecret(root);
    throw new JoinRefusedError(message);
  };

  /**
   * Posts to a join door, reading a network failure, 429 or a 5xx as one to try again after.
   *
   * @param door - The door.
   * @param body - What to post.
   * @returns The answer, or null to try again.
   */
  const attempt = async (door: WorkerDoor, body: JoinBody): Promise<Response | null> => {
    let response: Response;
    try {
      response = await fetch(`${url}${WORKERS_PATH}${door}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      if (signal.aborted) {
        throw signal.reason;
      }
      console.warn(`[worker] asking to join: ${errorMessage(error)}. Asking again.`);
      return null;
    }
    if (isPassing(response.status)) {
      console.warn(`[worker] asking to join: ${await refusalOf(response)} Asking again.`);
      return null;
    }
    if (response.status === HttpStatus.NotFound && door === WorkerDoor.JoinCollect) {
      await response.body?.cancel().catch(() => undefined);
      return end(UNKNOWN);
    }
    if (response.ok === false) {
      return end(`The router refused the request to join: ${await refusalOf(response)}`);
    }
    return response;
  };

  /**
   * Reads one answer of the collect door's.
   *
   * @param response - The answer.
   * @returns The key once approved, or null while the request waits.
   */
  const read = async (response: Response): Promise<string | null> => {
    const parsed = joinAnswerSchema.safeParse(await response.json().catch(() => undefined));
    if (parsed.success === false) {
      console.warn('[worker] asking to join: the router answered something this worker cannot read. Asking again.');
      return null;
    }
    const answer: JoinAnswer = parsed.data;
    if (answer.status === JoinStatus.Waiting) {
      return null;
    }
    if (answer.status === JoinStatus.Approved) {
      saveKey(root, answer.key);
      forgetJoinSecret(root);
      console.log(`[worker] approved as ${answer.worker}; its key is saved in ${savedKeyPath(root)}`);
      return answer.key;
    }
    return end(ENDED[answer.status]);
  };

  // Asked until the router has the request, then asked how it is until it ends.
  let isAsked = false;
  for (;;) {
    if (isAsked === false) {
      const asked = await attempt(WorkerDoor.Join, ask);
      await asked?.body?.cancel().catch(() => undefined);
      isAsked = asked !== null;
    }
    const collected = isAsked ? await attempt(WorkerDoor.JoinCollect, { secret }) : null;
    const key = collected === null ? null : await read(collected);
    if (key !== null) {
      return key;
    }
    await delay(pollMs, undefined, { signal });
  }
}
