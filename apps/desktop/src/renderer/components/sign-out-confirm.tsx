import { type ReactNode, useState } from "react";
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
  messages: MessagesController,
  signOutNow: (account: Account) => Promise<unknown>,
  liveAccounts?: ReadonlyArray<Account>,
): {
  readonly signOut: (account: Account) => Promise<unknown>;
  readonly dialog: ReactNode;
} {
  const [confirmOpen, setConfirmOpen] = useState(false);
  // Kept after the question closes, so its text stays while it animates out.
  const [confirming, setConfirming] = useState<Account>();
  const activeAccount =
    confirming === undefined
      ? undefined
      : (liveAccounts?.find((each) => each.id === confirming.id) ?? confirming);

  const signOut = (account: Account) => {
    if (needsSignOutConfirm(messages.view, account.id)) {
      setConfirming(account);
      setConfirmOpen(true);
      return Promise.resolve();
    }
    return signOutNow(account);
  };

  const dialog = (
    <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
      {activeAccount === undefined ? null : (
        <SignOutConfirmContent
          account={activeAccount}
          unsent={unsentCountOf(messages.view?.unsentCounts, activeAccount.id)}
          unchecked={messages.view?.uncheckedAccounts.includes(activeAccount.id) ?? false}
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
  onConfirm,
}: {
  account: Account;
  unsent: number;
  unchecked: boolean;
  onConfirm: () => Promise<unknown>;
}) {
  const signedOut = account.status === "signed-out";
  const action = signOutActionOf(account);
  return (
    <AlertDialogContent>
      <AlertDialogHeader>
        <AlertDialogTitle>
          {signedOut ? "Remove" : "Sign out of"} {account.email}?
        </AlertDialogTitle>
        <AlertDialogDescription>
          {unchecked
            ? uncheckedUnsentWarning(signedOut ? "Removing this account" : "Signing out")
            : unsentWarning(unsent, signedOut ? "Removing this account" : "Signing out")}
        </AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel>Cancel</AlertDialogCancel>
        <AlertDialogAction action={onConfirm}>{action} anyway</AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  );
}
