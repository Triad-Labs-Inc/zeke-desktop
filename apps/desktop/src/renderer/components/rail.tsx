import type { UnreadViewEncoded } from "@zeke/shared";
import type { AccountsController } from "../lib/useAccounts.ts";
import type { MessagesController } from "../lib/useMessages.ts";
import type { SettingsController } from "../lib/useSettings.ts";
import type { UpdatesController } from "../lib/useUpdates.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { AccountMenu } from "./accounts.tsx";
import { AppStatus } from "./app-status.tsx";
import { JoinWithCodeRailButton } from "./join.tsx";
import { CreateWorkspaceButton, WorkspaceRailList } from "./workspaces.tsx";
import { ZekeMark } from "./zeke-mark.tsx";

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
  settings,
  updates,
  unread,
  onJoinWithCode,
  onWorkspaceChosen,
}: {
  accounts: AccountsController;
  /** For the unsent messages, which signing out deletes, and "Messages not sent". */
  messages: MessagesController;
  workspaces: WorkspacesController;
  pages: WorkspacePageController;
  /** Settings, which the account menu opens and picking a workspace closes. */
  settings: SettingsController;
  /** Whether an update is ready or available, which the account menu shows and can restart into. */
  updates: UpdatesController;
  /** Which workspaces have unread messages, for their dots. */
  unread: UnreadViewEncoded | undefined;
  onJoinWithCode: () => void;
  /** Ends the fresh-sign-in launcher when a workspace is picked or created from the rail. */
  onWorkspaceChosen?: () => void;
}) {
  return (
    <aside
      aria-label="Zeke"
      className="flex w-[60px] shrink-0 flex-col items-center gap-3.5 border-r border-sidebar-border bg-sidebar py-3"
    >
      <ZekeMark className="size-8 shrink-0" />
      <WorkspaceRailList
        accounts={accounts}
        workspaces={workspaces}
        pages={pages}
        unread={unread}
        onPick={() => {
          onWorkspaceChosen?.();
          settings.close();
        }}
      />
      <div className="flex flex-col items-center gap-1">
        <CreateWorkspaceButton
          accounts={accounts}
          workspaces={workspaces}
          onCreated={onWorkspaceChosen}
        />
        <JoinWithCodeRailButton accounts={accounts} onOpen={onJoinWithCode} />
      </div>
      <div className="flex-1" />
      <AccountMenu
        accounts={accounts}
        workspaces={workspaces}
        messages={messages}
        settings={settings}
        updates={updates}
      />
      <AppStatus />
    </aside>
  );
}
