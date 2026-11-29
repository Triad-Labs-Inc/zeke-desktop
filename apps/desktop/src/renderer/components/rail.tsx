import type { AccountsController } from "../lib/useAccounts.ts";
import type { AppearanceController } from "../lib/useAppearance.ts";
import type { MessagesController } from "../lib/useMessages.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { AccountMenu } from "./accounts.tsx";
import { AppStatus } from "./app-status.tsx";
import { JoinWithCodeRailButton } from "./join.tsx";
import { CreateWorkspaceButton, WorkspaceRailList } from "./workspaces.tsx";

/**
 * The narrow column on the far left: the Zeke mark on top, then the
 * workspaces, the buttons that create one and join one with a code, and
 * the account menu and App status
 * at the bottom. A long list of workspaces scrolls; the bottom buttons stay
 * put.
 */
export function Rail({
  accounts,
  workspaces,
  messages,
  pages,
  appearance,
  onJoinWithCode,
}: {
  accounts: AccountsController;
  /** For the unsent messages, which signing out deletes, and "Messages not sent". */
  messages: MessagesController;
  workspaces: WorkspacesController;
  pages: WorkspacePageController;
  /** The theme, which the account menu chooses. */
  appearance: AppearanceController;
  onJoinWithCode: () => void;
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
      <WorkspaceRailList accounts={accounts} workspaces={workspaces} pages={pages} />
      <div className="flex flex-col items-center gap-1">
        <CreateWorkspaceButton accounts={accounts} workspaces={workspaces} />
        <JoinWithCodeRailButton accounts={accounts} onOpen={onJoinWithCode} />
      </div>
      <div className="flex-1" />
      <AccountMenu
        accounts={accounts}
        workspaces={workspaces}
        messages={messages}
        appearance={appearance}
      />
      <AppStatus />
    </aside>
  );
}
