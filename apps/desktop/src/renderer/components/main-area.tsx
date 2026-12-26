import { peopleAddableToSpace } from "@zeke/shared/docPlaces";
import type { LiveViewEncoded, UnreadViewEncoded } from "@zeke/shared";
import { canBrowseChannels } from "@zeke/shared/workspacePermissions";
import { isThreadPicked } from "../lib/followedThreads.ts";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { markReadRequestOf } from "../lib/inboxItems.ts";
import { type InboxController, inboxOf } from "../lib/useInbox.ts";
import { type SavedItemsController, savedItemsOf } from "../lib/useSavedItems.ts";
import type { SlackController } from "../lib/useSlack.ts";
import { accountNameOf, type AccountsController, hasUsableAccount } from "../lib/useAccounts.ts";
import {
  candidatesOf,
  type ChannelsController,
  channelsOf,
  loadCandidates,
  selectedChannelOf,
} from "../lib/useChannels.ts";
import { type MembersPageController, membersOf } from "../lib/useMembers.ts";
import { type MessagesController, messagesOf } from "../lib/useMessages.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { useNotificationTarget } from "../lib/useNotificationTarget.ts";
import type { BoardCardSources } from "../lib/useBoardCards.ts";
import { useBoardCardSources } from "../lib/useBoardCardSources.ts";
import { useReportShownPage } from "../lib/useUnread.ts";
import { useConversationDocsTab } from "../lib/useConversationDocsTab.ts";
import type { DocShareSources } from "../lib/docShare.ts";
import { type AccountWorkspace, findSelectedEntry } from "../lib/workspaces.ts";
import { ChannelBrowsePage } from "./channel-browse.tsx";
import { ChannelPage, type ChannelPageView } from "./channel-page.tsx";
import { OpenDocContext } from "./doc-message-card.tsx";
import { CreateSpaceDialog } from "./create-space-dialog.tsx";
import { DocPage } from "./doc-page.tsx";
import { FileDropPage } from "./file-drop-page.tsx";
import { DocsSidebarToggleBar } from "./docs-sidebar-toggle.tsx";
import { SheetPage } from "./sheet-page.tsx";
import { DeckPage } from "./deck-page.tsx";
import { WhiteboardPage } from "./whiteboard-page.tsx";
import { placeOfSpacesPage } from "../lib/spaces.ts";
import { type DocEditor, docListStandingOf, useOpenDocEditor } from "../lib/docEditors.ts";
import { useDocOpenedReport } from "../lib/useAnalyticsReports.ts";
import { PersonalHome } from "./personal-home.tsx";
import { SharedWithMe } from "./shared-with-me.tsx";
import { SpaceHome } from "./space-home.tsx";
import { SpaceMembersDialog } from "./space-members-dialog.tsx";
import { SpacesOverview } from "./spaces-overview.tsx";
import { SpacesStart } from "./spaces-start.tsx";
import type { DocsController } from "../lib/useDocs.ts";
import { InvitePage } from "./invite-hub.tsx";
import { MembersPage } from "./members.tsx";
import { PageHeader } from "./page-header.tsx";
import { SearchResultsPage } from "./search-results-page.tsx";
import { OpenStudioFileContext } from "../lib/studioPrivateCopy.ts";
import { studioStore, useStudioStore } from "../lib/studioStore.ts";
import { StudioPage } from "./studio/studio-page.tsx";

