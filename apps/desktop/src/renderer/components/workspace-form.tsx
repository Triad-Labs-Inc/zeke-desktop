import { workspaceNameMaxLength } from "@zeke/shared/workspaceNames";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import type { AccountsController } from "../lib/useAccounts.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { afterStudioSaves } from "../lib/studioWorkspaceSwitch.ts";
import { activeAccountIdOf } from "../lib/workspaces.ts";
import { Notice } from "./notice.tsx";
import { Button } from "./ui/button.tsx";
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";

/** The sentence under "Create a workspace", in the dialog and on the screen. */
export const createWorkspaceDescription =
  "A place for your team and its agents. You can rename it later.";

/**
 * Why the form cannot create a workspace now, when the active account is not
 * `signed-in`; `null` when it is.
 */
export function noAccountReason(
  activeAccount: { readonly status: string } | undefined,
): string | null {
  if (activeAccount?.status === "signed-in") {
    return null;
  }
  return activeAccount !== undefined
    ? "Zeke could not confirm your account with the server, so it cannot create a workspace yet."
    : "Sign in to create a workspace.";
}

/** The "Workspace name" field of the create form. */
export function WorkspaceNameField({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>Workspace name</Label>
      <Input
        id={id}
        value={value}
        onValueChange={onChange}
        maxLength={workspaceNameMaxLength}
        autoComplete="off"
      />
    </div>
  );
}

/**
 * The form that creates a workspace in the active account, used by the
 * rail's "Create a workspace" dialog. (Onboarding uses `WorkspaceSetupFlow`.)
 *
 * It shows a problem only after it was submitted, so a notice left from an
 * earlier action does not appear in a fresh form. While the active account is
 * not `signed-in`, it keeps what was typed, says why it cannot create, and
 * Create is disabled.
 */
export function CreateWorkspaceForm({
  accounts,
  workspaces,
  onCreated,
}: {
  accounts: AccountsController;
  workspaces: WorkspacesController;
  onCreated?: (() => void) | undefined;
}) {
  const usable = (accounts.view?.accounts ?? []).filter(
    (account) => account.status !== "signed-out",
  );
  const activeId = activeAccountIdOf(workspaces.view);
  const activeAccount = usable.find((account) => account.id === activeId) ?? usable[0];
  const accountId = activeAccount?.status === "signed-in" ? activeAccount.id : undefined;
  const [name, setName] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [pending, setPending] = useState(false);
  // False once the form is gone, for example when its dialog was closed,
  // so a late answer does not close a dialog opened after it. The effect
  // sets it again because React's StrictMode runs effects twice in
  // development, calling the cleanup in between.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const reason = noAccountReason(activeAccount);
  const canSubmit = accountId !== undefined && name.trim() !== "";

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSubmit || pending) {
      return;
    }
    setSubmitted(true);
    setPending(true);
    const created = await workspaces.act(() =>
      afterStudioSaves(() => window.zeke.createWorkspace(accountId, name)),
    );
    if (!mounted.current) {
      return;
    }
    setPending(false);
    if (created) {
      setName("");
      setSubmitted(false);
      onCreated?.();
    }
  };

  return (
    <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-4 text-left">
      <WorkspaceNameField value={name} onChange={setName} />
      {reason === null ? null : <p className="text-muted-foreground">{reason}</p>}
      {submitted ? <Notice text={workspaces.notice} /> : null}
      <div>
        <Button type="submit" disabled={!canSubmit || pending}>
          Create
        </Button>
      </div>
    </form>
  );
}
