import { parseOrThrow } from '@cubicecho/server-kit/graphql';
import type { OnWriteConfig, WriteHookPayload } from '@vantreeseba/drizzle-graphql';
import { rebuildAfterCommit, tellHost, writtenRows } from '../graphql/write-guards.ts';
import type { LifecyclePort } from '../ports.ts';
import { workspaceInput } from './input.ts';

/**
 * Validates a workspace write. Its workers are pinned only by `setWorkspaceWorkers`.
 *
 * @param payload - The write about to run.
 * @throws BAD_USER_INPUT for a row that breaks the input rules.
 */
function checkWorkspace({ args }: WriteHookPayload): void {
  for (const row of writtenRows(args)) {
    parseOrThrow(workspaceInput, row);
  }
}

/**
 * Builds the validation, lifecycle and snapshot hooks for `workspaces`.
 *
 * @param lifecycle - The host's lifecycle port, told of each workspace deleted once the delete commits, so it drops
 * its server entries, their instances and their secrets.
 * @returns The hooks, by table.
 */
export function workspaceWriteHooks(lifecycle: LifecyclePort): OnWriteConfig {
  /**
   * Tells the host each deleted workspace is gone, then rebuilds the snapshot, once the delete commits.
   *
   * @param payload - The delete that just ran, with the ids it deleted.
   */
  const afterWorkspaceDelete = (payload: WriteHookPayload): void => {
    const ids: string[] = payload.rows.map((row: { id: string }) => row.id);
    payload.onCommit(async () => {
      for (const id of ids) {
        await tellHost('workspaceDeleted', () => lifecycle.workspaceDeleted(id));
      }
    });
    rebuildAfterCommit(payload);
  };
  return {
    workspaces: {
      insert: { before: checkWorkspace, after: rebuildAfterCommit },
      update: { before: checkWorkspace, after: rebuildAfterCommit },
      delete: { after: afterWorkspaceDelete, columns: ['id'] },
    },
  };
}
