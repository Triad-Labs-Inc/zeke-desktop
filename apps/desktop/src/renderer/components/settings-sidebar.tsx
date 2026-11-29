import { ChevronLeftIcon } from "lucide-react";
import type { KeyboardEvent } from "react";
import {
  type SettingsSection,
  settingsSectionIds,
  settingsSectionOf,
} from "../lib/settingsSections.ts";
import { updateBadgeOf } from "../lib/updates.ts";
import type { SettingsController } from "../lib/useSettings.ts";
import type { UpdatesController } from "../lib/useUpdates.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { findSelectedEntry } from "../lib/workspaces.ts";
import { pageButtonClass, sidebarBodyClass } from "./sidebar.tsx";
import { UpdateDot } from "./update-dot.tsx";

/**
 * The sidebar column while Settings is open, in place of the workspace's:
 * Back (to the workspace on screen), the "Settings" heading, and the list
 * of sections, which look like the sidebar's pages. Updates carries the
 * clay dot while an update is ready or available. Tab reaches each row;
 * the arrow keys, Home and End move between them. It fills the sidebar
 * column, which keeps the workspace's sidebar mounted, hidden, beside it.
 */
export function SettingsSidebar({
  section,
  settings,
  workspaces,
  updates,
}: {
  /** The section on screen. */
  section: SettingsSection;
  settings: SettingsController;
  workspaces: WorkspacesController;
  updates: UpdatesController;
}) {
  const selected = findSelectedEntry(workspaces.view);
  const updateBadge = updateBadgeOf(updates.view);
  return (
    <aside aria-label="Settings" className={sidebarBodyClass}>
      <div className="flex flex-col gap-3">
        <button
          type="button"
          onClick={settings.close}
          className="flex h-6 max-w-full items-center gap-1 self-start rounded-sm px-2 text-[13px]/4 text-muted-foreground hover:text-sidebar-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        >
          <ChevronLeftIcon aria-hidden="true" className="size-4 shrink-0" />
          <span className="truncate">
            {selected === undefined ? "Back" : `Back to ${selected.workspace.name}`}
          </span>
        </button>
        <h2 className="px-2 font-display text-[15px]/5 font-bold text-sidebar-foreground">
          Settings
        </h2>
      </div>
      <nav aria-label="Settings sections" className="flex min-h-0 flex-col overflow-y-auto">
        <ul className="flex flex-col gap-0.5" onKeyDown={moveBetweenRows}>
          {settingsSectionIds.map((id) => {
            const { label, icon: Icon } = settingsSectionOf(id);
            const badge = id === "updates" ? updateBadge : null;
            return (
              <li key={id}>
                <button
                  type="button"
                  aria-current={section === id ? "page" : undefined}
                  onClick={() => settings.open(id)}
                  className={pageButtonClass}
                >
                  <Icon aria-hidden="true" />
                  {label}
                  {badge === null ? null : (
                    <>
                      <span className="sr-only">, {badge}</span>
                      <UpdateDot className="ml-auto" />
                    </>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      </nav>
    </aside>
  );
}

/** The row `key` moves the focus to, from row `current` of `count`; `undefined` for any other key. */
function rowAfterKey(key: string, current: number, count: number): number | undefined {
  switch (key) {
    case "ArrowDown":
      return Math.min(current + 1, count - 1);
    case "ArrowUp":
      return Math.max(current - 1, 0);
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return undefined;
  }
}

/** ArrowUp and ArrowDown move the focus to the row above or below; Home and End to the ends. */
function moveBetweenRows(event: KeyboardEvent<HTMLUListElement>) {
  const rows = [...event.currentTarget.querySelectorAll("button")];
  const current = rows.findIndex((row) => row === document.activeElement);
  const next = current === -1 ? undefined : rowAfterKey(event.key, current, rows.length);
  if (next === undefined) {
    return;
  }
  event.preventDefault();
  rows[next]?.focus();
}
