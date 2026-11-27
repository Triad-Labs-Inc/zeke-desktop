import type { AccountsController } from "../lib/useAccounts.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { AccountsButton } from "./accounts.tsx";
import { AppStatus } from "./app-status.tsx";
import { CreateWorkspaceButton, WorkspaceRailList } from "./workspaces.tsx";

/**
 * The narrow column on the far left: the Zeke mark on top, then the
 * workspaces and the button that creates one, and Accounts and App status
 * at the bottom. A long list of workspaces scrolls; the bottom buttons stay
 * put.
 */
export function Rail({
  accounts,
  workspaces,
}: {
  accounts: AccountsController;
  workspaces: WorkspacesController;
}) {
  return (
    <aside
      aria-label="Zeke"
      className="flex w-[60px] shrink-0 flex-col items-center gap-3.5 border-r border-sidebar-border bg-sidebar py-3"
    >
      <div
        aria-hidden="true"
        className="flex size-8 shrink-0 items-center justify-center rounded-md bg-sidebar-primary font-display text-base/5 font-extrabold text-sidebar-primary-foreground"
      >
        Z
      </div>
      <WorkspaceRailList accounts={accounts} workspaces={workspaces} />
      <CreateWorkspaceButton accounts={accounts} workspaces={workspaces} />
      <div className="flex-1" />
      <AccountsButton accounts={accounts} />
      <AppStatus />
    </aside>
  );
}
