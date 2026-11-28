import type { AccountsViewEncoded } from "@zeke/shared";
import { UsersIcon } from "lucide-react";
import { messagesCount } from "@zeke/shared/unsentMessages";
import {
  uncheckedUnsentWarning,
  unsentCountOf,
  unsentWarning,
  waitingCountOf,
} from "../lib/sendQueueLine.ts";
import type { AccountsController } from "../lib/useAccounts.ts";
import type { MessagesController } from "../lib/useMessages.ts";
import { MessagesNotSentButton } from "./messages-not-sent.tsx";
import { Notice } from "./notice.tsx";
import { NotRememberedNote, PendingSignIn } from "./sign-in.tsx";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "./ui/alert-dialog.tsx";
import { Button } from "./ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "./ui/dialog.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

type Account = AccountsViewEncoded["accounts"][number];

const statusLabel: Record<Account["status"], string> = {
  "signed-in": "Signed in",
  checking: "Checking…",
  unreachable: "Server not reachable",
  "signed-out": "Signed out",
};

/**
 * The rail's Accounts button and its dialog: every account on this
 * computer with its status, Add account, and Sign out for each.
 *
 * Signing out, or removing a signed-out account, deletes the messages it
 * has not sent yet (`unsentCounts`, from the messages view): then Sign out
 * and Remove ask first, saying how many; when the main process could not
 * read an account's unsent messages (`uncheckedAccounts`), they ask
 * anyway, saying it could not check. A row also says how many
 * messages wait for a new sign-in, and opens "Messages not sent" for
 * those whose channel is gone.
 */
export function AccountsButton({
  accounts,
  messages,
}: {
  accounts: AccountsController;
  messages: MessagesController;
}) {
  const unsentCounts = messages.view?.unsentCounts;
  const { view } = accounts;
  const list = view?.accounts ?? [];
  const signInWaiting = view !== undefined && view.signIn !== "idle";

  return (
    <Dialog>
      <Tooltip>
        <TooltipTrigger
          render={
            <DialogTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon"
                  className="hover:bg-sidebar-accent"
                  aria-label="Accounts"
                />
              }
            />
          }
        >
          <UsersIcon aria-hidden="true" />
        </TooltipTrigger>
        <TooltipContent side="right">Accounts</TooltipContent>
      </Tooltip>

      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Accounts</DialogTitle>
          <DialogDescription>
            The Google accounts signed in to Zeke on this computer.
          </DialogDescription>
        </DialogHeader>

        {list.length === 0 ? (
          <p className="text-muted-foreground">No accounts yet.</p>
        ) : (
          <ul aria-label="Accounts" className="flex flex-col divide-y">
            {list.map((account) => (
              <AccountRow
                key={account.id}
                account={account}
                accounts={accounts}
                messages={messages}
                unsent={unsentCountOf(unsentCounts, account.id)}
                unchecked={messages.view?.uncheckedAccounts.includes(account.id) ?? false}
                waiting={waitingCountOf(unsentCounts, account.id)}
              />
            ))}
          </ul>
        )}

        {signInWaiting ? <PendingSignIn accounts={accounts} /> : <Notice text={accounts.notice} />}
        <NotRememberedNote accounts={accounts} />

        <DialogFooter>
          <Button
            variant="outline"
            pendingAnnouncement="Checking"
            disabled={list.length === 0 || view?.server === "none"}
            onClick={() => accounts.act(() => window.zeke.checkAccounts())}
          >
            Check again
          </Button>
          <Button
            disabled={view === undefined || view.server === "none" || signInWaiting}
            onClick={() => accounts.act(() => window.zeke.startSignIn())}
          >
            Add account
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function AccountRow({
  account,
  accounts,
  messages,
  unsent,
  unchecked,
  waiting,
}: {
  account: Account;
  accounts: AccountsController;
  messages: MessagesController;
  /** How many messages of this account have not been sent: signing out deletes them. */
  unsent: number;
  /** Whether its unsent messages could not be read, so `unsent` may miss some. */
  unchecked: boolean;
  /** Of those, how many wait to be sent, and go by themselves after a new sign-in. */
  waiting: number;
}) {
  const signedOut = account.status === "signed-out";
  const action = signedOut ? "Remove" : "Sign out";
  const signOut = () => accounts.act(() => window.zeke.signOut(account.id));
  return (
    <li className="flex items-center gap-3 py-2">
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium">{account.name}</p>
        <p className="truncate text-xs/[18px] text-muted-foreground">{account.email}</p>
        {/* After the server ended the session, what was not sent stays on this computer for a new sign-in. */}
        {signedOut && waiting > 0 ? (
          <p className="text-xs/[18px] text-muted-foreground">
            {messagesCount(waiting)} not sent yet. {waiting === 1 ? "It sends" : "They send"} after
            you sign in again.
          </p>
        ) : null}
        <MessagesNotSentButton
          messages={messages}
          accountId={account.id}
          label="See messages not sent"
        />
      </div>
      <span
        className={
          account.status === "unreachable" || signedOut
            ? "text-xs/[18px] text-destructive"
            : "text-xs/[18px] text-muted-foreground"
        }
      >
        {statusLabel[account.status]}
      </span>
      {/* A signed-out account has nothing to end on the server; it is only forgotten. */}
      {unsent === 0 && !unchecked ? (
        <Button variant="outline" aria-label={`${action} ${account.email}`} onClick={signOut}>
          {action}
        </Button>
      ) : (
        <AlertDialog>
          <AlertDialogTrigger
            render={<Button variant="outline" aria-label={`${action} ${account.email}`} />}
          >
            {action}
          </AlertDialogTrigger>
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
              <AlertDialogAction action={signOut}>{action} anyway</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </li>
  );
}
