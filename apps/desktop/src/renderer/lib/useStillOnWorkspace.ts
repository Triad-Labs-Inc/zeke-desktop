import { useCallback, useEffect, useRef } from "react";

/**
 * For an action that awaits the main process: `snapshot()` notes the
 * workspace on screen now and answers whether it still is, so what the
 * action does after its answer (open the Spaces overview, read the docs
 * again) never lands in a workspace the person switched to meanwhile.
 */
export function useStillOnWorkspace(
  workspace: { readonly accountId: string; readonly workspaceId: string } | undefined,
) {
  const key = workspace === undefined ? null : `${workspace.accountId} ${workspace.workspaceId}`;
  const latest = useRef(key);
  useEffect(() => {
    latest.current = key;
  }, [key]);
  return useCallback(() => {
    const at = latest.current;
    return () => at !== null && latest.current === at;
  }, []);
}
