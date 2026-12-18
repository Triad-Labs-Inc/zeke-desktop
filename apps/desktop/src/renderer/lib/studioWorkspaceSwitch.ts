/**
 * Studio editors save what they hold before the app moves to another
 * workspace: Main saves only into the active workspace's library, so a
 * save sent after the move is refused and the edit would be lost.
 */
const savers = new Set<() => Promise<unknown>>();

/** Runs `save` before every workspace switch, until the answer is called. */
export const saveBeforeWorkspaceSwitch = (save: () => Promise<unknown>): (() => void) => {
  savers.add(save);
  return () => {
    savers.delete(save);
  };
};

/** Selects a workspace once every open Studio editor has saved, or failed to. */
export const selectWorkspaceAfterStudioSaves = async (accountId: string, workspaceId: string) => {
  await Promise.allSettled([...savers].map((save) => save()));
  return window.zeke.selectWorkspace(accountId, workspaceId);
};
