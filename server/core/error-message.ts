/**
 * Reads the message of any caught value.
 *
 * @param error - Whatever was thrown.
 * @returns `error.message` for an Error, otherwise `String(error)`.
 *
 * @remarks
 * server-kit has one too, but the runner and the worker program use this, and its entry would bundle Yoga into theirs.
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
