import type { WorkspacesViewEncoded } from "@zeke/shared";
import { workspaceNameMaxLength } from "@zeke/shared/workspaceNames";
import {
  canChangeWorkspaceIcon,
  canManageConnectedAgents,
  canRenameWorkspace,
} from "@zeke/shared/workspacePermissions";
import { type ChangeEvent, type FormEvent, lazy, Suspense, useId, useRef, useState } from "react";
import { isWorkspaceSectionListed } from "../lib/settingsSections.ts";
import {
  afterStudioSaves,
  clearPendingDocSavesForWorkspace,
} from "../lib/studioWorkspaceSwitch.ts";
import type { AccountsController } from "../lib/useAccounts.ts";
import type { SettingsController } from "../lib/useSettings.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { type AccountWorkspace, entryKey, findSelectedEntry } from "../lib/workspaces.ts";
import { useMounted } from "../lib/useMounted.ts";
import { Notice } from "./notice.tsx";
import { SettingsCard, SettingsGroup, SettingsRow } from "./settings-rows.tsx";
import { Button } from "./ui/button.tsx";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "./ui/dialog.tsx";
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";
import { WorkspaceAvatar, workspaceIconSrc } from "./workspace-avatar.tsx";

const WorkspaceConnectedAgents = lazy(
  () => import("./connected-agents/workspace-connected-agents.tsx"),
);

interface DeleteTarget {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly workspaceName: string;
}

/**
 * Settings' Workspace section, for the selected workspace: its name
 * (`canRenameWorkspace`: inline edit for owners, read-only for admins) and
 * picture (`canChangeWorkspaceIcon`) in one hairline card, the switch for
 * connected agents while the server has them, and Danger zone
 * with permanent workspace deletion for owners and admins
 * (`canDeleteWorkspace`; the server decides). Deleting requires typing the
 * exact workspace name to confirm.
 */
