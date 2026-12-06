import type { LiveViewEncoded, UnreadViewEncoded } from "@zeke/shared";
import type { ReactNode } from "react";
import type { SlackController } from "../lib/useSlack.ts";
import { type AccountsController, hasUsableAccount } from "../lib/useAccounts.ts";
import type { ChannelsController } from "../lib/useChannels.ts";
import type { MembersPageController } from "../lib/useMembers.ts";
import type { MessagesController } from "../lib/useMessages.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { useNotificationTarget } from "../lib/useNotificationTarget.ts";
import { useReportChannelPageShown } from "../lib/useUnread.ts";
import { findSelectedEntry } from "../lib/workspaces.ts";
import { ChannelPage } from "./channel-page.tsx";
import { MembersPage } from "./members.tsx";

/**
 * The main column: the selected workspace's members page, or its selected
 * channel's page. Without a usable account or a selected workspace the
 * window shows the onboarding canvas (`onboardingScreen`), so this column
 * is then only an empty header under Settings.
 */
export function MainArea({
  accounts,
  workspaces,
  members,
  channels,
  messages,
  live,
  unread,
  pages,
  slack,
  coveredBySettings,
  closeSettings,
  openSlackSettings,
  notices,
}: {
  accounts: AccountsController;
  workspaces: WorkspacesController;
  members: MembersPageController;
  channels: ChannelsController;
  messages: MessagesController;
  /** The live view, for presence and typing; `undefined` until the main process answers. */
  live: LiveViewEncoded | undefined;
  /** What is unread, for the "NEW" line in the channel on screen. */
  unread: UnreadViewEncoded | undefined;
  pages: WorkspacePageController;
  /** The selected workspace's Slack connection: a synced channel's text box needs the person's own. */
  slack: SlackController;
  /**
   * Whether Settings covers the main column, which then stays mounted,
   * hidden: the channel is not on screen, so it is not marked read.
   */
  coveredBySettings: boolean;
  /** Closes Settings, for a notification's click, which shows its message. */
  closeSettings: () => void;
  /** Opens Settings › Slack, for a synced DM's composer hint. */
  openSlackSettings?: () => void;
  /** Outlived workspace notices and unsent-message recovery built once in `AppShell`. */
  notices: ReactNode;
}) {
  const selected = findSelectedEntry(workspaces.view);
  const signedIn = hasUsableAccount(accounts.view);
  const channelPageShown =
    signedIn && selected !== undefined && pages.page === "channel" && !coveredBySettings;
  useReportChannelPageShown(channelPageShown);
  // A notification's click shows the channel's page, from Members too.
  useNotificationTarget(messages, pages, closeSettings);
  if (signedIn && selected !== undefined && pages.page === "channel") {
    return (
      <ChannelPage
        entry={selected}
        channels={channels}
        members={members}
        messages={messages}
        live={live}
        unread={unread}
        pages={pages}
        slack={slack}
        onOpenSlackSettings={openSlackSettings}
        notices={notices}
      />
    );
  }
  if (signedIn && selected !== undefined && pages.page === "members") {
    return (
      <main className="flex min-w-0 flex-1 flex-col bg-background">
        <Header title="Members" />
        <div className="flex-1 overflow-y-auto px-6 py-6">
          <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
            {notices}
            <MembersPage
              entry={selected}
              members={members}
              channels={channels}
              pages={pages}
              live={live}
              slack={slack}
              unsentCounts={messages.view?.unsentCounts}
              unsentUnchecked={
                messages.view?.uncheckedAccounts.includes(selected.accountId) ?? false
              }
            />
          </div>
        </div>
      </main>
    );
  }
  // No workspace to show: the onboarding canvas covers the window, unless
  // Settings is open over this column, which then stays hidden.
  return (
    <main className="flex min-w-0 flex-1 flex-col bg-background">
      <Header title="Zeke" />
    </main>
  );
}

function Header({ title }: { title: string }) {
  return (
    <header className="window-drag flex h-12 shrink-0 items-center border-b px-6">
      <h1 title={title} className="truncate font-display text-base/5 font-bold">
        {title}
      </h1>
    </header>
  );
}
