// The event streams a router holds open, so a host can end them at shutdown. They never finish on their own: a
// worker's channel lasts as long as the worker, and a client follows a run for as long as it likes.

/** An answer that streams: Express's `Response` is one. */
export interface StreamingAnswer {
  end(): unknown;
  once(event: 'close', listener: () => void): unknown;
  readonly destroyed: boolean;
  readonly writableEnded: boolean;
}

/** The event streams a router holds open. */
export interface OpenStreams {
  /**
   * Holds a stream until it closes. One added after {@link OpenStreams.endAll} is ended at once.
   *
   * @param answer - The streaming answer, its headers sent.
   */
  add(answer: StreamingAnswer): void;
  /** Ends every open stream cleanly, and every stream added from now on. */
  endAll(): void;
}

/**
 * Ends an answer, unless it is already over.
 *
 * @param answer - The answer.
 */
function endAnswer(answer: StreamingAnswer): void {
  if (answer.destroyed === false && answer.writableEnded === false) {
    answer.end();
  }
}

/**
 * Makes an empty set of open streams.
 *
 * @returns The set.
 */
export function createOpenStreams(): OpenStreams {
  const open = new Set<StreamingAnswer>();
  let isEnding = false;
  return {
    add(answer) {
      if (isEnding) {
        endAnswer(answer);
        return;
      }
      open.add(answer);
      answer.once('close', () => open.delete(answer));
    },
    endAll() {
      isEnding = true;
      for (const answer of open) {
        endAnswer(answer);
      }
      open.clear();
    },
  };
}
