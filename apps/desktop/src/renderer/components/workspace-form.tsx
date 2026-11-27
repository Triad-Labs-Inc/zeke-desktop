import { workspaceNameMaxLength } from "@zeke/shared/workspaceNames";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { type AccountsController, hasUsableAccount, signedInAccounts } from "../lib/useAccounts.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { findSelectedEntry } from "../lib/workspaces.ts";
import { Notice } from "./notice.tsx";
import { Button } from "./ui/button.tsx";
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";
import { RadioGroup, RadioGroupItem } from "./ui/radio-group.tsx";

/** The sentence under "Create a workspace", in the dialog and on the screen. */
export const createWorkspaceDescription =
  "A place for your team and its agents. You can rename it later.";

/**
 * Why the form cannot create a workspace now, when no account is
 * `signed-in`; `null` when one is.
 */
function noAccountReason(accounts: AccountsController) {
  if (signedInAccounts(accounts.view).length > 0) {
    return null;
  }
  return hasUsableAccount(accounts.view)
    ? "Zeke could not confirm your account with the server, so it cannot create a workspace yet."
    : "Sign in to create a workspace.";
}

/** The "Workspace name" field of the create form and the rename dialog. */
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
 * The form that creates a workspace: its name and, when several accounts
 * are signed in, the account that creates it. The rail's dialog and the
 * main area's "Create a workspace" screen both use it.
 *
 * It shows a problem only after it was submitted, so a notice left from an
 * earlier action does not appear in a fresh form. While no account is
 * `signed-in`, it keeps what was typed, says why it cannot create, and
 * Create is disabled.
 */
export function CreateWorkspaceForm({
  accounts,
  workspaces,
  onCreated,
}: {
  accounts: AccountsController;
  workspaces: WorkspacesController;
  onCreated?: () => void;
}) {
  const choices = signedInAccounts(accounts.view);
  const selectedAccountId = findSelectedEntry(workspaces.view)?.accountId;
  const defaultAccountId =
    choices.find((account) => account.id === selectedAccountId)?.id ?? choices[0]?.id;
  const [chosenAccountId, setChosenAccountId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [pending, setPending] = useState(false);
  const accountLabelId = useId();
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
  const reason = noAccountReason(accounts);

  // A choice whose account has meanwhile signed out falls back to the default.
  const accountId = choices.some((account) => account.id === chosenAccountId)
    ? chosenAccountId
    : defaultAccountId;
  const canSubmit = accountId !== null && accountId !== undefined && name.trim() !== "";

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSubmit || pending) {
      return;
    }
    setSubmitted(true);
    setPending(true);
    const created = await workspaces.act(() => window.zeke.createWorkspace(accountId, name));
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
      {choices.length > 1 ? (
        <div className="flex flex-col gap-1.5">
          <span id={accountLabelId} className="text-[13px]/4 font-medium">
            Account
          </span>
          <RadioGroup
            aria-labelledby={accountLabelId}
            value={accountId ?? null}
            onValueChange={setChosenAccountId}
          >
            {choices.map((account) => (
              <label key={account.id} className="flex items-center gap-2.5">
                <RadioGroupItem value={account.id} />
                <span className="min-w-0">
                  <span className="block truncate">{account.name}</span>
                  <span className="block truncate text-xs/[18px] text-muted-foreground">
                    {account.email}
                  </span>
                </span>
              </label>
            ))}
          </RadioGroup>
        </div>
      ) : null}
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
