import { canSeeStorage } from "@zeke/shared/workspacePermissions";
import { useId, useState } from "react";
import { isWorkspaceSectionListed } from "../lib/settingsSections.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { findSelectedEntry } from "../lib/workspaces.ts";
import { Notice } from "./notice.tsx";
import { SettingsGroup, SettingsRow } from "./settings-rows.tsx";
import { StorageSettings } from "./storage-settings.tsx";
import { Switch } from "./ui/switch.tsx";

/**
 * Settings' Messages section, for the selected workspace, in labelled
 * groups (a later group, such as History, goes between Links and Files):
 *
 * - Links: "Show link previews", which its owners and admins turn on or
 *   off for everyone (`canChangeLinkPreviews`; the server decides). It
 *   moves only with the main process's answer, and waits, off, while the
 *   call is out.
 * - Files: how much of the workspace's file storage its files hold
 *   (`StorageSettings`, `canSeeStorage`).
 *
 * Someone who may not change them (a role changed while the section is
 * open) is told so, with no switch.
 */
export function MessagesSettings({ workspaces }: { workspaces: WorkspacesController }) {
  const titleId = useId();
  const descriptionId = useId();
  const [pending, setPending] = useState(false);
  const selected = findSelectedEntry(workspaces.view);
  if (selected === undefined) {
    return null;
  }
  if (!isWorkspaceSectionListed("messages", selected.workspace.role)) {
    return (
      <p className="text-muted-foreground">Only owners and admins can change these settings.</p>
    );
  }
  const { accountId } = selected;
  const workspaceId = selected.workspace.id;
  const setOn = (on: boolean) => {
    setPending(true);
    void workspaces
      .act(() => window.zeke.setWorkspaceLinkPreviews(accountId, workspaceId, on))
      .finally(() => setPending(false));
  };
  return (
    <div className="flex flex-col gap-8">
      <SettingsGroup label="Links">
        <SettingsRow
          titleId={titleId}
          descriptionId={descriptionId}
          title="Show link previews"
          description="Cards under messages show the page a link points to. Off: Zeke fetches nothing for this workspace and cards already shown go away; links stay links."
        >
          <Switch
            aria-labelledby={titleId}
            aria-describedby={descriptionId}
            checked={selected.workspace.linkPreviews !== false}
            disabled={pending}
            onCheckedChange={setOn}
          />
        </SettingsRow>
      </SettingsGroup>
      {canSeeStorage(selected.workspace.role) ? (
        <StorageSettings
          key={`${accountId}:${workspaceId}`}
          accountId={accountId}
          workspaceId={workspaceId}
        />
      ) : null}
      <Notice text={workspaces.notice} />
    </div>
  );
}
