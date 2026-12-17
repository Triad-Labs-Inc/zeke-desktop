import { type ReactNode, useRef, useState } from "react";
import {
  needsSignOutConfirm,
  uncheckedUnsentWarning,
  unsentCountOf,
  unsentWarning,
} from "../lib/sendQueueLine.ts";
import type { Account } from "../lib/useAccounts.ts";
import type { MessagesController } from "../lib/useMessages.ts";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./ui/alert-dialog.tsx";
import { Checkbox } from "./ui/checkbox.tsx";

/** A signed-out account has nothing to end on the server; it is only forgotten. */
export function signOutActionOf(account: Account) {
  return account.status === "signed-out" ? "Remove" : "Sign out";
}

/**
 * Shared sign-out / remove flow for Settings › Accounts and the account
 * menu: asks first when the account has unsent messages or Zeke could not
 * check them (`needsSignOutConfirm`), and otherwise runs `signOutNow` at
 * once. Renders one always-mounted `AlertDialog` so a card or menu row
 * disappearing cannot unmount an open confirmation.
 */
export function useSignOutConfirm(
  messages: Pick<MessagesController, "view">,
  signOutNow: (account: Account) => Promise<unknown>,
  liveAccounts?: ReadonlyArray<Account>,
): {
  readonly signOut: (account: Account) => Promise<unknown>;
  readonly dialog: ReactNode;
} {
  const [confirmOpen, setConfirmOpen] = useState(false);
  // Kept after the question closes, so its text stays while it animates out.
  const [confirming, setConfirming] = useState<Account>();
  const [confirmHasStudioData, setConfirmHasStudioData] = useState(false);
  const [dialogGen, setDialogGen] = useState(0);
  const activeAccount =
    confirming === undefined
      ? undefined
      : (liveAccounts?.find((each) => each.id === confirming.id) ?? confirming);

  const signOut = async (account: Account) => {
    const needsMessageConfirm = needsSignOutConfirm(messages.view, account.id);
    const hasStudioData = await window.zeke.hasStudioAccountData(account.id).catch(() => false);
    if (needsMessageConfirm || hasStudioData) {
      setConfirming(account);
      setConfirmHasStudioData(hasStudioData);
      setDialogGen((g) => g + 1);
      setConfirmOpen(true);
      return undefined;
    }
    return signOutNow(account);
  };

  const dialog = (
    <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
      {activeAccount === undefined ? null : (
        <SignOutConfirmContent
          key={`${activeAccount.id}:${dialogGen}`}
          account={activeAccount}
          unsent={unsentCountOf(messages.view?.unsentCounts, activeAccount.id)}
          unchecked={messages.view?.uncheckedAccounts.includes(activeAccount.id) ?? false}
          hasStudioData={confirmHasStudioData}
          onConfirm={() => signOutNow(activeAccount)}
        />
      )}
    </AlertDialog>
  );

  return { signOut, dialog };
}

/**
 * Asks before signing out deletes messages not sent, for Settings ›
 * Accounts and the account menu. Mount it inside an `AlertDialog` that
 * stays mounted while the account's card or menu row may go.
 */
export function SignOutConfirmContent({
  account,
  unsent,
  unchecked,
  hasStudioData = false,
  onConfirm,
}: {
  account: Account;
  unsent: number;
  unchecked: boolean;
  hasStudioData?: boolean;
  onConfirm: () => Promise<unknown>;
}) {
  const signedOut = account.status === "signed-out";
  const action = signOutActionOf(account);
  const [deleteStudioFiles, setDeleteStudioFiles] = useState(false);
  const [studioError, setStudioError] = useState<string | null>(null);
  const signedOutDoneRef = useRef(false);
  const hasMessageWarning = unchecked || unsent > 0;

  const deleteStudioDataOrThrow = async () => {
    setStudioError(null);
    const answer = await window.zeke.deleteStudioAccountData(account.id).catch(() => ({
      ok: false as const,
      error: "internal_error" as const,
      message: "Studio could not move those files to Trash.",
    }));
    if (!answer.ok) {
      if (answer.error === "invalid_state") {
        // If sign-out did not actually complete (e.g. swallowed IPC error), allow retry to re-run `onConfirm()`.
        signedOutDoneRef.current = false;
      }
      setStudioError(answer.message);
      throw new Error(answer.message);
    }
  };

  const handleConfirm = async () => {
    if (signedOut) {
      if (deleteStudioFiles) {
        await deleteStudioDataOrThrow();
      }
      return onConfirm();
    }
    // Ordinary production sign-out removes the account from AccountStore, so run sign-out
    // first and then trash Studio data if the user explicitly opted in via the checkbox.
    let result: unknown;
    if (!signedOutDoneRef.current) {
      result = await onConfirm();
      signedOutDoneRef.current = true;
    }
    if (deleteStudioFiles) {
      await deleteStudioDataOrThrow();
    }
    return result;
  };

  return (
    <AlertDialogContent>
      <AlertDialogHeader>
        <AlertDialogTitle>
          {signedOut ? "Remove" : "Sign out of"} {account.email}?
        </AlertDialogTitle>
        <AlertDialogDescription>
          {unchecked
            ? uncheckedUnsentWarning(signedOut ? "Removing this account" : "Signing out")
            : unsent > 0
              ? unsentWarning(unsent, signedOut ? "Removing this account" : "Signing out")
              : "This account has private Studio chats and files saved on this computer. They will stay on disk unless you choose to remove them below."}
        </AlertDialogDescription>
      </AlertDialogHeader>
      {hasStudioData ? (
        <div className="flex flex-col gap-1.5">
          <label className="flex cursor-pointer items-center gap-2 text-[13px]/5 text-foreground">
            <Checkbox
              checked={deleteStudioFiles}
              onCheckedChange={(checked) => setDeleteStudioFiles(checked === true)}
            />
            <span>
              Also permanently remove this account&apos;s local Studio chats and move its files to
              Trash
            </span>
          </label>
          {studioError !== null ? (
            <p role="alert" className="text-[12px]/4 text-destructive">
              {studioError}
            </p>
          ) : null}
        </div>
      ) : null}
      <AlertDialogFooter>
        <AlertDialogCancel>Cancel</AlertDialogCancel>
        <AlertDialogAction action={handleConfirm}>
          {hasMessageWarning ? `${action} anyway` : action}
        </AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  );
}
