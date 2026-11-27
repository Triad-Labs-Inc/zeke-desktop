import type { WorkspacesViewEncoded } from "@zeke/shared";
import { useCallback } from "react";
import { useMainProcessView } from "./useMainProcessView.ts";

export interface WorkspacesController {
  /** The main process's latest view; `undefined` until it first answers. */
  readonly view: WorkspacesViewEncoded | undefined;
  /** A problem reaching the main process, or the view's own notice. */
  readonly notice: string | null;
  /**
   * Runs one `window.zeke` workspace call and shows the view it answers
   * with. Resolves to `true` when the call finished without a problem, so
   * a dialog knows it can close. Returns the promise, so a Button stays
   * pending until it settles.
   */
  readonly act: (call: () => Promise<WorkspacesViewEncoded>) => Promise<boolean>;
}

const getWorkspaces = () => window.zeke.getWorkspaces();
const onWorkspacesChanged = (listener: (view: WorkspacesViewEncoded) => void) =>
  window.zeke.onWorkspacesChanged(listener);

/** The workspaces from the main process (see `useMainProcessView`). */
export function useWorkspaces(): WorkspacesController {
  const { view, notice, act } = useMainProcessView(
    "workspaces",
    getWorkspaces,
    onWorkspacesChanged,
  );
  const actOnWorkspaces = useCallback(
    async (call: () => Promise<WorkspacesViewEncoded>) => {
      const next = await act(call);
      return next !== undefined && next.notice === null;
    },
    [act],
  );
  return { view, notice, act: actOnWorkspaces };
}
