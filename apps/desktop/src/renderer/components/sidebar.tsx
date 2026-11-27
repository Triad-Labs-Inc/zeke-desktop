import { UsersRoundIcon } from "lucide-react";
import { useRef } from "react";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { cn } from "../lib/utils.ts";
import { findSelectedEntry } from "../lib/workspaces.ts";
import { RenameWorkspaceButton } from "./workspaces.tsx";

/**
 * The workspace's sidebar: the selected workspace's name, with Rename for
 * its owner, and its pages: Members for now, channels later. When Rename's
 * dialog closes after its button has gone, the sidebar itself takes focus;
 * see `RenameWorkspaceButton` for the rest.
 */
export function Sidebar({
  workspaces,
  pages,
}: {
  workspaces: WorkspacesController;
  pages: WorkspacePageController;
}) {
  const selected = findSelectedEntry(workspaces.view);
  const ownedSelection = selected?.workspace.role === "owner" ? selected : undefined;
  const sidebar = useRef<HTMLElement>(null);
  return (
    <aside
      ref={sidebar}
      aria-label="Workspace"
      tabIndex={-1}
      className="flex w-[264px] shrink-0 flex-col gap-4 border-r border-sidebar-border bg-sidebar px-2 py-3.5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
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
      {selected === undefined ? null : (
        <nav aria-label="Workspace pages">
          <ul className="flex flex-col gap-0.5">
            <li>
              <button
                type="button"
                aria-current={pages.page === "members" ? "page" : undefined}
                onClick={() => pages.show("members")}
                className={cn(
                  "flex h-8 w-full items-center gap-2 rounded-sm px-2 text-left text-sidebar-foreground hover:bg-sidebar-accent",
                  "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                  "aria-[current=page]:bg-sidebar-accent aria-[current=page]:font-medium",
                  "[&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground",
                )}
              >
                <UsersRoundIcon aria-hidden="true" />
                Members
              </button>
            </li>
          </ul>
        </nav>
      )}
    </aside>
  );
}
