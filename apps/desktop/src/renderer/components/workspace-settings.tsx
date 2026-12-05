import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { isWorkspaceSectionListed } from "../lib/settingsSections.ts";
import type { SettingsController } from "../lib/useSettings.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { findSelectedEntry } from "../lib/workspaces.ts";
import { Notice } from "./notice.tsx";
import { SettingsGroup, SettingsRow } from "./settings-rows.tsx";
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

interface DeleteTarget {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly workspaceName: string;
}

/**
 * Settings' Workspace section, for the selected workspace: Danger zone with
 * permanent workspace deletion for owners and admins (`canDeleteWorkspace`;
 * the server decides). Requires typing the exact workspace name to confirm.
 */
export function WorkspaceSettings({
  workspaces,
  settings,
  focusWhenGone,
}: {
  workspaces: WorkspacesController;
  settings: SettingsController;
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
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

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
      window.zeke.deleteWorkspace(target.accountId, target.workspaceId),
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
      <SettingsGroup label="Danger zone">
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
      </SettingsGroup>
      {!open ? <Notice text={workspaces.notice} /> : null}
    </div>
  );
}
