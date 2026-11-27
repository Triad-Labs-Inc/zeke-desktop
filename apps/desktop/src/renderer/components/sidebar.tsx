import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { findSelectedEntry } from "../lib/workspaces.ts";
import { RenameWorkspaceButton } from "./workspaces.tsx";

/**
 * The workspace's sidebar: the selected workspace's name, with Rename for
 * its owner. Channels come later, below it. The Rename button keeps its
 * place whatever is selected, so its open dialog stays open when the
 * selection changes.
 */
export function Sidebar({ workspaces }: { workspaces: WorkspacesController }) {
  const selected = findSelectedEntry(workspaces.view);
  const ownedSelection = selected?.workspace.role === "owner" ? selected : undefined;
  return (
    <aside
      aria-label="Workspace"
      className="flex w-[264px] shrink-0 flex-col border-r border-sidebar-border bg-sidebar px-2 py-3.5"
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
        <RenameWorkspaceButton entry={ownedSelection} workspaces={workspaces} />
      </div>
    </aside>
  );
}