export function WorkspaceSettings({
  accounts,
  workspaces,
  settings,
  connectedAgentsOn,
  onConnectedAgentsOff,
  focusWhenGone,
}: {
  accounts: AccountsController;
  workspaces: WorkspacesController;
  settings: SettingsController;
  /** Whether the server has connected agents. */
  connectedAgentsOn: boolean;
  /** The server turned out not to have them any more. */
  onConnectedAgentsOff: () => unknown;
  /** Where focus returns if the trigger disappears (e.g. demotion) while the dialog is open. */
  focusWhenGone: () => HTMLElement | null;
}) {
  const descriptionId = useId();
  const inputId = useId();
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<DeleteTarget | undefined>(undefined);
  const [confirmation, setConfirmation] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [pending, setPending] = useState(false);
  // Tracks openings and mount state so a late response never updates an
  // unmounted tree or closes/unblocks a newer opening.
  const openings = useRef(0);
  const mounted = useMounted();

  const selected = findSelectedEntry(workspaces.view);
  const canDeleteSelected =
    selected !== undefined && isWorkspaceSectionListed("workspace", selected.workspace.role);

  if (!open && selected === undefined) {
    return null;
  }
  if (!open && !canDeleteSelected) {
    return (
      <p className="text-muted-foreground">Only owners and admins can manage this workspace.</p>
    );
  }

  const changeOpen = (next: boolean) => {
    if (!next) {
      if (pending) {
        return;
      }
      setOpen(false);
      return;
    }
    if (selected === undefined) {
      return;
    }
    openings.current += 1;
    setTarget({
      accountId: selected.accountId,
      workspaceId: selected.workspace.id,
      workspaceName: selected.workspace.name,
    });
    setConfirmation("");
    setSubmitted(false);
    setPending(false);
    setOpen(true);
  };

  const canConfirm = target !== undefined && confirmation === target.workspaceName && !pending;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canConfirm || target === undefined) {
      return;
    }
    const opening = openings.current;
    setSubmitted(true);
    setPending(true);
    const deleted = await workspaces.act(() =>
      afterStudioSaves(async () => {
        const view = await window.zeke.deleteWorkspace(target.accountId, target.workspaceId);
        if (view.notice === null) {
          clearPendingDocSavesForWorkspace(target.accountId, target.workspaceId);
        }
        return view;
      }),
    );
    if (!mounted.current || opening !== openings.current) {
      return;
    }
    setPending(false);
    if (deleted) {
      setOpen(false);
      settings.close();
    }
  };

  return (
    <div className="flex flex-col gap-8">
      {selected === undefined ? null : (
        <WorkspaceIdentityGroup
          key={entryKey(selected)}
          entry={selected}
          accounts={accounts}
          workspaces={workspaces}
        />
      )}
      {selected !== undefined &&
      connectedAgentsOn &&
      canManageConnectedAgents(selected.workspace.role) ? (
        <Suspense fallback={<div className="h-[126px]" />}>
          <WorkspaceConnectedAgents
            key={entryKey(selected)}
            accountId={selected.accountId}
            workspaceId={selected.workspace.id}
            workspaceName={selected.workspace.name}
            onOff={onConnectedAgentsOff}
          />
        </Suspense>
      ) : null}
      <SettingsGroup label="Danger zone">
        <SettingsCard className="gap-0 border-destructive/25 py-0">
          <SettingsRow
            descriptionId={descriptionId}
            title="Delete workspace"
            description="Permanently delete this workspace, including all channels, messages, files, custom emoji, and invite links. Connected Slack workspaces are disconnected, without deleting anything in Slack."
          >
            <Dialog open={open} onOpenChange={changeOpen}>
              {canDeleteSelected ? (
                <DialogTrigger
                  render={
                    <Button type="button" variant="destructive" aria-describedby={descriptionId} />
                  }
                >
                  Delete workspace…
                </DialogTrigger>
              ) : null}
              <DialogContent
                className="sm:max-w-md"
                showCloseButton={!pending}
                finalFocus={canDeleteSelected ? "trigger" : focusWhenGone}
              >
                <DialogHeader>
                  <DialogTitle className="wrap-anywhere">
                    Delete {target?.workspaceName ?? "workspace"}?
                  </DialogTitle>
                  <DialogDescription>
                    This permanently deletes all channels, messages, files, custom emoji, and invite
                    links for everyone in this workspace. Any connected Slack workspace will be
                    disconnected, without deleting channels or messages in Slack. This cannot be
                    undone.
                  </DialogDescription>
                </DialogHeader>
                <form className="flex flex-col gap-4" onSubmit={(event) => void submit(event)}>
                  <div className="flex flex-col gap-2">
                    <Label htmlFor={inputId} className="block wrap-anywhere">
                      Type{" "}
                      <span className="font-semibold text-foreground">
                        {target?.workspaceName ?? ""}
                      </span>{" "}
                      to confirm
                    </Label>
                    <Input
                      id={inputId}
                      value={confirmation}
                      onValueChange={setConfirmation}
                      placeholder={target?.workspaceName ?? ""}
                      autoFocus
                      autoComplete="off"
                      spellCheck={false}
                      disabled={pending}
                    />
                  </div>
                  {submitted ? <Notice text={workspaces.notice} /> : null}
                  <DialogFooter>
                    <DialogClose
                      render={<Button type="button" variant="outline" disabled={pending} />}
                    >
                      Cancel
                    </DialogClose>
                    <Button type="submit" variant="destructive" disabled={!canConfirm}>
                      {pending ? "Deleting…" : "Delete workspace"}
                    </Button>
                  </DialogFooter>
                </form>
              </DialogContent>
            </Dialog>
          </SettingsRow>
        </SettingsCard>
      </SettingsGroup>
      {!open ? <Notice text={workspaces.notice} /> : null}
    </div>
  );
}

/**
 * The Workspace section's hairline card: workspace name (inline rename for
 * owners, read-only for non-owner admins) and workspace picture under one
 * hairline divider. Keyed by `(accountId, workspaceId)` so switching
 * workspaces resets local form state cleanly.
 */