/**
 * The main column: the selected workspace's Members or Invite page, its Inbox,
 * Browse channels (`ChannelBrowsePage`), the doc open in Docs (`DocPage`,
 * which opens it while shown and closes it once gone), or its selected channel's page,
 * as `pages.page` says: in DMs, a quiet line
 * until a conversation is picked; in Home's Threads view, the thread
 * picked there (`ThreadsPane`, through the channel page); in the Inbox,
 * the item picked there (`InboxPane`, through the channel page); over any
 * of them, the workspace's search results (`SearchResultsPage`). Only a
 * thread opened there counts as seen: a channel's list opened from the
 * Inbox is not marked read behind the person's back, which Mark read does.
 * Without a usable account or a selected
 * workspace the window shows the onboarding canvas (`onboardingScreen`), so this column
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
  inbox,
  savedItems,
  docs,
  pages,
  slack,
  coveredBySettings,
  openSlackSettings,
  openNotificationSettings,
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
  /** The Inbox, for the item picked there and its Mark read. */
  inbox: InboxController;
  /** The saved messages, for the item picked in Later and its changes. */
  savedItems: SavedItemsController;
  /** The workspace's docs, and the one open in Docs. */
  docs: DocsController;
  pages: WorkspacePageController;
  /** The selected workspace's Slack connection: a synced channel's text box needs the person's own. */
  slack: SlackController;
  /**
   * Whether Settings covers the main column, which then stays mounted,
   * hidden: the channel is not on screen, so it is not marked read.
   */
  coveredBySettings: boolean;
  /** Opens Settings › Slack, for a synced DM's composer hint. */
  openSlackSettings?: () => void;
  /** Opens Settings › Notifications, from a channel header's Notifications menu. */
  openNotificationSettings?: () => void;
  /** Outlived workspace notices and unsent-message recovery built once in `AppShell`. */
  notices: ReactNode;
}) {
  const studioEnabled = useStudioStore((s) => s.enabled);
  const selected = findSelectedEntry(workspaces.view);
  const signedIn = hasUsableAccount(accounts.view);
  const showsWorkspace = signedIn && selected !== undefined;
  // In the Threads view and the Inbox only the picked thread is on
  // screen, once open — or a thread opened from a main-list Inbox item.
  const shownChannel = messages.view?.channel;
  const openThread = shownChannel?.thread;
  const inboxSideThread =
    pages.page === "inbox" &&
    pages.inboxPick !== null &&
    pages.inboxPick.choice.target.parentMessageId === null &&
    shownChannel?.channelId === pages.inboxPick.choice.target.channelId;
  const threadShown =
    showsWorkspace &&
    !coveredBySettings &&
    shownChannel !== null &&
    shownChannel !== undefined &&
    shownChannel.accountId === selected.accountId &&
    shownChannel.workspaceId === selected.workspace.id &&
    openThread !== null &&
    openThread !== undefined &&
    (inboxSideThread ||
      isThreadPicked(
        { channelId: shownChannel.channelId, parentMessageId: openThread.parentMessageId },
        pages.pickedThread,
      ));
  const tabbedChannel = showsWorkspace
    ? selectedChannelOf(channelsOf(channels, selected))
    : undefined;
  const docsTab = useConversationDocsTab(
    showsWorkspace ? selected : undefined,
    tabbedChannel,
    docs.workspace,
    selected === undefined || tabbedChannel === undefined
      ? undefined
      : messagesOf(messages, selected, tabbedChannel)?.reveal,
  );
  // The Docs tab is not the messages: the channel is not marked read under it.
  const messagesShown = docsTab.tab === "messages";
  useReportShownPage(
    showsWorkspace && pages.page === "channel" && !coveredBySettings && messagesShown
      ? "channel"
      : threadShown
        ? "thread"
        : "other",
  );
  const openDocKind = docs.openDocId === null ? undefined : docs.kindOf(docs.openDocId);
  // The open doc opens in its kind's editor, wherever it was opened from.
  const openDocEditor = useOpenDocEditor(
    docs.openDocId,
    openDocKind,
    docListStandingOf(docs.workspace),
  );
  useDocOpenedReport(showsWorkspace && pages.page === "docs" ? docs.openDocId : null, openDocKind);
  // A notification's click shows the channel's page, from Members too.
  useNotificationTarget(messages, pages);
  useFocusAfterSearch(pages.page);
  const openDocActionsRef = useRef({ open: docs.open, go: pages.go });
  useLayoutEffect(() => {
    openDocActionsRef.current = { open: docs.open, go: pages.go };
  });
  const openDoc = useCallback((docId: string) => {
    openDocActionsRef.current.open(docId);
    openDocActionsRef.current.go("docs");
  }, []);
  // A private copy saved from a Space document opens in Studio's files.
  const openStudioFile = useCallback((fileId: string) => {
    const { actions } = studioStore.getState();
    actions.setActiveView("files");
    void actions.openFilePreview(fileId);
    openDocActionsRef.current.go("studio");
  }, []);
  const cardSources = useBoardCardSources(
    showsWorkspace ? selected : undefined,
    channels,
    members,
    messages,
    pages,
  );
  useGuestSpacePeople(channels, showsWorkspace ? selected : undefined, docs);
  if (signedIn && selected !== undefined) {
    const accountId = selected.accountId;
    const workspaceId = selected.workspace.id;
    /** Brings a message of the channel's main list into view, once its page shows. */
    const revealInChannel = (channelId: string, messageId: string) =>
      window.zeke
        .revealThreadParent(accountId, workspaceId, channelId, messageId)
        .catch((error: unknown) => console.error("Could not show the message", error));
    const channelPage = (view: ChannelPageView) => (
      <OpenDocContext value={openDoc}>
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
          onOpenNotificationSettings={openNotificationSettings}
          notices={notices}
          view={view}
          canFind={view.kind === "channel" && !coveredBySettings && messagesShown}
          docsTab={view.kind === "channel" ? docsTab : undefined}
          creatingDoc={docs.creating}
          onNewDoc={async () => {
            // The notes' Docs tab says why not: Notes has no Docs sidebar for the notice.
            const error = await docs.createDoc(null, "doc", { showsOwnError: true });
            if (error === null) {
              pages.go("docs");
            }
            return error;
          }}
        />
      </OpenDocContext>
    );
    switch (pages.page) {
      case "search":
        return (
          <SearchResultsPage
            // Afresh for each workspace and each opening.
            key={`${accountId} ${workspaceId} ${pages.search?.opening ?? 0}`}
            entry={selected}
            channels={channels}
            members={members}
            pages={pages}
            onOpenDoc={openDoc}
            initialQuery={pages.search?.query ?? ""}
            notices={notices}
          />
        );
      case "pick-conversation":
        return (
          <QuietPage
            title="Direct messages"
            line="Pick a conversation, or start a new message."
            notices={notices}
          />
        );
      case "channel":
        return channelPage({ kind: "channel" });
      case "threads":
        return channelPage({
          kind: "threads",
          pane: {
            picked: pages.pickedThread,
            onViewIn: (thread) => {
              pages.showThreadInChannel();
              void revealInChannel(thread.channelId, thread.parentMessageId);
            },
          },
        });
      case "inbox": {
        const pick = pages.inboxPick;
        return channelPage({
          kind: "inbox",
          pane: {
            pick,
            item:
              pick === null
                ? undefined
                : inboxOf(inbox.view, selected)?.items.find(
                    (item) => item.itemKey === pick.choice.itemKey,
                  ),
            onMarkRead: (item) =>
              inbox.act(() =>
                window.zeke.markInboxItemRead(accountId, workspaceId, markReadRequestOf(item)),
              ),
            onOpenIn: (target) => {
              pages.open({
                place: target.isConversation ? "dms" : "home",
                channelId: target.channelId,
              });
              void revealInChannel(target.channelId, target.messageId);
            },
          },
        });
      }
      case "later": {
        const pick = pages.laterPick;
        return channelPage({
          kind: "later",
          pane: {
            pick,
            item:
              pick === null
                ? undefined
                : savedItemsOf(savedItems.view, selected)?.items.find(
                    (item) => item.id === pick.savedItemId,
                  ),
            lastUpdate: savedItems.lastUpdateFor(accountId, workspaceId, pick?.savedItemId),
            actionError: savedItems.actionErrorFor(accountId, workspaceId),
            onUpdate: (savedItemId, update) =>
              savedItems.updateItem(accountId, workspaceId, savedItemId, update),
            onOpenIn: (target) => {
              pages.open({
                place: target.isConversation ? "dms" : "home",
                channelId: target.channelId,
              });
              void revealInChannel(target.channelId, target.messageId);
            },
          },
        });
      }
      case "docs": {
        const people = membersOf(members, selected)?.members ?? noMembers;
        const messageable = candidatesOf(channels, selected);
        const addablePeople = peopleAddableToSpace(
          people,
          selected.workspace.role,
          messageable?.people,
        );
        const onPeopleRetry =
          selected.workspace.role === "guest" && messageable?.status === "unreachable"
            ? () => void loadCandidates(channels, selected)
            : null;
        const viewerName = accountNameOf(accounts.view, accountId);
        const shareSources = { people, channels: channelsOf(channels, selected)?.channels ?? [] };
        const page =
          docs.openDocId !== null ? (
            <OpenStudioFileContext value={studioEnabled ? openStudioFile : null}>
              <DocEditorFor
                // A doc of its own each time: the last one closes, this one opens.
                key={`${accountId} ${workspaceId} ${docs.openDocId}`}
                editor={openDocEditor}
                entry={selected}
                docs={docs}
                docId={docs.openDocId}
                notices={notices}
                shareSources={shareSources}
                cardSources={cardSources}
              />
            </OpenStudioFileContext>
          ) : docs.spacesPage?.kind === "space" ? (
            <SpaceHome
              // Afresh for each Space: its tab, sort and search start over.
              key={`${accountId} ${workspaceId} ${docs.spacesPage.spaceId}`}
              docs={docs}
              spaceId={docs.spacesPage.spaceId}
              workspaceRole={selected.workspace.role}
              viewerId={accountId}
              notices={notices}
            />
          ) : docs.spacesPage?.kind === "personal" ? (
            <PersonalHome
              key={`${accountId} ${workspaceId}`}
              entry={selected}
              docs={docs}
              viewerName={viewerName}
              shareSources={shareSources}
              notices={notices}
            />
          ) : docs.spacesPage?.kind === "shared-with-me" ? (
            <SharedWithMe key={`${accountId} ${workspaceId}`} docs={docs} notices={notices} />
          ) : docs.spacesPage?.kind === "overview" ? (
            <SpacesOverview
              docs={docs}
              viewerId={accountId}
              viewerName={viewerName}
              notices={notices}
            />
          ) : (
            <SpacesStart
              key={`${accountId} ${workspaceId}`}
              entry={selected}
              docs={docs}
              onOpenStudio={studioEnabled ? () => pages.go("studio") : null}
              notices={notices}
            />
          );
        const dropPlace = docs.openDocId === null ? placeOfSpacesPage(docs.spacesPage) : null;
        return (
          <>
            {dropPlace === null ? (
              page
            ) : (
              <FileDropPage entry={selected} place={dropPlace}>
                {page}
              </FileDropPage>
            )}
            <CreateSpaceDialog docs={docs} people={addablePeople} onPeopleRetry={onPeopleRetry} />
            <SpaceMembersDialog
              docs={docs}
              people={addablePeople}
              onPeopleRetry={onPeopleRetry}
              viewerId={accountId}
              workspaceName={selected.workspace.name}
            />
          </>
        );
      }
      case "studio":
        return studioEnabled ? (
          // Its published copies open in Docs.
          <OpenDocContext value={openDoc}>
            <StudioPage
              key={`${accountId} ${workspaceId}`}
              notices={notices}
              coveredBySettings={coveredBySettings}
            />
          </OpenDocContext>
        ) : (
          channelPage({ kind: "channel" })
        );
      case "browse-channels":
        return canBrowseChannels(selected.workspace.role) ? (
          <ChannelBrowsePage
            // Afresh for each workspace: its search and tab start over.
            key={`${accountId} ${workspaceId}`}
            entry={selected}
            channels={channels}
            messages={messages}
            pages={pages}
            notices={notices}
          />
        ) : (
          channelPage({ kind: "channel" })
        );
      case "members":
        return (
          <MembersPage
            // Afresh for each workspace: its search and role filter start over.
            key={`${accountId} ${workspaceId}`}
            entry={selected}
            members={members}
            channels={channels}
            pages={pages}
            live={live}
            unsentCounts={messages.view?.unsentCounts}
            unsentUnchecked={messages.view?.uncheckedAccounts.includes(selected.accountId) ?? false}
            notices={notices}
          />
        );
      case "invite":
        return (
          <InvitePage
            entry={selected}
            members={members}
            slack={slack}
            pages={pages}
            notices={notices}
          />
        );
    }
  }
  // No workspace to show: the onboarding canvas covers the window, unless
  // Settings is open over this column, which then stays hidden.
  return (
    <main className="flex min-w-0 flex-1 flex-col bg-background">
      <PageHeader title="Zeke" />
    </main>
  );
}

