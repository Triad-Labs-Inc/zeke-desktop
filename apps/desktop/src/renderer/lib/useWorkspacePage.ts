import { useCallback, useState } from "react";
import type { AccountWorkspace } from "./workspaces.ts";

/**
 * Which page of the selected workspace the main area shows: its home page
 * (where channels will appear) or its members. Channels will add their own
 * pages here.
 */
export type WorkspacePage = "home" | "members";

export interface WorkspacePageController {
  readonly page: WorkspacePage;
  readonly show: (page: WorkspacePage) => void;
}

const keyOf = (entry: AccountWorkspace | undefined) =>
  entry === undefined ? null : `${entry.accountId}/${entry.workspace.id}`;

/**
 * Window state for the page shown. It remembers the page together with the
 * workspace it was chosen for, so any change of selection (a click in the
 * rail, leaving, being removed, joining) shows the new workspace's home
 * page without anyone resetting it.
 */
export function useWorkspacePage(selected: AccountWorkspace | undefined): WorkspacePageController {
  const [chosen, setChosen] = useState<{ key: string; page: WorkspacePage } | null>(null);
  const selectedKey = keyOf(selected);
  const page = chosen !== null && chosen.key === selectedKey ? chosen.page : "home";
  const show = useCallback(
    (next: WorkspacePage) =>
      setChosen(selectedKey === null ? null : { key: selectedKey, page: next }),
    [selectedKey],
  );
  return { page, show };
}
