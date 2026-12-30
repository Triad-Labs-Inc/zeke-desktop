import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  accountNameOf,
  hasUsableAccount,
  shownAccountOf,
  useAccounts,
} from "../lib/useAccounts.ts";
import { CustomEmojiContext } from "../lib/customEmoji.ts";
import { useCustomEmoji } from "../lib/useCustomEmoji.ts";
import { useFollowedThreads } from "../lib/useFollowedThreads.ts";
import { useDocs } from "../lib/useDocs.ts";
import { useStudioSync } from "../lib/studioStore.ts";
import { stepIntoStudioThread } from "../lib/studioThreadOpen.ts";
import { useOpenedPlace } from "../lib/useOpenedPlace.ts";
import { inboxOf, useInbox } from "../lib/useInbox.ts";
import { useSavedItems } from "../lib/useSavedItems.ts";
import { useAppearance } from "../lib/useAppearance.ts";
import { useChannels } from "../lib/useChannels.ts";
import { ComposerChoicesContext, useComposerChoices } from "../lib/useComposerChoices.ts";
import { useJoin } from "../lib/useJoin.ts";
import { useLive } from "../lib/useLive.ts";
import { useMembers } from "../lib/useMembers.ts";
import { useMessages } from "../lib/useMessages.ts";
import { useMissionControl } from "../lib/useMissionControl.ts";
import { notificationNoticeOf, useNotificationSettings } from "../lib/useNotificationSettings.ts";
import { useReleaseNotes } from "../lib/useReleaseNotes.ts";
import { useWindowOverlay } from "../lib/useWindowOverlay.ts";
import { screenPathFor, useAnalyticsReports } from "../lib/useAnalyticsReports.ts";
import { OpenSettingsContext } from "../lib/openSettings.ts";
import { useSignedOutCommentDrafts } from "../lib/useSignedOutCommentDrafts.ts";
import { useSlack } from "../lib/useSlack.ts";
import { useUnread } from "../lib/useUnread.ts";
import { usePruneQuickSwitcherRecents } from "../lib/quickSwitcherRecents.ts";
import { SidebarHiddenContext } from "../lib/sidebarHidden.ts";
import { useSidebarCollapsed } from "../lib/useSidebarCollapsed.ts";
import { useSidebarWidth } from "../lib/useSidebarWidth.ts";
import { useNarrowSidebar } from "../lib/useNarrowWindow.ts";
import { cn } from "../lib/utils.ts";
import { buildNameOf } from "../lib/updates.ts";
import { useUpdates } from "../lib/useUpdates.ts";
import { useWorkspacePage } from "../lib/useWorkspacePage.ts";
import { SlackInviteContext } from "./slack-profile.tsx";
import { canInvitePeople } from "@zeke/shared/workspacePermissions";
import { useWorkspaces } from "../lib/useWorkspaces.ts";
import { findSelectedEntry } from "../lib/workspaces.ts";
import { onboardingScreen, useFreshSignIn, useWorkspaceSetup } from "../lib/onboarding.ts";
import { HelpPage } from "./help-page.tsx";
import { HelpSidebar } from "./help-sidebar.tsx";
import { JoinDialog } from "./join.tsx";
import { AccountMenu } from "./accounts.tsx";
import { AttachmentsProvider } from "./attachments-provider.tsx";
import { CreateChannelProvider } from "./create-channel-provider.tsx";
import { MessageFilesProvider } from "./message-files-provider.tsx";
import { MainArea } from "./main-area.tsx";
import { MissionControlScene } from "./mission-control-scene.tsx";
import { MessagesNotSentButton } from "./messages-not-sent.tsx";
import { Notice } from "./notice.tsx";
import { Onboarding } from "./onboarding.tsx";
import { Rail } from "./rail.tsx";
import { SettingsPage } from "./settings-page.tsx";
import { SettingsSidebar } from "./settings-sidebar.tsx";
import {
  directoryColumnClass,
  Sidebar,
  sidebarColumnClass,
  usesDirectoryColumn,
} from "./sidebar.tsx";
import { TitleBar } from "./title-bar.tsx";
import { HiddenSidebarNotices, SidebarFoot } from "./sidebar-foot.tsx";
import { SidebarResizer } from "./sidebar-resizer.tsx";
import { ArrangingProvider } from "./arranging.tsx";
import { DocsSidebarOverlayContext, useDocsSidebarOverlay } from "./docs-sidebar-toggle.tsx";

