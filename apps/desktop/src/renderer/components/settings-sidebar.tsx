import { ChevronLeftIcon } from "lucide-react";
import { type KeyboardEvent, type RefObject, useId } from "react";
import {
  isWorkspaceSectionListed,
  type SettingsSection,
  settingsSectionIds,
  settingsSectionOf,
} from "../lib/settingsSections.ts";
import { updateBadgeOf } from "../lib/updates.ts";
import type { AccountsController } from "../lib/useAccounts.ts";
import type { SettingsController } from "../lib/useSettings.ts";
import type { UpdatesController } from "../lib/useUpdates.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { findSelectedEntry } from "../lib/workspaces.ts";
import { cn } from "../lib/utils.ts";
import { SettingsWorkspaceSwitcher } from "./settings-workspace-switcher.tsx";
import { pageButtonClass, sectionHeadingClass, sidebarBodyClass } from "./sidebar.tsx";
import { UpdateDot } from "./update-dot.tsx";

/**
 * The sidebar column while Settings is open, in place of the workspace's:
 * Back (to the workspace on screen), the "Settings" heading, and the list
 * of sections, which look like the sidebar's pages, in two groups: "App"
 * (General, Appearance, Notifications, Accounts, Connected agents, Updates), then, only while a
 * workspace is selected, "Workspace settings": that workspace in a card
 * that switches to another (`SettingsWorkspaceSwitcher`), and its sections
 * its role lists (`workspacePermissions.ts`). Updates carries the ink dot
 * while an update is ready or available. Tab reaches each row; the arrow
 * keys, Home and End move between the section rows, across both groups.
 * It fills the sidebar column, which keeps the workspace's sidebar
 * mounted, hidden, beside it.
 */
export function SettingsSidebar({
  ref,
  section,
  settings,
  accounts,
  workspaces,
  updates,
  hasConnectedAgents,
}: {
  ref: RefObject<HTMLElement | null>;
  /** The section on screen. */
  section: SettingsSection;
  settings: SettingsController;
  /** For the workspace card's pictures and each account's sign-in. */
  accounts: AccountsController;
  workspaces: WorkspacesController;
  updates: UpdatesController;
  /** Whether the server has connected agents: without them their row is not listed. */
  hasConnectedAgents: boolean;
}) {
  const selected = findSelectedEntry(workspaces.view);
  const updateBadge = updateBadgeOf(updates.view);
  const appGroupId = useId();
  const workspaceGroupId = useId();
  return (
    <aside ref={ref} tabIndex={-1} aria-label="Settings" className={sidebarBodyClass}>
      <div className="flex flex-col gap-2">
        <button
          type="button"
          onClick={settings.close}
          className="flex h-6 max-w-full items-center gap-1 self-start rounded-sm px-2 text-detail text-muted-foreground hover:text-sidebar-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        >
          <ChevronLeftIcon aria-hidden="true" className="size-4 shrink-0" />
          <span className="truncate">
            {selected === undefined ? "Back" : `Back to ${selected.workspace.name}`}
          </span>
        </button>
        <h2 className="px-2 text-heading font-semibold text-sidebar-foreground">Settings</h2>
      </div>
      <nav
        aria-label="Settings sections"
        className="flex min-h-0 flex-col overflow-y-auto [scrollbar-gutter:stable]"
        onKeyDown={moveBetweenRows}
      >
        <h3 id={appGroupId} className={cn(sectionHeadingClass, "px-2 pb-1.5")}>
          App
        </h3>
        <ul aria-labelledby={appGroupId} className="flex flex-col gap-0.5">
          {settingsSectionIds
            .filter(
              (id) =>
                settingsSectionOf(id).group === undefined &&
                (id !== "connected-agents" || hasConnectedAgents),
            )
            .map((id) => (
              <SectionRow
                key={id}
                id={id}
                current={section === id}
                badge={id === "updates" ? updateBadge : null}
                settings={settings}
              />
            ))}
        </ul>
        {selected === undefined ? null : (
          <>
            <div aria-hidden="true" className="mx-2 my-3.5 h-px shrink-0 bg-sidebar-border" />
            <h3 id={workspaceGroupId} className={cn(sectionHeadingClass, "px-2 pb-1.5")}>
              Workspace settings
            </h3>
            <SettingsWorkspaceSwitcher
              accounts={accounts}
              workspaces={workspaces}
              settings={settings}
            />
            <ul aria-labelledby={workspaceGroupId} className="mt-1.5 flex flex-col gap-0.5">
              {settingsSectionIds
                .filter(
                  (id) =>
                    settingsSectionOf(id).group === "workspace" &&
                    isWorkspaceSectionListed(id, selected.workspace.role),
                )
                .map((id) => (
                  <SectionRow
                    key={id}
                    id={id}
                    current={section === id}
                    badge={null}
                    settings={settings}
                  />
                ))}
            </ul>
          </>
        )}
      </nav>
    </aside>
  );
}

/** One section's row: its icon and label, with the ink dot's words when `badge` says so. */
function SectionRow({
  id,
  current,
  badge,
  settings,
}: {
  id: SettingsSection;
  current: boolean;
  badge: string | null;
  settings: SettingsController;
}) {
  const { label, icon: Icon } = settingsSectionOf(id);
  return (
    <li>
      <button
        type="button"
        aria-current={current ? "page" : undefined}
        data-section-row=""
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

/**
 * ArrowUp and ArrowDown move the focus to the section row above or below;
 * Home and End to the ends. The workspace card between the groups is
 * reached with Tab, not these keys.
 */
function moveBetweenRows(event: KeyboardEvent<HTMLElement>) {
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-section-row]")];
  const current = rows.findIndex((row) => row === document.activeElement);
  const next = current === -1 ? undefined : rowAfterKey(event.key, current, rows.length);
  if (next === undefined) {
    return;
  }
  event.preventDefault();
  rows[next]?.focus();
}