/**
 * Leaving the search results (Escape, Close, a hit) takes the focus away
 * with them; it lands on the heading of the page they covered rather than
 * nowhere, unless something there already took it (a text box, a thread).
 */
function useFocusAfterSearch(page: WorkspacePageController["page"]) {
  const lastPage = useRef(page);
  useEffect(() => {
    const leftSearch = lastPage.current === "search" && page !== "search";
    lastPage.current = page;
    const focused = document.activeElement;
    if (leftSearch && (focused === null || focused === document.body)) {
      document.querySelector<HTMLElement>('main h1[tabindex="-1"]')?.focus({ preventScroll: true });
    }
  }, [page]);
}

/**
 * A guest adds to a Space only people they share a channel with, the same
 * people they may message: read once a Space dialog opens.
 */
function useGuestSpacePeople(
  channels: ChannelsController,
  entry: AccountWorkspace | undefined,
  docs: DocsController,
) {
  const wanted =
    entry?.workspace.role === "guest" &&
    (docs.createSpaceOpen || docs.spaceMembersOf !== null) &&
    channelsOf(channels, entry) !== undefined;
  const load = useRef(() => {});
  useLayoutEffect(() => {
    load.current = () => {
      if (entry !== undefined) void loadCandidates(channels, entry);
    };
  });
  useEffect(() => {
    if (wanted) load.current();
  }, [wanted]);
}

