import type { WorkspacesViewEncoded } from "@zeke/shared";
import { type MainProcessActions, useMainProcessActions } from "./useMainProcessView.ts";

export type WorkspacesController = MainProcessActions<WorkspacesViewEncoded>;

const getWorkspaces = () => window.zeke.getWorkspaces();
const onWorkspacesChanged = (listener: (view: WorkspacesViewEncoded) => void) =>
  window.zeke.onWorkspacesChanged(listener);

/** The workspaces from the main process (see `useMainProcessActions`). */
export function useWorkspaces(): WorkspacesController {
  return useMainProcessActions("workspaces", getWorkspaces, onWorkspacesChanged);
}
