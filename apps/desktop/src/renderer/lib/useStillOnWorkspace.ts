import { useCallback, useEffect, useRef } from "react";

/**
 * For an action that awaits the main process: `snapshot()` notes the
 * workspace on screen now and answers whether it still is, so what the
 * action does after its answer (close its dialog, open the Spaces
 * overview, read the docs again) never lands in a workspace the person
 * switched to meanwhile. Once the component unmounts it answers `false`:
 * its ref stops following the workspace then, and whatever replaced the
 * component (another Space's dialog) is not the action's to change.
 */
export function useStillOnWorkspace(
  workspace: { readonly accountId: string; readonly workspaceId: string } | undefined,
) {
  const key = workspace === undefined ? null : `${workspace.accountId} ${workspace.workspaceId}`;
  const latest = useRef(key);
  const mounted = useRef(false);
  useEffect(() => {
    latest.current = key;
  }, [key]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return useCallback(() => {
    const at = latest.current;
    return () => mounted.current && at !== null && latest.current === at;
  }, []);
}
