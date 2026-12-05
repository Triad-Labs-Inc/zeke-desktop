import { useChannelDocuments } from "./use-channel-documents.tsx";
import type { LiveViewEncoded, UnreadViewEncoded } from "@zeke/shared";
import type { SlackController } from "../lib/useSlack.ts";
import { type AccountsController, hasUsableAccount } from "../lib/useAccounts.ts";
import type { ChannelsController } from "../lib/useChannels.ts";
import type { MembersPageController } from "../lib/useMembers.ts";
import type { MessagesController } from "../lib/useMessages.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { useNotificationTarget } from "../lib/useNotificationTarget.ts";
import { useReportChannelPageShown } from "../lib/useUnread.ts";
import { allWorkspaces, findSelectedEntry } from "../lib/workspaces.ts";
import { ChannelPage } from "./channel-page.tsx";
import { MembersPage } from "./members.tsx";
import { MessagesNotSentButton } from "./messages-not-sent.tsx";
import { Notice } from "./notice.tsx";
import { SignInPanel } from "./sign-in.tsx";
import { Button } from "./ui/button.tsx";
import { createWorkspaceDescription, CreateWorkspaceForm } from "./workspace-form.tsx";

/**
 * The main column: a header with the page title, and the page itself:
 *
 * 1. no usable account: sign-in;
 * 2. a workspace selected: its members page, or its selected channel's
 *    page;
 * 3. no workspace at all, and every list loaded: "Create a workspace", and
 *    "Join with a code";
 * 4. lists still loading: a quiet line saying so;
 * 5. no workspace known, and a list whose account the server has not
 *    confirmed: why, and "Try again";
 * 6. no workspace known, and a list that could not load, or no answer from
 *    the main process at all: "Try again". A list that failed is not "no
 *    workspaces", so never the create screen.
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
  onJoinWithCode,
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
  onJoinWithCode: () => void;
}) {
  const selected = findSelectedEntry(workspaces.view);
  const signedIn = accounts.view !== undefined && hasUsableAccount(accounts.view);
  const channelPageShown =
    signedIn && selected !== undefined && pages.page === "channel" && !coveredBySettings;
  const docs = useChannelDocuments(workspaces.view, channels, messages);
  useReportChannelPageShown(channelPageShown && !docs.expanded);
  // A notification's click shows the channel's page, from Members too.
  useNotificationTarget(messages, pages, () => {
    docs.close();
    closeSettings();
  });
  // The notices outlive what they are about ("You are no longer in …"),
  // so they show above every page.
  const notice = signedIn ? (
    <>
      <Notice text={members.notice} />
      <Notice text={channels.notice} />
      <Notice text={messages.notice} />
      {/*
       * The way to the messages whose channel or workspace is gone, which no
       * channel shows: there while there are any (it renders nothing otherwise).
       */}
      <MessagesNotSentButton messages={messages} label="See messages not sent" />
    </>
  ) : null;
  if (signedIn && selected !== undefined && pages.page === "channel") {
    return (
      <ChannelPage
        docs={docs}
        entry={selected}
        channels={channels}
        members={members}
        messages={messages}
        live={live}
        unread={unread}
        pages={pages}
        slack={slack}
        onOpenSlackSettings={openSlackSettings}
        notices={notice}
      />
    );
  }
  if (signedIn && selected !== undefined && pages.page === "members") {
    return (
      <main className="flex min-w-0 flex-1 flex-col bg-background">
        <Header title="Members" />
        <div className="flex-1 overflow-y-auto px-6 py-6">
          <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
            {notice}
            <MembersPage
              entry={selected}
              members={members}
              channels={channels}
              pages={pages}
              live={live}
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
  return (
    <main className="flex min-w-0 flex-1 flex-col bg-background">
      <Header title={selected?.workspace.name ?? "Zeke"} />
      <div className="flex flex-1 flex-col items-center justify-center gap-4 px-6 text-center">
        {notice}
        <Page accounts={accounts} workspaces={workspaces} onJoinWithCode={onJoinWithCode} />
      </div>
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

/**
 * A problem with the lists, and "Try again". The main process decides what
 * trying again takes (checking an account again, then loading the lists),
 * and the button stays pending until it is done.
 */
function TryAgain({ problem, workspaces }: { problem: string; workspaces: WorkspacesController }) {
  return (
    <section className="flex w-full max-w-sm flex-col items-center gap-3">
      <p role="alert">{problem}</p>
      <Button
        variant="outline"
        pendingAnnouncement="Loading"
        onClick={() => workspaces.act(() => window.zeke.refreshWorkspaces())}
      >
        Try again
      </Button>
    </section>
  );
}

const couldNotLoad = "Zeke could not load your workspaces.";

function Page({
  accounts,
  workspaces,
  onJoinWithCode,
}: {
  accounts: AccountsController;
  workspaces: WorkspacesController;
  onJoinWithCode: () => void;
}) {
  if (accounts.view === undefined) {
    // The first answer is on its way; nothing to say yet.
    return null;
  }
  if (!hasUsableAccount(accounts.view)) {
    return <SignInPanel accounts={accounts} />;
  }
  if (workspaces.view === undefined) {
    // Without a view, a notice can only mean the main process did not
    // answer the first ask.
    return workspaces.notice === null ? (
      <Loading />
    ) : (
      <TryAgain problem={couldNotLoad} workspaces={workspaces} />
    );
  }
  const lists = workspaces.view.accounts;
  const noneKnown = allWorkspaces(workspaces.view).length === 0;
  if (noneKnown && lists.length > 0 && lists.every((list) => list.status === "loaded")) {
    return (
      <section
        aria-labelledby="create-workspace-title"
        className="flex w-full max-w-sm flex-col gap-3 text-left"
      >
        <h2 id="create-workspace-title" className="font-display text-base/5 font-bold">
          Create a workspace
        </h2>
        <p className="text-muted-foreground">{createWorkspaceDescription}</p>
        <CreateWorkspaceForm accounts={accounts} workspaces={workspaces} />
        <p className="border-t pt-4 text-muted-foreground">
          Have an invite?{" "}
          <Button variant="link" className="h-auto p-0 text-[14px]/[22px]" onClick={onJoinWithCode}>
            Join with a code
          </Button>
        </p>
      </section>
    );
  }
  if (noneKnown && lists.length > 0 && lists.every((list) => list.status !== "loading")) {
    const unconfirmed = lists.some((list) => list.status === "unconfirmed");
    return (
      <TryAgain
        problem={
          unconfirmed
            ? "Zeke could not confirm your account with the server, so it cannot show or create workspaces yet."
            : couldNotLoad
        }
        workspaces={workspaces}
      />
    );
  }
  return <Loading />;
}

function Loading() {
  return (
    <p role="status" className="text-muted-foreground">
      Loading your workspaces…
    </p>
  );
}
