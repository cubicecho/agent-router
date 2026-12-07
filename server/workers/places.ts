// The places runs hold while a stretch of theirs goes: one on its worker and one in its workspace. A place is taken in
// the same tick a run is placed, before anything is awaited, so two requests at once can't both take the last one.

/** A run's places, held until its stretch ends or it turned out not to start. */
export interface RunPlace {
  /** Frees both places. A second call does nothing. */
  release(): void;
}

/** The places held now, on each worker and in each workspace. */
export interface RunPlaces {
  /**
   * Holds a place on a worker and in a workspace. It never waits and never refuses: the caller checks the limits first.
   *
   * @param workerId - The worker, `local`'s id included.
   * @param workspaceId - The workspace.
   * @returns The place.
   */
  take(workerId: string, workspaceId: string): RunPlace;
  /**
   * Counts the places held on a worker.
   *
   * @param workerId - The worker, `local`'s id included.
   * @returns How many.
   */
  onWorker(workerId: string): number;
  /**
   * Counts the places held in a workspace, on every worker together.
   *
   * @param workspaceId - The workspace.
   * @returns How many.
   */
  inWorkspace(workspaceId: string): number;
}

/**
 * Makes the place book for this process.
 *
 * @returns The places, none held.
 */
export function createRunPlaces(): RunPlaces {
  const onWorkers = new Map<string, number>();
  const inWorkspaces = new Map<string, number>();
  const add = (counts: Map<string, number>, key: string, by: number): void => {
    const next = (counts.get(key) ?? 0) + by;
    if (next === 0) {
      counts.delete(key);
    } else {
      counts.set(key, next);
    }
  };
  return {
    take: (workerId, workspaceId) => {
      add(onWorkers, workerId, 1);
      add(inWorkspaces, workspaceId, 1);
      let isHeld = true;
      return {
        release: () => {
          if (isHeld) {
            isHeld = false;
            add(onWorkers, workerId, -1);
            add(inWorkspaces, workspaceId, -1);
          }
        },
      };
    },
    onWorker: (workerId) => onWorkers.get(workerId) ?? 0,
    inWorkspace: (workspaceId) => inWorkspaces.get(workspaceId) ?? 0,
  };
}
