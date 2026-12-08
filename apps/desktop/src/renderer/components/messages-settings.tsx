import {
  isRetentionChoice,
  type RetentionChoice,
  retentionChoices,
  retentionForever,
} from "@zeke/shared/messageRetention";
import { canChangeMessageRetention, canSeeStorage } from "@zeke/shared/workspacePermissions";
import { useId, useState } from "react";
import { isShorterRetention, retentionChoiceWords } from "../lib/messageRetention.ts";
import { isWorkspaceSectionListed } from "../lib/settingsSections.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { findSelectedEntry } from "../lib/workspaces.ts";
import { KeepMessagesDialog, type KeepMessagesRequest } from "./keep-messages-dialog.tsx";
import { Notice } from "./notice.tsx";
import { SettingsCard, SettingsGroup, SettingsRow } from "./settings-rows.tsx";
import { StorageSettings } from "./storage-settings.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.tsx";
import { Switch } from "./ui/switch.tsx";

/**
 * Settings' Messages section, for the selected workspace, in labelled
 * groups:
 *
 * - Links: "Show link previews", which its owners and admins turn on or
 *   off for everyone (`canChangeLinkPreviews`; the server decides). It
 *   moves only with the main process's answer, and waits, off, while the
 *   call is out.
 * - History: "Keep messages" (`HistorySettings`), with a note that a
 *   shorter time deletes for everyone.
 * - Files: how much of the workspace's file storage its files hold
 *   (`StorageSettings`, `canSeeStorage`).
 *
 * Each group's rows sit in a hairline card (`SettingsCard`).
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
        <SettingsCard className="gap-0 divide-y py-0">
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
        </SettingsCard>
      </SettingsGroup>
      {canChangeMessageRetention(selected.workspace.role) ? (
        <HistorySettings
          key={`history:${accountId}:${workspaceId}`}
          accountId={accountId}
          workspaceId={workspaceId}
          workspaceName={selected.workspace.name}
          keep={selected.workspace.messageRetention ?? retentionForever}
        />
      ) : null}
      {canSeeStorage(selected.workspace.role) ? (
        <StorageSettings
          key={`storage:${accountId}:${workspaceId}`}
          accountId={accountId}
          workspaceId={workspaceId}
        />
      ) : null}
      <Notice text={workspaces.notice} />
    </div>
  );
}

/**
 * The History group's "Keep messages": how long the workspace keeps its
 * messages, Forever by default (owners and admins:
 * `canChangeMessageRetention`; the server decides). A shorter choice asks
 * first (`KeepMessagesDialog`); a longer one, or Forever, saves at once.
 * The select shows the saved choice: it moves only with the workspaces'
 * view the main process sends after the server's answer, and a failure
 * shows in the section's notice, which that view carries.
 */
function HistorySettings({
  accountId,
  workspaceId,
  workspaceName,
  keep,
}: {
  accountId: string;
  workspaceId: string;
  workspaceName: string;
  keep: RetentionChoice;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const [pending, setPending] = useState(false);
  const [asking, setAsking] = useState<KeepMessagesRequest | null>(null);
  const save = (choice: RetentionChoice) =>
    window.zeke.setWorkspaceMessageRetention(accountId, workspaceId, choice);
  const choose = (value: string | null, details: { cancel: () => void }) => {
    // The select moves only with the view after the server's answer, never
    // with the press: a shorter choice asks first, and a save can fail.
    details.cancel();
    if (!isRetentionChoice(value) || value === keep) {
      return;
    }
    if (isShorterRetention(keep, value)) {
      setAsking({
        accountId,
        workspaceId,
        channelId: null,
        place: { workspaceName, channelName: null },
        keep: value,
        note: "Channels with their own setting keep it. Slack keeps its own copies of linked channels.",
        save: () => save(value),
      });
      return;
    }
    setPending(true);
    void save(value)
      .catch(() => undefined)
      .finally(() => setPending(false));
  };
  return (
    <SettingsGroup label="History">
      <SettingsCard className="gap-0 pt-0">
        <SettingsRow
          titleId={titleId}
          descriptionId={descriptionId}
          title="Keep messages"
          description="Older messages and their files are deleted for everyone, in channels, direct messages and notes. A channel can choose its own. Slack keeps its copies."
        >
          <Select value={keep} onValueChange={choose} disabled={pending}>
            <SelectTrigger
              size="sm"
              aria-labelledby={titleId}
              aria-describedby={descriptionId}
              className="min-w-[120px]"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {retentionChoices.map((choice) => (
                <SelectItem key={choice} value={choice}>
                  {retentionChoiceWords(choice)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingsRow>
        <p
          data-on-tint=""
          className="rounded-md border bg-thread-tint px-3 py-2.5 text-[13px]/[18px] text-foreground"
        >
          A shorter time permanently deletes older messages and their files for everyone. Zeke asks
          before saving it.
        </p>
      </SettingsCard>
      <KeepMessagesDialog request={asking} onClose={() => setAsking(null)} />
    </SettingsGroup>
  );
}
