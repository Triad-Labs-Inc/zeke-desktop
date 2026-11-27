import { useRef } from "react";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { findSelectedEntry } from "../lib/workspaces.ts";
import { RenameWorkspaceButton } from "./workspaces.tsx";

/**
 * The workspace's sidebar: the selected workspace's name, with Rename for
 * its owner. Channels come later, below it. `RenameWorkspaceButton` is
 * always rendered, even when it shows no button, so React keeps its state
 * and an open dialog stays open when the selection changes. Closing that
 * dialog after the button has gone puts focus on the sidebar itself.
 */
export function Sidebar({ workspaces }: { workspaces: WorkspacesController }) {
  const selected = findSelectedEntry(workspaces.view);
  const ownedSelection = selected?.workspace.role === "owner" ? selected : undefined;
  const sidebar = useRef<HTMLElement>(null);
  return (
    <aside
      ref={sidebar}
      aria-label="Workspace"
      tabIndex={-1}
      className="flex w-[264px] shrink-0 flex-col border-r border-sidebar-border bg-sidebar px-2 py-3.5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
    >
      <div className="flex items-center gap-1 px-2">
        {selected === undefined ? (
          <p className="min-w-0 flex-1 text-sidebar-foreground">No workspace yet</p>
        ) : (
          <h2
            title={selected.workspace.name}
            className="min-w-0 flex-1 truncate font-display text-base/5 font-bold text-sidebar-foreground"
          >
            {selected.workspace.name}
          </h2>
        )}
        <RenameWorkspaceButton
          entry={ownedSelection}
          workspaces={workspaces}
          focusWhenGone={() => sidebar.current}
        />
      </div>
    </aside>
  );
}
