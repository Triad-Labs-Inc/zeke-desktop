import { PencilIcon } from "lucide-react";
import { type FormEvent, useRef, useState } from "react";
import type { AccountsController } from "../lib/useAccounts.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { Notice } from "./notice.tsx";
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
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";
import {
  CreateWorkspaceForm,
  createWorkspaceDescription,
  WorkspaceNameField,
} from "./workspace-form.tsx";

interface Controllers {
  accounts: AccountsController;
  workspaces: WorkspacesController;
}

/**
 * The Create a workspace dialog, opened from the rail's workspace menu or
 * its "+" menu (`open`). The menus offer it while any account has a
 * sign-in, even one the server is checking again; the form says when no
 * account can create a workspace yet. An open dialog stays open, with
 * what was typed, whatever the accounts do meanwhile. It has no trigger
 * of its own: closing gives the focus back to what had it before, the
 * menu's button.
 */
export function CreateWorkspaceDialog({
  accounts,
  workspaces,
  open,
  onOpenChange,
  onCreated,
}: Controllers & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated?: (() => void) | undefined;
}) {
  // A closed dialog's content is removed from the page at once (it has no
  // exit animation), so each opening starts with a fresh form. The form
  // ignores an answer that arrives after it was removed, so a Create from
  // an earlier opening neither closes nor blocks this one.
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Create a workspace</DialogTitle>
          <DialogDescription>{createWorkspaceDescription}</DialogDescription>
        </DialogHeader>
        <CreateWorkspaceForm
          accounts={accounts}
          workspaces={workspaces}
          onCreated={() => {
            onCreated?.();
            onOpenChange(false);
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

/**
 * The sidebar's Rename button and its dialog. The button shows only for the
 * owner of the selected workspace; the sidebar passes no `entry` otherwise.
 * The dialog renames the workspace it was opened for, and its description
 * names it, even if another one is selected while it is open, for example
 * after a failed Save reloads the list. An open dialog stays open, with its
 * problem, until the person closes it, even when the new selection is not
 * theirs to rename or no workspace is left. Closing it then puts focus on
 * `focusWhenGone`, since the Rename button is no longer there.
 *
 * Render it even when there is no `entry`, so React keeps its state and an
 * open dialog survives a change of selection.
 */
export function RenameWorkspaceButton({
  entry,
  workspaces,
  focusWhenGone,
}: {
  entry: AccountWorkspace | undefined;
  workspaces: WorkspacesController;
  focusWhenGone: () => HTMLElement | null;
}) {
  const [open, setOpen] = useState(false);
  // The workspace the dialog was opened for, with its name at that moment.
  const [target, setTarget] = useState<
    { accountId: string; workspaceId: string; workspaceName: string } | undefined
  >(undefined);
  const [name, setName] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [pending, setPending] = useState(false);
  // Counts the openings, so an answer to a Save from an earlier opening
  // neither closes nor blocks this one.
  const openings = useRef(0);

  if (!open && entry === undefined) {
    return null;
  }

  const changeOpen = (next: boolean) => {
    if (!next) {
      setOpen(false);
      return;
    }
    // The dialog opens only for a workspace on screen.
    if (entry === undefined) {
      return;
    }
    // Each opening is for the workspace on screen, starts from its current
    // name, and shows no old problem and no earlier Save.
    openings.current += 1;
    setTarget({
      accountId: entry.accountId,
      workspaceId: entry.workspace.id,
      workspaceName: entry.workspace.name,
    });
    setName(entry.workspace.name);
    setSubmitted(false);
    setPending(false);
    setOpen(true);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (target === undefined || name.trim() === "" || pending) {
      return;
    }
    const opening = openings.current;
    setSubmitted(true);
    setPending(true);
    const renamed = await workspaces.act(() =>
      window.zeke.renameWorkspace(target.accountId, target.workspaceId, name),
    );
    if (opening !== openings.current) {
      return;
    }
    setPending(false);
    if (renamed) {
      setOpen(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      {entry === undefined ? null : (
        <Tooltip>
          <TooltipTrigger
            render={
              <DialogTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-7 shrink-0"
                    aria-label="Rename workspace"
                  />
                }
              />
            }
          >
            <PencilIcon aria-hidden="true" />
          </TooltipTrigger>
          <TooltipContent side="bottom">Rename</TooltipContent>
        </Tooltip>
      )}

      <DialogContent
        className="sm:max-w-md"
        finalFocus={entry === undefined ? focusWhenGone : "trigger"}
      >
        <DialogHeader>
          <DialogTitle>Rename workspace</DialogTitle>
          <DialogDescription className="wrap-anywhere">
            Rename &ldquo;{target?.workspaceName}&rdquo;. Everyone in the workspace sees the new
            name.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-4">
          <WorkspaceNameField value={name} onChange={setName} />
          {submitted ? <Notice text={workspaces.notice} /> : null}
          <DialogFooter>
            <DialogClose render={<Button variant="outline" type="button" />}>Cancel</DialogClose>
            <Button type="submit" disabled={name.trim() === "" || pending}>
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