/**
 * The window's frame: the title bar across the top, then the place rail,
 * sidebar and main area side by side, filling the rest of the window, and
 * the join dialog over them, which an invite link can open at
 * any time. "Reconnecting…", an update ready to install and "Updated to"
 * show at the sidebar column's foot (`SidebarFoot`), once, whichever
 * sidebar is above it, or above the page while the sidebar is hidden
 * (`HiddenSidebarNotices`). While
 * Settings is open, its own sidebar and page show in place of the
 * workspace's, which stay mounted and `hidden`, so an open form, the
 * message list's scroll and an open thread are as they were after Back;
 * the title bar and the rail stay.
 *
 * With no workspace to show (signing in, loading, a problem, the first
 * workspace to create, "Choose where to start" after a fresh sign-in, or
 * an invite then), the window is the onboarding canvas instead: no rail
 * and no sidebar. Settings, opened from the app's menu, still shows the
 * usual frame.
 */
const emailSupport = (topicTitle?: string) => window.zeke.contactSupport(topicTitle);

export function AppShell() {
  const accounts = useAccounts();
  const workspaces = useWorkspaces();
  usePruneQuickSwitcherRecents(accounts.view, workspaces.view);
  useSignedOutCommentDrafts(accounts.view);
  const members = useMembers();
  const channels = useChannels();
  const messages = useMessages();
  const join = useJoin();
  const live = useLive();
  const unread = useUnread();
  const threads = useFollowedThreads();
  const inbox = useInbox();
  const savedItems = useSavedItems();
  const updates = useUpdates();
  const releaseNotes = useReleaseNotes();
  const appearance = useAppearance();
  // Here, not with the scene: Mission Control may open over the loading
  // screen, and the messages that replace it must come up covered.
  const missionControlOpen = useMissionControl();
  const notificationSettings = useNotificationSettings();
  const composerChoices = useComposerChoices();
  const selectedEntry = findSelectedEntry(workspaces.view);
  // The picker names the workspace's own emoji after the workspace.
  const customEmoji = useCustomEmoji(selectedEntry?.workspace.name);
  const workspaceSidebar = useRef<HTMLElement>(null);
  const settingsSidebar = useRef<HTMLElement>(null);
  const helpSidebar = useRef<HTMLElement>(null);
  const overlay = useWindowOverlay(workspaces, workspaceSidebar);
  const { settings, help } = overlay;
  const docs = useDocs(selectedEntry);
  // Every move in the workspace closes Settings or Help, which cover its pages.
  const pages = useWorkspacePage(selectedEntry, channels, overlay.close);
  // "Invite to Zeke" on someone only in Slack: the Invite page, where
  // invite links are made, for someone who may make one.
  const canInvite = selectedEntry !== undefined && canInvitePeople(selectedEntry.workspace.role);
  const goToPageRef = useRef(pages.go);
  useLayoutEffect(() => {
    goToPageRef.current = pages.go;
  });
  const openSettingsSection = settings.open;
  const inviteFromSlack = useMemo(
    () => (canInvite ? () => goToPageRef.current("invite") : null),
    [canInvite],
  );
  const openSlackSettings = useCallback(() => openSettingsSection("slack"), [openSettingsSection]);
  const openNotificationSettings = useCallback(
    () => openSettingsSection("notifications"),
    [openSettingsSection],
  );
  // Narrowed through `settingsOpen` below, so the open section has its type.
  const settingsSection = settings.section;
  const settingsOpen = settingsSection !== undefined;
  const helpOpen = help.isOpen;
  const overlayOpen = overlay.isOpen;
  const supportBuildLabel = updates.view === undefined ? null : buildNameOf(updates.view);
  const studioScope = useMemo(
    () =>
      selectedEntry !== undefined
        ? { accountId: selectedEntry.accountId, workspaceId: selectedEntry.workspace.id }
        : null,
    [selectedEntry],
  );
  useStudioSync(studioScope, pages.page === "studio" && !overlayOpen);
  // After the sync above, which empties Studio for another workspace.
  useOpenedPlace(selectedEntry, (place) => {
    if (place.kind === "doc") {
      docs.open(place.docId);
      pages.go("docs");
    } else {
      stepIntoStudioThread(place.chatId);
      pages.go("studio");
    }
  });
  const [pastingInvite, setPastingInvite] = useState(false);
  const sidebarWidth = useSidebarWidth();
  const [sidebarCollapsed, setSidebarCollapsed] = useSidebarCollapsed();
  // In DMs and Inbox the directory manages its own horizontal padding, while
  // keeping the exact same user-resizable `sidebarWidth` across every place
  // (Home Chats & Threads, DMs, Inbox, Settings, and Help) so nothing jumps.
  const directoryColumn = !overlayOpen && usesDirectoryColumn(pages.directory);
  // Under 1,100 px the Docs sidebar leaves its column for the page bar's
  // toggle and opens over the page (F31b).
  const docsFolded =
    useNarrowSidebar() && !overlayOpen && pages.directory === "docs" && pages.page === "docs";
  const docsOverlay = useDocsSidebarOverlay(
    docsFolded,
    `${docs.openDocId} ${JSON.stringify(docs.spacesPage)} ${docs.openRequest}`,
    workspaceSidebar,
  );
  // Settings' and Help's sidebars are their only way around, so they always show.
  const sidebarHidden = docsOverlay === null ? sidebarCollapsed && !overlayOpen : !docsOverlay.open;
  const toggleSidebar = overlayOpen
    ? null
    : (docsOverlay?.toggle ?? (() => setSidebarCollapsed(!sidebarCollapsed)));
  const pasteInvite = () => setPastingInvite(true);
  const invite = join.view?.invite ?? null;
  // Once an invite is active (pasted or from a link), clear the paste-form
  // flag synchronously so it never reopens after the invite ends.
  if (pastingInvite && invite !== null) {
    setPastingInvite(false);
  }
  // Creating a workspace from the canvas keeps the canvas over it until
  // its Slack step is done or skipped; Settings/Help opening or joining an invite ends it.
  const workspaceSetup = useWorkspaceSetup(accounts.view, workspaces.view, overlayOpen, invite);
  // The Slack step reloads the connection on focus, as Settings › Slack
  // does, so coming back from the browser shows it connected.
  const slack = useSlack(settingsSection === "slack" || workspaceSetup.setup?.stage === "slack");
  const freshSignIn = useFreshSignIn(accounts.view, workspaces.view, invite, workspaceSetup.setup);
  const canvasScreen = onboardingScreen({
    accounts: accounts.view,
    workspaces: workspaces.view,
    workspacesNotice: workspaces.notice,
    hasInvite: invite !== null,
    pasting: pastingInvite,
    fresh: freshSignIn.state,
    setup: workspaceSetup.setup,
  });
  // Remember whether Settings or Help was opened from an active onboarding invite
  // so we don't pop modal JoinDialog over it (whose dismissal would discard the
  // invite), while still showing a newly arriving invite link over the overlay.
  const [prevOverlayOpen, setPrevOverlayOpen] = useState(false);
  const [inviteBehindOverlay, setInviteBehindOverlay] = useState(false);
  let hideJoinOverOverlay = inviteBehindOverlay;
  if (overlayOpen !== prevOverlayOpen) {
    hideJoinOverOverlay = overlayOpen && canvasScreen !== null && invite !== null;
    setPrevOverlayOpen(overlayOpen);
    setInviteBehindOverlay(hideJoinOverOverlay);
  } else if (hideJoinOverOverlay && invite === null) {
    hideJoinOverOverlay = false;
    setInviteBehindOverlay(false);
  }
  const onboarding = overlayOpen ? null : canvasScreen;
  useAnalyticsReports({
    accounts: accounts.view,
    workspaces: workspaces.view,
    accountId: selectedEntry?.accountId ?? workspaces.view?.activeAccountId ?? null,
    workspaceId: selectedEntry?.workspace.id ?? null,
    workspaceRole: selectedEntry?.workspace.role,
    screen: screenPathFor({
      settingsSection,
      helpTopic: helpOpen ? help.topic : undefined,
      onboarding: onboarding !== null,
      page: pages.page,
      place: pages.place,
    }),
  });
  const notificationNotice = notificationNoticeOf(
    notificationSettings,
    shownAccountOf(accounts.view, workspaces.view),
  );
  // The notices outlive what they are about ("You are no longer in …"),
  // so they show above every page and on the onboarding canvas after
  // losing the last workspace.
  const outlivedNotices = hasUsableAccount(accounts.view) ? (
    <>
      <Notice text={members.notice} />
      <Notice text={channels.notice} />
      <Notice text={messages.notice} />
      <Notice text={notificationNotice} />
      <MessagesNotSentButton messages={messages} label="See messages not sent" />
    </>
  ) : null;
  const notices = sidebarHidden ? (
    <>
      {outlivedNotices}
      <HiddenSidebarNotices
        entry={selectedEntry}
        live={live}
        updates={updates}
        pages={pages}
        docs={docs}
        // The folded Spaces sidebar's pages say it themselves.
        docsNotice={docsOverlay === null ? docs.notice : null}
      />
    </>
  ) : (
    outlivedNotices
  );
  if (onboarding !== null) {
    return (
      <Onboarding
        screen={onboarding}
        accounts={accounts}
        workspaces={workspaces}
        join={join}
        unread={unread}
        setup={workspaceSetup}
        channels={channels}
        slack={slack}
        onPastingChange={setPastingInvite}
        onLauncherDone={freshSignIn.dismiss}
        banner={outlivedNotices}
        corner={
          <AccountMenu
            accounts={accounts}
            workspaces={workspaces}
            messages={messages}
            settings={settings}
            help={help}
            updates={updates}
            appearance={appearance}
            notificationSettings={notificationSettings}
          />
        }
      />
    );
  }
  return (
    <CustomEmojiContext value={customEmoji.set}>
      <SidebarHiddenContext value={sidebarHidden}>
        <CreateChannelProvider
          entry={selectedEntry}
          channels={channels}
          pages={pages}
          slack={slack}
          fallbackFocus={() => workspaceSidebar.current}
        >
          <div className="flex h-screen flex-col overflow-hidden">
            <TitleBar
              workspaces={workspaces}
              channels={channels}
              unread={unread}
              pages={pages}
              docs={docs}
              closeSettings={overlayOpen ? overlay.close : null}
              onSearchWorkspace={pages.openSearch}
              sidebarShown={!sidebarHidden}
              onToggleSidebar={toggleSidebar}
            />
            {/* Around the sidebar and the page: a doc is dragged from either to the other. */}
            <ArrangingProvider
              entry={selectedEntry}
              docs={docs}
              live={live}
              takesFiles={pages.page === "docs" && !overlayOpen}
            >
              <div className="relative flex min-h-0 flex-1">
                <Rail
                  accounts={accounts}
                  workspaces={workspaces}
                  messages={messages}
                  pages={pages}
                  settings={settings}
                  help={help}
                  updates={updates}
                  appearance={appearance}
                  notificationSettings={notificationSettings}
                  unread={unread}
                  inboxUnread={inboxOf(inbox.view, selectedEntry)?.unreadCount ?? 0}
                  onJoinWithCode={() => {
                    if (canvasScreen !== null) {
                      overlay.close();
                    }
                    pasteInvite();
                  }}
                  onWorkspaceChosen={freshSignIn.dismiss}
                  onDocsAgain={() => docs.showSpaces(null)}
                />
                {docsOverlay?.open === true ? (
                  <div
                    aria-hidden="true"
                    data-testid="docs-sidebar-backdrop"
                    onClick={docsOverlay.close}
                    // Over the page, beside the rail's 60 px.
                    className="absolute inset-y-0 right-0 left-[60px] z-20 bg-black/10 dark:bg-black/45"
                  />
                ) : null}
                <div
                  hidden={sidebarHidden}
                  data-sidebar-column=""
                  className={cn(
                    directoryColumn ? directoryColumnClass : sidebarColumnClass,
                    docsOverlay !== null && "absolute inset-y-0 left-[60px] z-30 shadow-lg",
                  )}
                  style={{ width: sidebarWidth.width }}
                >
                  <Sidebar
                    ref={workspaceSidebar}
                    hidden={overlayOpen}
                    workspaces={workspaces}
                    channels={channels}
                    pages={pages}
                    live={live}
                    unread={unread}
                    threads={threads}
                    inbox={inbox}
                    savedItems={savedItems}
                    drafts={messages.drafts}
                    docs={docs}
                    viewerName={accountNameOf(accounts.view, selectedEntry?.accountId)}
                    notificationSettings={notificationSettings}
                  />
                  {settingsOpen ? (
                    <SettingsSidebar
                      ref={settingsSidebar}
                      section={settingsSection}
                      settings={settings}
                      accounts={accounts}
                      workspaces={workspaces}
                      updates={updates}
                    />
                  ) : null}
                  {helpOpen ? (
                    <HelpSidebar
                      ref={helpSidebar}
                      help={help}
                      workspaces={workspaces}
                      onEmailSupport={emailSupport}
                    />
                  ) : null}
                  <SidebarFoot
                    // Directory columns (DMs and Inbox) have no side padding of
                    // their own; Home's, Settings' and Help's do, which the foot's hairline runs through.
                    className={directoryColumn ? "px-2" : "-mx-2 px-2"}
                    entry={selectedEntry}
                    live={live}
                    updates={updates}
                    releaseNotes={releaseNotes}
                    drafts={messages.drafts}
                    onSeeWhatsNew={() => settings.open("updates", "release-notes")}
                    focusWhenGone={() =>
                      workspaceSidebar.current?.hidden === false
                        ? workspaceSidebar.current
                        : (settingsSidebar.current ?? helpSidebar.current)
                    }
                  />
                  {docsOverlay === null ? <SidebarResizer sidebar={sidebarWidth} /> : null}
                </div>
                <div
                  hidden={overlayOpen}
                  // Out of the tab order behind the open Docs sidebar, where it can't be seen.
                  inert={docsOverlay?.open === true}
                  className="flex min-w-0 flex-1"
                >
                  {/* Its own state, so an upload's progress renders only the message boxes. */}
                  <AttachmentsProvider>
                    {/* Its own state too, so a download's progress or the large view renders no row. */}
                    <MessageFilesProvider messagesView={messages.view}>
                      <ComposerChoicesContext value={composerChoices}>
                        <SlackInviteContext value={inviteFromSlack}>
                          <OpenSettingsContext value={settings.open}>
                            <DocsSidebarOverlayContext value={docsOverlay}>
                              <MainArea
                                accounts={accounts}
                                workspaces={workspaces}
                                members={members}
                                channels={channels}
                                messages={messages}
                                live={live}
                                unread={unread}
                                inbox={inbox}
                                savedItems={savedItems}
                                docs={docs}
                                pages={pages}
                                slack={slack}
                                coveredBySettings={overlayOpen}
                                openSlackSettings={openSlackSettings}
                                openNotificationSettings={openNotificationSettings}
                                notices={notices}
                              />
                            </DocsSidebarOverlayContext>
                          </OpenSettingsContext>
                        </SlackInviteContext>
                      </ComposerChoicesContext>
                    </MessageFilesProvider>
                  </AttachmentsProvider>
                </div>
                {settingsOpen ? (
                  <SettingsPage
                    section={settingsSection}
                    settings={settings}
                    accounts={accounts}
                    messages={messages}
                    appearance={appearance}
                    updates={updates}
                    releaseNotes={releaseNotes}
                    notificationSettings={notificationSettings}
                    unread={unread}
                    slack={slack}
                    workspaces={workspaces}
                    members={members}
                    channels={channels}
                    customEmoji={customEmoji}
                    docs={docs}
                    pages={pages}
                    live={live}
                    notices={outlivedNotices}
                  />
                ) : null}
                {helpOpen ? (
                  <HelpPage
                    help={help}
                    buildLabel={supportBuildLabel}
                    onEmailSupport={emailSupport}
                  />
                ) : null}
              </div>
            </ArrangingProvider>
            {/*
             * Suppress JoinDialog only when Settings or Help was opened over an existing
             * onboarding invite or paste card (so Back returns to it untouched).
             * A new invite link arriving while Settings/Help is open still opens here.
             */}
            {overlayOpen &&
            (hideJoinOverOverlay || (canvasScreen !== null && invite === null)) ? null : (
              <JoinDialog
                accounts={accounts}
                workspaces={workspaces}
                join={join}
                pasting={pastingInvite}
                onPastingChange={setPastingInvite}
              />
            )}
            <MissionControlScene
              open={missionControlOpen}
              entry={selectedEntry}
              unread={unread}
              threads={threads.view}
              inbox={inbox.view}
            />
          </div>
        </CreateChannelProvider>
      </SidebarHiddenContext>
    </CustomEmojiContext>
  );
}
