import { ErrorCode } from '@cubicecho/server-kit/graphql';
import { createRateLimiter, type RateLimiter } from '@cubicecho/server-kit/rate-limit';
import express, { type Request, type Response, type Router } from 'express';
import { GraphQLError } from 'graphql';
import type { JoinSettings } from '../core/defaults.ts';
import { HttpStatus } from '../core/wire.ts';
import type { DB } from '../db/client.ts';
import type { SnapshotHost } from '../db/snapshot.ts';
import { joinAskSchema, joinCollectSchema, WorkerDoor } from '../runner/protocol.ts';
import { askToJoin, collectJoin } from './joins.ts';

/** What the join doors talk to. */
export interface JoinRoutesDeps {
  db: DB;
  /** Rebuilt once a key is collected, so the worker can dial in with it at once. */
  snapshot: SnapshotHost;
  settings: JoinSettings;
  now: () => Date;
}

/** Who a refused join request is counted as when Express read no address. */
const UNKNOWN_ADDRESS = 'unknown';

/**
 * Answers in the worker doors' error format.
 *
 * @param response - The answer.
 * @param status - The HTTP status.
 * @param code - The code.
 * @param error - What the worker is told.
 */
function refuse(response: Response, status: HttpStatus, code: ErrorCode, error: string): void {
  response.status(status).json({ error, code });
}

/**
 * Counts one request against its address, and refuses it with 429 once the address has used its budget.
 *
 * @param limiter - The door's limiter.
 * @param request - The request.
 * @param response - The answer.
 * @returns True when the request may go on.
 */
function isLetThrough(limiter: RateLimiter, request: Request, response: Response): boolean {
  try {
    limiter.hit(request.ip ?? UNKNOWN_ADDRESS);
    return true;
  } catch (error) {
    // The kit's limiter refuses with a coded GraphQL error; a door answers it as a 429.
    if (error instanceof GraphQLError === false || error.extensions.code !== ErrorCode.TooManyRequests) {
      throw error;
    }
    const retryAfter = Number(error.extensions.retryAfter);
    response.setHeader('retry-after', String(retryAfter));
    const said = `Too many requests from this address. Try again in ${retryAfter}s.`;
    refuse(response, HttpStatus.TooManyRequests, ErrorCode.TooManyRequests, said);
    return false;
  }
}

/**
 * Builds the two join doors, the only worker doors that take no worker key: a worker asking to join, and collecting
 * its key once an admin approves it. Both are rate-limited by address. A request no door here serves goes on to the
 * doors that need a key.
 *
 * @param deps - The database, the snapshot, the join settings and the clock.
 * @returns The router, to mount at `WORKERS_PATH` before the key check.
 */
export function createJoinRoutes({ db, snapshot, settings, now }: JoinRoutesDeps): Router {
  const { windowMinutes } = settings;
  const clock = (): number => now().getTime();
  const asks = createRateLimiter({ maxAttempts: settings.asksPerWindow, windowMinutes }, clock);
  const collects = createRateLimiter({ maxAttempts: settings.collectsPerWindow, windowMinutes }, clock);
  const router = express.Router();
  const json = express.json({ limit: settings.bodyLimit });

  router.post(WorkerDoor.Join, json, async (request: Request, response: Response) => {
    if (isLetThrough(asks, request, response) === false) {
      return;
    }
    const parsed = joinAskSchema.safeParse(request.body);
    if (parsed.success === false) {
      const said = "Send the join request: the worker's host, its version, its servers' names and its secretHash.";
      refuse(response, HttpStatus.BadRequest, ErrorCode.BadUserInput, said);
      return;
    }
    const outcome = await askToJoin(db, parsed.data, request.ip ?? null, settings, now());
    if (outcome.ok === false) {
      const said = `${settings.maxWaiting} workers already wait to join. Ask an admin to approve or reject them first.`;
      refuse(response, HttpStatus.TooManyRequests, ErrorCode.TooManyRequests, said);
      return;
    }
    response.json({ status: outcome.status });
  });

  router.post(WorkerDoor.JoinCollect, json, async (request: Request, response: Response) => {
    if (isLetThrough(collects, request, response) === false) {
      return;
    }
    const parsed = joinCollectSchema.safeParse(request.body);
    if (parsed.success === false) {
      refuse(response, HttpStatus.BadRequest, ErrorCode.BadUserInput, 'Send the join secret: { secret }.');
      return;
    }
    const answer = await collectJoin(db, parsed.data.secret, now());
    if (answer === null) {
      const said = 'No join request has that secret: it was never made, or it ended and was cleared.';
      refuse(response, HttpStatus.NotFound, ErrorCode.NotFound, said);
      return;
    }
    if ('key' in answer) {
      // Before answering, so the worker can dial in with the key at once.
      await snapshot.rebuild();
      console.info(`[workers] worker ${answer.worker} collected its key`);
    }
    response.json(answer);
  });

  return router;
}