function WorkspaceIdentityGroup({
  entry,
  accounts,
  workspaces,
}: {
  entry: AccountWorkspace;
  accounts: AccountsController;
  workspaces: WorkspacesController;
}) {
  const nameTitleId = useId();
  const nameDescriptionId = useId();
  const pictureDescriptionId = useId();
  const chooser = useRef<HTMLInputElement>(null);
  const { accountId, workspace } = entry;
  const canRename = canRenameWorkspace(workspace.role);
  const [name, setName] = useState(workspace.name);
  const [syncedName, setSyncedName] = useState(workspace.name);
  const [pendingCount, setPendingCount] = useState(0);
  const [iconPending, setIconPending] = useState(false);
  const mounted = useMounted();
  const namePending = pendingCount > 0;

  // Sync external name changes (e.g. another device) when idle and unedited.
  if (!namePending && workspace.name !== syncedName) {
    if (name === syncedName) {
      setName(workspace.name);
    }
    setSyncedName(workspace.name);
  }

  const trimmed = name.trim();
  const canSaveName = canRename && !namePending && trimmed !== "" && trimmed !== workspace.name;

  const submitName = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSaveName) {
      return;
    }
    setPendingCount((count) => count + 1);
    const saved = await workspaces.act(() =>
      window.zeke.renameWorkspace(accountId, workspace.id, trimmed),
    );
    if (!mounted.current) {
      return;
    }
    setPendingCount((count) => Math.max(0, count - 1));
    if (saved) {
      setName((current) => (current.trim() === trimmed ? trimmed : current));
      setSyncedName(trimmed);
    }
  };

  const hasPicture = workspace.iconVersion !== undefined;
  const src = workspaceIconSrc(accounts.view, accountId, workspace);

  const changeIcon = async (call: () => Promise<WorkspacesViewEncoded>) => {
    setIconPending(true);
    await workspaces.act(call);
    if (mounted.current) {
      setIconPending(false);
    }
  };

  return (
    <SettingsGroup label="Workspace">
      <SettingsCard className="gap-0 divide-y py-0">
        <SettingsRow
          {...(canRename ? { titleId: nameTitleId, descriptionId: nameDescriptionId } : {})}
          title="Workspace name"
          description={
            canRename
              ? "Everyone in this workspace sees this name."
              : "Only the workspace owner can rename it."
          }
        >
          {canRename ? (
            <form onSubmit={(event) => void submitName(event)} className="flex items-center gap-2">
              <Input
                value={name}
                onValueChange={setName}
                aria-labelledby={nameTitleId}
                aria-describedby={nameDescriptionId}
                maxLength={workspaceNameMaxLength}
                autoComplete="off"
                className="w-56"
              />
              <Button type="submit" disabled={!canSaveName}>
                Save
              </Button>
            </form>
          ) : (
            <p
              title={workspace.name}
              className="max-w-56 truncate text-sm font-medium text-foreground"
            >
              {workspace.name}
            </p>
          )}
        </SettingsRow>
        {canChangeWorkspaceIcon(workspace.role) ? (
          <SettingsRow
            descriptionId={pictureDescriptionId}
            title="Workspace picture"
            description="Shown to everyone in the sidebar. PNG, JPEG or WebP, up to 5 MB."
          >
            <WorkspaceAvatar name={workspace.name} src={src} className="size-10 text-lg" />
            <Button
              type="button"
              variant="outline"
              aria-describedby={pictureDescriptionId}
              disabled={iconPending}
              onClick={() => chooser.current?.click()}
            >
              {hasPicture ? "Change…" : "Upload picture…"}
            </Button>
            {hasPicture ? (
              <Button
                type="button"
                variant="ghost"
                disabled={iconPending}
                onClick={() =>
                  void changeIcon(() => window.zeke.removeWorkspaceIcon(accountId, workspace.id))
                }
              >
                Remove
              </Button>
            ) : null}
            <input
              ref={chooser}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              className="hidden"
              aria-label="Workspace picture"
              onChange={(event: ChangeEvent<HTMLInputElement>) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file !== undefined) {
                  void changeIcon(() =>
                    window.zeke.setWorkspaceIcon(accountId, workspace.id, file),
                  );
                }
              }}
            />
          </SettingsRow>
        ) : null}
      </SettingsCard>
    </SettingsGroup>
  );
}
