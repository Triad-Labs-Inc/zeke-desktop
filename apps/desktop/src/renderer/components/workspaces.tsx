import { PencilIcon, PlusIcon } from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import type { AccountsController } from "../lib/useAccounts.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { cn } from "../lib/utils.ts";
import {
  type AccountWorkspace,
  allWorkspaces,
  initialOf,
  selectedWorkspace,
  signedInAccounts,
} from "../lib/workspaces.ts";
import { workspaceNameMaxLength } from "@zeke/shared/workspaceNames";
import { Notice } from "./sign-in.tsx";
import { CreateWorkspaceForm } from "./workspace-form.tsx";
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
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

interface Controllers {
  accounts: AccountsController;
  workspaces: WorkspacesController;
}

/**
 * The rail's workspaces: every signed-in account's together, one square
 * each with the name's first letter. Clicking one shows it. The list
 * scrolls inside the rail when it is long.
 */
export function WorkspaceRailList({ accounts, workspaces }: Controllers) {
  const entries = allWorkspaces(workspaces.view);
  const selected = selectedWorkspace(workspaces.view);
  // With several accounts, the tooltip also says which account a workspace is reached through.
  const showEmail = signedInAccounts(accounts.view).length > 1;
  if (entries.length === 0) {
    return null;
  }
  return (
    <nav aria-label="Workspaces" className="min-h-0 shrink overflow-y-auto">
      <ul className="flex flex-col items-center gap-2 p-1">
        {entries.map((entry) => (
          <li key={`${entry.accountId}/${entry.workspace.id}`}>
            <WorkspaceSquare
              entry={entry}
              selected={
                selected?.accountId === entry.accountId &&
                selected.workspace.id === entry.workspace.id
              }
              email={
                showEmail
                  ? accounts.view?.accounts.find((account) => account.id === entry.accountId)?.email
                  : undefined
              }
              workspaces={workspaces}
            />
          </li>
        ))}
      </ul>
    </nav>
  );
}

function WorkspaceSquare({
  entry,
  selected,
  email,
  workspaces,
}: {
  entry: AccountWorkspace;
  selected: boolean;
  email: string | undefined;
  workspaces: WorkspacesController;
}) {
  const { accountId, workspace } = entry;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon"
            aria-label={workspace.name}
            aria-current={selected ? "true" : undefined}
            className={cn(
              "rounded-md font-display text-base/5 font-bold",
              selected
                ? "bg-sidebar-primary text-sidebar-primary-foreground ring-2 ring-sidebar-primary ring-offset-2 ring-offset-sidebar hover:bg-sidebar-primary hover:text-sidebar-primary-foreground"
                : "bg-sidebar-accent text-sidebar-accent-foreground hover:bg-sidebar-accent/70",
            )}
            onClick={() =>
              workspaces.act(() => window.zeke.selectWorkspace(accountId, workspace.id))
            }
          />
        }
      >
        <span aria-hidden="true">{initialOf(workspace.name)}</span>
      </TooltipTrigger>
      <TooltipContent side="right">
        <span className="block">{workspace.name}</span>
        {email === undefined ? null : <span className="block opacity-70">{email}</span>}
      </TooltipContent>
    </Tooltip>
  );
}

/** The rail's "+" button and its dialog. Shown only while an account is signed in. */
export function CreateWorkspaceButton({ accounts, workspaces }: Controllers) {
  const [open, setOpen] = useState(false);
  if (signedInAccounts(accounts.view).length === 0) {
    return null;
  }
  return (
    <Dialog open={open} onOpenChange={(next) => setOpen(next)}>
      <Tooltip>
        <TooltipTrigger
          render={
            <DialogTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon"
                  className="shrink-0 hover:bg-sidebar-accent"
                  aria-label="Create a workspace"
                />
              }
            />
          }
        >
          <PlusIcon aria-hidden="true" />
        </TooltipTrigger>
        <TooltipContent side="right">Create a workspace</TooltipContent>
      </Tooltip>

      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Create a workspace</DialogTitle>
          <DialogDescription>
            A place for your team and its agents. You can rename it later.
          </DialogDescription>
        </DialogHeader>
        <CreateWorkspaceForm
          accounts={accounts}
          workspaces={workspaces}
          onCreated={() => setOpen(false)}
        />
      </DialogContent>
    </Dialog>
  );
}

/** The sidebar's Rename button and its dialog, for the workspace's owner. */
export function RenameWorkspaceButton({
  entry,
  workspaces,
}: {
  entry: AccountWorkspace;
  workspaces: WorkspacesController;
}) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(entry.workspace.name);
  const [submitted, setSubmitted] = useState(false);
  const [pending, setPending] = useState(false);
  const nameId = useId();

  const changeOpen = (next: boolean) => {
    if (next) {
      // Each opening starts from the current name, with no old problem shown.
      setName(entry.workspace.name);
      setSubmitted(false);
    }
    setOpen(next);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (name.trim() === "" || pending) {
      return;
    }
    setSubmitted(true);
    setPending(true);
    const renamed = await workspaces.act(() =>
      window.zeke.renameWorkspace(entry.accountId, entry.workspace.id, name),
    );
    setPending(false);
    if (renamed) {
      setOpen(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <Tooltip>
        <TooltipTrigger
          render={
            <DialogTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-7 shrink-0 hover:bg-sidebar-accent"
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

      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Rename workspace</DialogTitle>
          <DialogDescription>Everyone in the workspace sees the new name.</DialogDescription>
        </DialogHeader>
        <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={nameId}>Workspace name</Label>
            <Input
              id={nameId}
              value={name}
              onValueChange={(value) => setName(value)}
              maxLength={workspaceNameMaxLength}
              autoComplete="off"
            />
          </div>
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
