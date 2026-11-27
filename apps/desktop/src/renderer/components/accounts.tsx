import type { AccountsViewEncoded } from "@zeke/shared";
import { UsersIcon } from "lucide-react";
import type { AccountsController } from "../lib/useAccounts.ts";
import { Notice } from "./notice.tsx";
import { NotRememberedNote, PendingSignIn } from "./sign-in.tsx";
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
 */
export function AccountsButton({ accounts }: { accounts: AccountsController }) {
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
              <AccountRow key={account.id} account={account} accounts={accounts} />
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

function AccountRow({ account, accounts }: { account: Account; accounts: AccountsController }) {
  const signedOut = account.status === "signed-out";
  return (
    <li className="flex items-center gap-3 py-2">
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium">{account.name}</p>
        <p className="truncate text-xs/[18px] text-muted-foreground">{account.email}</p>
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
      <Button
        variant="outline"
        aria-label={`${signedOut ? "Remove" : "Sign out"} ${account.email}`}
        onClick={() => accounts.act(() => window.zeke.signOut(account.id))}
      >
        {signedOut ? "Remove" : "Sign out"}
      </Button>
    </li>
  );
}
