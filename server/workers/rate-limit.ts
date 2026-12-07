import { MS_PER_SECOND } from '../core/wire.ts';

// server-kit's `createRateLimiter` does this job, but its `/auth` entry loads better-auth, which this package does not
// depend on. This is the same sliding window, for the join doors alone, until the kit serves its limiter apart.

/** Past this many keys, a hit sweeps out the ones whose window has passed. */
const SWEEP_AT_KEYS = 1_000;

/** Counts attempts per key over a sliding window, in this process. */
export interface RateLimiter {
  /**
   * Records one attempt against a key, unless it has used its budget.
   *
   * @param key - Who is counted, such as a door and an address.
   * @returns null when the attempt is let through, otherwise the seconds until the next one would be.
   */
  hit(key: string): number | null;
}

/**
 * Builds a limiter that holds its counts in this process.
 *
 * @param maxAttempts - Attempts allowed per key inside one window.
 * @param windowMs - How long an attempt counts against its key.
 * @param now - The clock, in milliseconds since the epoch.
 * @returns The limiter. A refused attempt is not counted, so hammering a closed door does not keep it closed.
 */
export function createRateLimiter(maxAttempts: number, windowMs: number, now: () => number): RateLimiter {
  /** When each key was last let through, oldest first. */
  const attempts = new Map<string, number[]>();
  const recent = (key: string, at: number): number[] =>
    (attempts.get(key) ?? []).filter((attempt) => attempt + windowMs > at);
  return {
    hit(key) {
      const at = now();
      const times = recent(key, at);
      if (times.length >= maxAttempts) {
        const oldest = times[0] ?? at;
        return Math.ceil((oldest + windowMs - at) / MS_PER_SECOND);
      }
      attempts.set(key, [...times, at]);
      if (attempts.size > SWEEP_AT_KEYS) {
        for (const known of attempts.keys()) {
          if (recent(known, at).length === 0) {
            attempts.delete(known);
          }
        }
      }
      return null;
    },
  };
}