/** A page with only a calm line under its header, for a place with nothing to show yet. */
function QuietPage({ title, line, notices }: { title: string; line: string; notices: ReactNode }) {
  return (
    <main aria-label={title} className="flex min-w-0 flex-1 flex-col bg-background">
      <PageHeader title={title} />
      <div className="flex flex-1 flex-col items-center justify-center gap-4 px-6 py-6">
        {notices}
        <p className="max-w-sm text-center text-sm text-muted-foreground">{line}</p>
      </div>
    </main>
  );
}

const noMembers: ReadonlyArray<never> = [];

/** The open doc, in the editor of its kind (`docEditors.ts`). */
function DocEditorFor({
  editor,
  entry,
  docs,
  docId,
  notices,
  shareSources,
  cardSources,
}: {
  editor: DocEditor;
  entry: AccountWorkspace;
  docs: DocsController;
  docId: string;
  notices: ReactNode;
  shareSources: DocShareSources;
  cardSources: BoardCardSources;
}) {
  switch (editor) {
    case "doc":
      return (
        <DocPage
          entry={entry}
          docs={docs}
          docId={docId}
          notices={notices}
          shareSources={shareSources}
        />
      );
    case "sheets":
      return (
        <SheetPage
          entry={entry}
          docs={docs}
          docId={docId}
          notices={notices}
          shareSources={shareSources}
        />
      );
    case "slides":
      return (
        <DeckPage
          entry={entry}
          docs={docs}
          docId={docId}
          notices={notices}
          shareSources={shareSources}
        />
      );
    case "whiteboard":
      return (
        <WhiteboardPage
          entry={entry}
          docs={docs}
          docId={docId}
          notices={notices}
          cardSources={cardSources}
          shareSources={shareSources}
        />
      );
    case "waiting":
      return (
        <main aria-label="Opening" className="flex min-w-0 flex-1 flex-col bg-background">
          <DocsSidebarToggleBar />
        </main>
      );
  }
  return editor satisfies never;
}
