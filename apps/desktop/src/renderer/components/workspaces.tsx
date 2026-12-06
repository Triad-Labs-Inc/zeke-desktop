import type { UnreadViewEncoded } from "@zeke/shared";
import { PencilIcon, PlusIcon } from "lucide-react";
import { type FormEvent, useRef, useState } from "react";
import { type AccountsController, hasUsableAccount, signedInAccounts } from "../lib/useAccounts.ts";
import { hasUnreadIn } from "../lib/useUnread.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { cn } from "../lib/utils.ts";
import { type AccountWorkspace, allWorkspaces, findSelectedEntry } from "../lib/workspaces.ts";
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
import { WorkspaceAvatar, workspaceIconSrc } from "./workspace-avatar.tsx";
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
 * The rail's workspaces: the active account's workspaces, one square
 * each with the name's first letter. Clicking one shows its channel. The
 * list scrolls inside the rail when it is long. Another workspace with
 * unread messages carries a clay dot at its top right; the one on screen
 * never does, since its sidebar shows what is unread.
 */
export function WorkspaceRailList({
  accounts,
  workspaces,
  pages,
  unread,
  onPick,
}: Controllers & {
  pages: WorkspacePageController;
  unread: UnreadViewEncoded | undefined;
  /** Called when a workspace is clicked, before it is shown; closes Settings. */
  onPick: () => void;
}) {
  const entries = allWorkspaces(workspaces.view);
  const selected = findSelectedEntry(workspaces.view);
  // With several accounts, the tooltip also says which account a workspace
  // is reached through.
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
              hasUnread={hasUnreadIn(unread, {
                accountId: entry.accountId,
                workspaceId: entry.workspace.id,
              })}
              email={
                showEmail
                  ? accounts.view?.accounts.find((account) => account.id === entry.accountId)?.email
                  : undefined
              }
              iconSrc={workspaceIconSrc(accounts.view, entry.accountId, entry.workspace)}
              workspaces={workspaces}
              pages={pages}
              onPick={onPick}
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
  hasUnread,
  email,
  iconSrc,
  workspaces,
  pages,
  onPick,
}: {
  entry: AccountWorkspace;
  selected: boolean;
  /** Whether anything in it is unread; shown only when it is not the one on screen. */
  hasUnread: boolean;
  email: string | undefined;
  /** Its picture's address (`workspaceIconSrc`), or `undefined` for its initial. */
  iconSrc: string | undefined;
  workspaces: WorkspacesController;
  pages: WorkspacePageController;
  onPick: () => void;
}) {
  const { accountId, workspace } = entry;
  const showsDot = hasUnread && !selected;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon"
            aria-label={showsDot ? `${workspace.name}, unread messages` : workspace.name}
            aria-current={selected ? "true" : undefined}
            className={cn(
              "relative rounded-md font-display text-base/5 font-bold",
              selected
                ? "bg-sidebar-primary text-sidebar-primary-foreground ring-2 ring-sidebar-primary ring-offset-2 ring-offset-sidebar hover:bg-sidebar-primary hover:text-sidebar-primary-foreground"
                : "bg-sidebar-accent text-sidebar-accent-foreground hover:bg-sidebar-accent/70",
            )}
            onClick={() => {
              onPick();
              // Clicking the workspace on screen goes back to its channel.
              pages.show("channel");
              return workspaces.act(() => window.zeke.selectWorkspace(accountId, workspace.id));
            }}
          />
        }
      >
        {/* Inherits the square's colours, so its initial reads as before. */}
        <WorkspaceAvatar
          name={workspace.name}
          src={iconSrc}
          className="size-full rounded-[inherit] bg-transparent text-inherit"
        />
        {showsDot ? (
          // 12 pixels at the square's corner, ringed in the rail's colour
          // so it stands clear of the square.
          <span
            aria-hidden="true"
            className="pointer-events-none absolute -top-1 -right-1 size-3 rounded-full bg-clay ring-2 ring-sidebar"
          />
        ) : null}
      </TooltipTrigger>
      <TooltipContent side="right">
        <span className="block">{workspace.name}</span>
        {email === undefined ? null : <span className="block opacity-70">{email}</span>}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * The rail's "+" button and its dialog. The button shows while any account
 * has a sign-in, even one the server is checking again, so it does not
 * come and go with each check; the form says when no account can create a
 * workspace yet. An open dialog stays open, with what was typed, whatever
 * the accounts do meanwhile.
 */
export function CreateWorkspaceButton({
  accounts,
  workspaces,
  onCreated,
}: Controllers & { onCreated?: (() => void) | undefined }) {
  const [open, setOpen] = useState(false);
  if (!open && !hasUsableAccount(accounts.view)) {
    return null;
  }
  // A closed dialog's content is removed from the page at once (it has no
  // exit animation), so each opening starts with a fresh form. The form
  // ignores an answer that arrives after it was removed, so a Create from
  // an earlier opening neither closes nor blocks this one.
  return (
    <Dialog open={open} onOpenChange={setOpen}>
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
          <DialogDescription>{createWorkspaceDescription}</DialogDescription>
        </DialogHeader>
        <CreateWorkspaceForm
          accounts={accounts}
          workspaces={workspaces}
          onCreated={() => {
            onCreated?.();
            setOpen(false);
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
