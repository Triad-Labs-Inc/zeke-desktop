import type { AccountsController } from "../lib/useAccounts.ts";
import { AccountsButton } from "./accounts.tsx";
import { AppStatus } from "./app-status.tsx";

/**
 * The narrow column on the far left: the Zeke mark on top, Accounts and
 * App status at the bottom.
 */
export function Rail({ accounts }: { accounts: AccountsController }) {
  return (
    <aside
      aria-label="Zeke"
      className="flex w-[60px] shrink-0 flex-col items-center gap-3.5 border-r border-sidebar-border bg-sidebar py-3"
    >
      <div
        aria-hidden="true"
        className="flex size-8 items-center justify-center rounded-md bg-sidebar-primary font-display text-base/5 font-extrabold text-sidebar-primary-foreground"
      >
        Z
      </div>
      <div className="flex-1" />
      <AccountsButton accounts={accounts} />
      <AppStatus />
    </aside>
  );
}
