import type { AccountsController } from "../lib/useAccounts.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog.tsx";
import { CreateWorkspaceForm, createWorkspaceDescription } from "./workspace-form.tsx";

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
}: {
  accounts: AccountsController;
  workspaces: WorkspacesController;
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
