import { workspaceNameMaxLength } from "@zeke/shared/workspaceNames";
import { type FormEvent, useId, useState } from "react";
import type { AccountsController } from "../lib/useAccounts.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { selectedWorkspace, signedInAccounts } from "../lib/workspaces.ts";
import { Notice } from "./sign-in.tsx";
import { Button } from "./ui/button.tsx";
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";
import { RadioGroup, RadioGroupItem } from "./ui/radio-group.tsx";

/**
 * The form that creates a workspace: its name and, when several accounts
 * are signed in, the account that creates it. The rail's dialog and the
 * main area's "Create a workspace" screen both use it.
 *
 * It shows a problem only after it was submitted, so a notice left from an
 * earlier action does not appear in a fresh form.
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
  const selectedAccountId = selectedWorkspace(workspaces.view)?.accountId;
  const defaultAccountId =
    choices.find((account) => account.id === selectedAccountId)?.id ?? choices[0]?.id;
  const [chosenAccountId, setChosenAccountId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [pending, setPending] = useState(false);
  const nameId = useId();
  const accountLabelId = useId();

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
    setPending(false);
    if (created) {
      setName("");
      setSubmitted(false);
      onCreated?.();
    }
  };

  return (
    <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-4 text-left">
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
      {choices.length > 1 ? (
        <div className="flex flex-col gap-1.5">
          <span id={accountLabelId} className="text-[13px]/4 font-medium">
            Account
          </span>
          <RadioGroup
            aria-labelledby={accountLabelId}
            value={accountId ?? null}
            onValueChange={(value) => setChosenAccountId(value)}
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
      {submitted ? <Notice text={workspaces.notice} /> : null}
      <div>
        <Button type="submit" disabled={!canSubmit || pending}>
          Create
        </Button>
      </div>
    </form>
  );
}
