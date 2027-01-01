import { type DesktopBuild, desktopLinkScheme } from "@zeke/shared";
import {
  app,
  autoUpdater,
  BrowserWindow,
  ipcMain,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  Menu,
  shell,
} from "electron";
import { Cause, Effect, Layer } from "effect";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  accountsChannels,
  appearanceChannels,
  attachmentsChannels,
  channelsChannels,
  composerChoicesChannels,
  inboxChannels,
  pinsChannels,
  connectedAgentsChannels,
  connectionsChannels,
  draftsChannels,
  savedItemsChannels,
  IpcChannel,
  searchChannels,
  joinChannels,
  messageLinksChannels,
  liveChannels,
  threadsChannels,
  macOptionsChannels,
  telemetryChannels,
  membersChannels,
  messageFilesChannels,
  messagesChannels,
  notificationSettingsChannels,
  releaseNotesChannels,
  slackChannels,
  studioChannels,
  studioPublishChannels,
  studioPrivateCopyChannels,
  studioMachineLoadChannels,
  customEmojiChannels,
  docMediaChannels,
  docsChannels,
  spacesChannels,
  addedFilesChannels,
  workbookChannels,
  deckChannels,
  docFileChannels,
  whiteboardChannels,
  workspaceStorageChannels,
  messageRetentionChannels,
  unreadChannels,
  updatesChannels,
  windowLayoutChannels,
  workspacesChannels,
} from "../ipc.ts";
import { keepConnectionsToAccounts } from "./connections/connectionCleanup.ts";
import { connectionsEnabled } from "./connections/connectionsEnabled.ts";
import { ConnectionStore } from "./connections/ConnectionStore.ts";
import { nodeConnectionFiles } from "./connections/connectionVault.ts";
import { Accounts, defaultPendingSignInLifetime } from "./accounts/Accounts.ts";
import { type AccountsIpcHandlers, makeAccountsIpcHandlers } from "./accounts/accountsIpc.ts";
import { AccountStore } from "./accounts/AccountStore.ts";
import {
  electronAccountFile,
  electronAccountsListener,
  electronSystemBrowser,
  electronTokenCipher,
} from "./accounts/electronServices.ts";
import { type ServerChoice, serverAddressFor } from "./accounts/serverAddress.ts";
import { appId } from "./appIdentity.ts";
import { startAppearance } from "./appearance/electronServices.ts";
import { Attachments } from "./attachments/Attachments.ts";
import { Installation, installationFilePath } from "./attachments/installation.ts";
import {
  type AttachmentsIpcHandlers,
  makeAttachmentsIpcHandlers,
} from "./attachments/attachmentsIpc.ts";
import {
  electronAttachmentsListener,
  electronFileChooser,
} from "./attachments/electronServices.ts";
import { type AppLinks, claimAppLinks } from "./appLinks.ts";
import { installedAppMenu } from "./appMenu.ts";
import type { EditCommand } from "../editMenuIpc.ts";
import { followTakenEditCommands } from "./editMenu.ts";
import { Cache } from "./cache/Cache.ts";
import { cacheFolderName } from "./cache/cacheFiles.ts";
import { nodeChannelSelectionFile } from "./channels/ChannelSelectionFile.ts";
import { Channels } from "./channels/Channels.ts";
import { type ChannelsIpcHandlers, makeChannelsIpcHandlers } from "./channels/channelsIpc.ts";
import { electronChannelsListener } from "./channels/electronServices.ts";
import { ComposerChoices } from "./composer/ComposerChoices.ts";
import { startComposerChoices } from "./composer/electronServices.ts";
import { isAppPage, isAppSender } from "./appPage.ts";
import {
  followAppWindowFocus,
  hideAfterLeavingFullScreen,
  keepShownInFullScreen,
  hideWindow,
  ipcSenderOf,
  sendToAppWindow,
  sendToAppWindows,
  showAppWindows,
} from "./appWindows.ts";
import { imageCopyPoint } from "./imageCopy.ts";
import { startMacOptions } from "./macOptions/electronServices.ts";
import {
  followMissionControl,
  type MissionControlSetting,
} from "./macOptions/missionControlSensors.ts";
import { builtTelemetrySettings, telemetryIngestUrlFor } from "../telemetryBuild.ts";
import { thirdPartyNoticesFile } from "../thirdPartyNotices.ts";
import { zoomLevelAfter, zoomStepOf, zoomViewOf } from "../windowZoom.ts";
import {
  analyticsPlatformOf,
  electronTelemetryFacts,
  reportElectronCrashes,
  startTelemetry,
} from "./telemetry/electronServices.ts";
import { followAnalyticsConsent } from "./telemetry/consentSync.ts";
import { makeCloseAfterSaving, makeStudioEditorSaves } from "./studio/studioEditorSaves.ts";
import { makeStudioRunAnalytics } from "./telemetry/studioRunEvents.ts";
import { quitFlushTimeout, Telemetry } from "./telemetry/Telemetry.ts";
import { closeActionFor, quitsWhenLastWindowCloses } from "./macOptions/windowClosing.ts";
import { startSlidesPresenter } from "./slidesPresenter/electronServices.ts";
import { allowSlowConnections } from "./slowConnections.ts";
import { electronJoinListener } from "./invites/electronServices.ts";
import { Join } from "./invites/Join.ts";
import { type JoinIpcHandlers, makeJoinIpcHandlers } from "./invites/joinIpc.ts";
import { electronPlaceListener } from "./electronPlaceListener.ts";
import { MessageLinks } from "./messageLinks/MessageLinks.ts";
import {
  makeMessageLinksIpcHandlers,
  type MessageLinksIpcHandlers,
} from "./messageLinks/messageLinksIpc.ts";
import { electronLiveListener, followResume } from "./live/electronServices.ts";
import { Live } from "./live/Live.ts";
import { type LiveIpcHandlers, makeLiveIpcHandlers } from "./live/liveIpc.ts";
import { Docs } from "./docs/Docs.ts";
import { DocSocket } from "./docs/DocSocket.ts";
import { DocSync } from "./docs/DocSync.ts";
import { type DocsIpcHandlers, makeDocsIpcHandlers } from "./docs/docsIpc.ts";
import { WorkbookCalc } from "./docs/WorkbookCalc.ts";
import { DeckExport } from "./docs/DeckExport.ts";
import { DocExport, type DocFileIpcHandlers, makeDocFileIpcHandlers } from "./docs/DocExport.ts";
import { electronDeckExportShell } from "./docs/deckExportShell.ts";
import { type DeckIpcHandlers, makeDeckIpcHandlers } from "./docs/deckIpcHandlers.ts";
import { BoardCards } from "./docs/BoardCards.ts";
import { BoardExport } from "./docs/BoardExport.ts";
import {
  makeWhiteboardIpcHandlers,
  type WhiteboardIpcHandlers,
} from "./docs/whiteboardIpcHandlers.ts";
import { WorkbookExport } from "./docs/WorkbookExport.ts";
import { makeWorkbookIpcHandlers, type WorkbookIpcHandlers } from "./docs/workbookIpcHandlers.ts";
import { electronWorkbookSaveCopy } from "./docs/workbookSaveDialog.ts";
import { DocMedia } from "./docs/DocMedia.ts";
import { type DocMediaIpcHandlers, makeDocMediaIpcHandlers } from "./docs/docMediaIpc.ts";
import {
  electronBoardCardsListener,
  electronDocMediaShell,
  electronDocsListener,
  electronSpacesListener,
  electronDocSyncListener,
} from "./docs/electronServices.ts";
import { openNetWebSocket } from "./docs/netWebSocket.ts";
import { Spaces } from "./spaces/Spaces.ts";
import { makeSpacesIpcHandlers, type SpacesIpcHandlers } from "./spaces/spacesIpc.ts";
import { AddedFiles } from "./addedFiles/AddedFiles.ts";
import {
  type AddedFilesIpcHandlers,
  makeAddedFilesIpcHandlers,
} from "./addedFiles/addedFilesIpcHandlers.ts";
import {
  electronAddedFilesListener,
  electronAddedFilesShell,
} from "./addedFiles/electronServices.ts";
import { electronInboxListener } from "./inbox/electronServices.ts";
import { Inbox } from "./inbox/Inbox.ts";
import { type InboxIpcHandlers, makeInboxIpcHandlers } from "./inbox/inboxIpc.ts";
import {
  ConnectedAgentsCalls,
  type ConnectedAgentsIpcHandlers,
} from "./connectedAgents/connectedAgentsIpc.ts";
import {
  ConnectionsCalls,
  type ConnectionsIpcHandlers,
} from "./connections/connectionsIpcHandlers.ts";
import { connectionsLayer } from "./connections/liveConnections.ts";
import { offeredApps } from "./connections/offeredApps.ts";
import { ConnectionSuggester } from "./connections/suggestions/ConnectionSuggester.ts";
import { electronConnectionsListener } from "./connections/electronServices.ts";
import { electronPinsListener } from "./pins/electronServices.ts";
import { Pins } from "./pins/Pins.ts";
import { makePinsIpcHandlers, type PinsIpcHandlers } from "./pins/pinsIpc.ts";
import { Drafts } from "./drafts/Drafts.ts";
import { type DraftsIpcHandlers, makeDraftsIpcHandlers } from "./drafts/draftsIpc.ts";
import { electronDraftsListener } from "./drafts/electronServices.ts";
import { electronSavedItemsListener } from "./savedItems/electronServices.ts";
import { SavedItems } from "./savedItems/SavedItems.ts";
import {
  makeSavedItemsIpcHandlers,
  type SavedItemsIpcHandlers,
} from "./savedItems/savedItemsIpc.ts";
import { Search } from "./search/Search.ts";
import { makeSearchIpcHandlers, type SearchIpcHandlers } from "./search/searchIpc.ts";
import { electronFollowedThreadsListener } from "./threads/electronServices.ts";
import { FollowedThreads } from "./threads/FollowedThreads.ts";
import {
  type FollowedThreadsIpcHandlers,
  makeFollowedThreadsIpcHandlers,
} from "./threads/followedThreadsIpc.ts";
import { LiveSocket } from "./live/LiveSocket.ts";
import { electronClipboard, electronMembersListener } from "./members/electronServices.ts";
import { Members } from "./members/Members.ts";
import { makeMembersIpcHandlers, type MembersIpcHandlers } from "./members/membersIpc.ts";
import { answerFileRequest } from "./messageFiles/fileProtocol.ts";
import {
  answerMessageFileScheme,
  declareMessageFileScheme,
  electronDownloadsFolder,
  electronMessageFilesListener,
} from "./messageFiles/electronServices.ts";
import { MessageFiles } from "./messageFiles/MessageFiles.ts";
import { SlackPictures } from "./slackPictures/SlackPictures.ts";
import { LinkPreviewPictures } from "./linkPreviewPictures/LinkPreviewPictures.ts";
import { DocMediaPictures } from "./docMediaPictures/DocMediaPictures.ts";
import { WorkspaceIconPictures } from "./workspaceIcons/WorkspaceIconPictures.ts";
import { CustomEmoji } from "./customEmoji/CustomEmoji.ts";
import {
  type CustomEmojiIpcHandlers,
  makeCustomEmojiIpcHandlers,
} from "./customEmoji/customEmojiIpc.ts";
import { electronCustomEmojiListener } from "./customEmoji/electronServices.ts";
import {
  makeMessageRetentionIpcHandlers,
  type MessageRetentionIpcHandlers,
} from "./messageRetention/messageRetentionIpc.ts";
import { WorkspaceStorage } from "./workspaceStorage/WorkspaceStorage.ts";
import {
  makeWorkspaceStorageIpcHandlers,
  type WorkspaceStorageIpcHandlers,
} from "./workspaceStorage/workspaceStorageIpc.ts";
import { electronWorkspaceStorageListener } from "./workspaceStorage/electronServices.ts";
import {
  makeMessageFilesIpcHandlers,
  type MessageFilesIpcHandlers,
} from "./messageFiles/messageFilesIpc.ts";
import { electronMessagesListener } from "./messages/electronServices.ts";
import { Messages } from "./messages/Messages.ts";
import { makeMessagesIpcHandlers, type MessagesIpcHandlers } from "./messages/messagesIpc.ts";
import { electronNotificationSettingsListener } from "./notificationSettings/electronServices.ts";
import { NotificationSettings } from "./notificationSettings/NotificationSettings.ts";
import {
  makeNotificationSettingsIpcHandlers,
  type NotificationSettingsIpcHandlers,
} from "./notificationSettings/notificationSettingsIpc.ts";
import { electronNotifier } from "./notifications/electronServices.ts";
import { Notifications } from "./notifications/Notifications.ts";
import { ServerApi } from "./ServerApi.ts";
import {
  startStudioBootstrap,
  type StudioBootstrap,
  studioDirectoriesLayer,
  studioServiceLayer,
} from "./studio/electronServices.ts";
import { boardPreviewPageName } from "../studioBoardPreviewPage.ts";
import { makeElectronSheetsWorkerFactory } from "./studio/electronRunner.ts";
import { Studio } from "./studio/Studio.ts";
import { makeStudioIpcHandlers, type StudioIpcHandlers } from "./studio/studioIpcHandlers.ts";
import { electronStudioFileShell } from "./studio/electronStudioFileShell.ts";
import { RunnerSupervisor } from "./studio/RunnerSupervisor.ts";
import { StudioStore } from "./studio/store/StudioStore.ts";
import { StudioPublish } from "./studio/studioPublish.ts";
import {
  makeStudioPublishIpcHandlers,
  type StudioPublishIpcHandlers,
} from "./studio/studioPublishIpcHandlers.ts";
import {
  makeStudioMachineLoadIpcHandlers,
  type StudioMachineLoadIpcHandlers,
} from "./studio/studioMachineLoadIpcHandlers.ts";
import { StudioPrivateCopy } from "./studio/studioPrivateCopy.ts";
import {
  makeStudioPrivateCopyIpcHandlers,
  type StudioPrivateCopyIpcHandlers,
} from "./studio/studioPrivateCopyIpcHandlers.ts";
import { electronSlackListener } from "./slack/electronServices.ts";
import { Slack } from "./slack/Slack.ts";
import { makeSlackIpcHandlers, type SlackIpcHandlers } from "./slack/slackIpc.ts";
import { electronUnreadListener } from "./unread/electronServices.ts";
import { SlackReads } from "./unread/slackReads.ts";
import { Unread } from "./unread/Unread.ts";
import { makeUnreadIpcHandlers, type UnreadIpcHandlers } from "./unread/unreadIpc.ts";
import { startUpdates } from "./updates/electronServices.ts";
import { windowFrameFor } from "./windowFrame.ts";
import { startWindowLayout, type WindowLayoutStarted } from "./windowLayout/electronServices.ts";
import { electronWorkspacesListener } from "./workspaces/electronServices.ts";
import { nodeSelectionFile } from "./workspaces/SelectionFile.ts";
import { Workspaces } from "./workspaces/Workspaces.ts";
import {
  makeWorkspacesIpcHandlers,
  type WorkspacesIpcHandlers,
} from "./workspaces/workspacesIpc.ts";

const rendererFile = path.join(import.meta.dirname, "../renderer/index.html");

/** The page the window loads: the dev server in development, else the packaged file. */
const appPageUrl = () => {
  const devServerUrl = process.env["ELECTRON_RENDERER_URL"];
  return !app.isPackaged && devServerUrl !== undefined
    ? devServerUrl
    : pathToFileURL(rendererFile).href;
};

/** A page of its own beside the app's. */
const pageUrlBesideApp = (name: string) => {
  const devServerUrl = process.env["ELECTRON_RENDERER_URL"];
  return !app.isPackaged && devServerUrl !== undefined
    ? new URL(name, devServerUrl).href
    : pathToFileURL(path.join(import.meta.dirname, "../renderer", name)).href;
};

/** Presenter view's page: see `slidesPresenter/electronServices.ts`. */
const presentPageUrl = () => pageUrlBesideApp("present.html");

const onMac = process.platform === "darwin";

/**
 * Whether a quit has been confirmed and is tearing down the app.
 * Set ONLY after `ShutdownCoordinator` confirmation passes (never stuck `true`
 * if the user cancels a quit while Studio runs are active).
 */
let quitting = false;

/**
 * Whether an update's install is closing the windows. The install
 * (`updater.install`, electron-updater's `quitAndInstall`) ends in
 * Electron's `autoUpdater.quitAndInstall()`, which closes every window
 * itself and quits only once they have all closed, without emitting
 * `before-quit` first: a window that only hid would stop the install. It
 * emits `before-quit-for-update` instead, before closing them. (When
 * Squirrel.Mac has nothing staged yet, electron-updater waits for it,
 * then takes the same path.) Set back when a new window is built after
 * an install that failed once the windows had closed.
 */
let installingUpdate = false;

/** A window that closes saves its Studio editors first; a quit or an install did before it closes them. */
const saveStudioEditorsIn = makeStudioEditorSaves(ipcMain, (url) => isAppPage(url, appPageUrl()));

/**
 * Builds the app's window. `isKeepRunningOn` is "Keep Zeke running when the
 * window is closed", asked at each close, so the switch applies at once.
 * It opens where it was last, or filling the screen the first time
 * (`windowLayout/windowBounds.ts`), and remembers where it goes. On macOS
 * its page hears when Mission Control opens over it, while
 * `missionControlScene` is on. `fontPageArgument` tells the page the font chosen by then.
 */
const createWindow = (
  isKeepRunningOn: () => boolean,
  hasActiveStudioRuns: () => boolean,
  windowLayout: Pick<WindowLayoutStarted, "windowOptions" | "follow">,
  missionControlScene: MissionControlSetting,
  fontPageArgument: () => string,
) =>
  Effect.sync(() => {
    // macOS hides its title bar and tells the page; elsewhere this adds nothing.
    const frame = windowFrameFor(process.platform);
    // Where it was last, or filling the screen the first time, and its minimum size.
    const layout = windowLayout.windowOptions();
    const mainWindow = new BrowserWindow({
      ...layout.sizeAndPlace,
      title: "Zeke",
      // Hidden until the page has painted, so the empty white window never flashes.
      show: false,
      ...frame.windowOptions,
      webPreferences: {
        preload: path.join(import.meta.dirname, "../preload/index.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        ...frame.webPreferences,
        additionalArguments: [
          ...(frame.webPreferences.additionalArguments ?? []),
          layout.pageArgument,
          fontPageArgument(),
        ],
      },
    });
    windowLayout.follow(mainWindow);
    if (onMac) {
      followMissionControl(mainWindow, missionControlScene, (open) => {
        if (!mainWindow.isDestroyed()) {
          sendToAppWindow(mainWindow, appPageUrl(), IpcChannel.missionControlChanged, open);
        }
      });
    }

    mainWindow.once("ready-to-show", () => mainWindow.show());

    // macOS hides the traffic lights in full screen, and the page then closes
    // the strip it leaves for them (`renderer/lib/titleBar.ts`). The page
    // cannot see it by itself: `display-mode: fullscreen` does not match here.
    mainWindow.on("enter-full-screen", () => {
      sendToAppWindow(mainWindow, appPageUrl(), IpcChannel.fullScreenChanged, true);
      keepShownInFullScreen(mainWindow);
    });
    mainWindow.on("leave-full-screen", () => {
      sendToAppWindow(mainWindow, appPageUrl(), IpcChannel.fullScreenChanged, false);
      // A close in full screen leaves it first; see `hideWindow`.
      hideAfterLeavingFullScreen(mainWindow);
    });

    // The window shows only our own page: no pop-ups, no navigating away.
    mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    mainWindow.webContents.on("will-navigate", (event) => event.preventDefault());

    // On macOS with "keep running" on, a close hides the window, so the
    // same page, with its live view and whatever the person typed, shows
    // again from the Dock. A quit or an update's install always closes it
    // (see `windowClosing.ts`); the page keeps running while hidden.
    const mayCloseNow = makeCloseAfterSaving(
      () => saveStudioEditorsIn([mainWindow.webContents]),
      () => {
        if (!mainWindow.isDestroyed()) mainWindow.close();
      },
    );
    mainWindow.on("close", (event) => {
      const action = closeActionFor({
        onMac,
        keepRunning: isKeepRunningOn(),
        hasActiveRuns: hasActiveStudioRuns(),
        quitting,
        installingUpdate,
      });
      if (action === "hide") {
        event.preventDefault();
        hideWindow(mainWindow);
      } else if (!quitting && !installingUpdate && !mayCloseNow()) {
        event.preventDefault();
      }
    });

    void mainWindow.loadURL(appPageUrl());
  });

/**
 * The menu's Settings…: brings the window to the front, also a hidden
 * one, and tells it to open Settings at General. With no window open
 * there is nothing to show it in.
 */
const openSettingsFromMenu = () => {
  Effect.runSync(showAppWindows(appPageUrl()));
  Effect.runSync(sendToAppWindows(appPageUrl(), IpcChannel.openSettings, "general"));
};

/**
 * The menu's Check for Updates…: brings the window to the front, opens
 * Settings at Updates, where the check shows how it goes, and starts it
 * (`checkNow`). The check starts even with no window open.
 */
const checkForUpdatesFromMenu = (checkNow: () => void) => () => {
  Effect.runSync(showAppWindows(appPageUrl()));
  Effect.runSync(sendToAppWindows(appPageUrl(), IpcChannel.openSettings, "updates"));
  checkNow();
};

const servicesLayer = (
  build: DesktopBuild,
  { address: serverAddress, problem, storageFolder }: ServerChoice,
  studioBootstrap: StudioBootstrap,
  telemetry: Telemetry["Service"],
) => {
  // Each server's sign-ins and selection are kept apart; see `serverAddress.ts`.
  const storage = path.join(app.getPath("userData"), storageFolder);
  const server = ServerApi.layer({
    serverAddress,
    scheme: desktopLinkScheme[build],
    fetch: globalThis.fetch,
  });
  // Kept per server like the sign-ins, and per account inside (`Cache.ts`).
  const cache = Cache.layer({ folder: path.join(storage, cacheFolderName) });
  const accounts = Accounts.layer({
    build,
    serverAddress,
    serverProblem: problem,
    pendingSignInLifetime: defaultPendingSignInLifetime,
  }).pipe(
    Layer.provide([
      AccountStore.layer.pipe(
        Layer.provide([
          electronTokenCipher,
          electronAccountFile(path.join(storage, "accounts.json")),
        ]),
      ),
      server,
      electronSystemBrowser,
      electronAccountsListener(appPageUrl()),
    ]),
    Layer.provideMerge(cache),
  );
  // Per server and per account, like the sign-ins to Zeke they belong to.
  const connectionsFolder = path.join(storage, "connections");
  const connections = ConnectionStore.layer.pipe(
    Layer.provide([electronTokenCipher, nodeConnectionFiles(connectionsFolder)]),
  );
  const workspaces = Workspaces.layer.pipe(
    Layer.provide([
      server,
      nodeSelectionFile(path.join(storage, "workspace-selection.json")),
      electronWorkspacesListener(appPageUrl()),
    ]),
  );
  const members = Members.layer({ build }).pipe(
    Layer.provide([server, electronMembersListener(appPageUrl()), electronClipboard]),
  );
  const slack = Slack.layer({ build }).pipe(
    Layer.provide([server, electronSystemBrowser, electronSlackListener(appPageUrl())]),
  );
  const customEmoji = CustomEmoji.layer.pipe(
    Layer.provide([server, electronCustomEmojiListener(appPageUrl())]),
  );
  const workspaceStorage = WorkspaceStorage.layer.pipe(
    Layer.provide([server, electronSystemBrowser, electronWorkspaceStorageListener(appPageUrl())]),
  );
  const channels = Channels.layer.pipe(
    Layer.provide([
      server,
      nodeChannelSelectionFile(path.join(storage, "channel-selection.json")),
      electronChannelsListener(appPageUrl()),
    ]),
  );
  const messages = Messages.layer.pipe(
    Layer.provide([server, electronSystemBrowser, electronMessagesListener(appPageUrl())]),
  );
  const attachments = Attachments.layer.pipe(
    Layer.provide([
      server,
      electronAttachmentsListener(appPageUrl()),
      electronFileChooser,
      // Per server, as the accounts are: each server gets an id of its own.
      Installation.layerFromFile(installationFilePath(app.getPath("userData"), storageFolder)),
    ]),
  );
  const messageFiles = MessageFiles.layer.pipe(
    Layer.provide([server, electronMessageFilesListener(appPageUrl()), electronDownloadsFolder]),
  );
  const slackPictures = SlackPictures.layer.pipe(Layer.provide(server));
  const linkPreviewPictures = LinkPreviewPictures.layer.pipe(Layer.provide(server));
  const docMediaPictures = DocMediaPictures.layer.pipe(Layer.provide(server));
  const workspaceIconPictures = WorkspaceIconPictures.layer.pipe(Layer.provide(server));
  const join = Join.layer.pipe(Layer.provide([server, electronJoinListener(appPageUrl())]));
  const unread = Unread.layer.pipe(Layer.provide([server, electronUnreadListener(appPageUrl())]));
  const notificationSettings = NotificationSettings.layer.pipe(
    Layer.provide([server, electronNotificationSettingsListener(appPageUrl())]),
  );
  const analyticsConsent = Layer.effectDiscard(followAnalyticsConsent).pipe(
    Layer.provide([server, Layer.succeed(Telemetry, telemetry)]),
  );
  const notifications = Notifications.layer.pipe(
    Layer.provide([server, electronNotifier(appPageUrl())]),
  );
  const live = Live.layer({ serverAddress }).pipe(
    Layer.provide([server, LiveSocket.layer, electronLiveListener(appPageUrl())]),
  );
  const slackReads = SlackReads.layer.pipe(Layer.provide(server));
  const messageLinks = MessageLinks.layer({ serverAddress }).pipe(
    Layer.provide([electronClipboard, electronPlaceListener(appPageUrl())]),
  );
  // On top of `Live`, whose notices keep the Threads view and the Inbox live.
  const followedThreads = FollowedThreads.layer.pipe(
    Layer.provide([server, electronFollowedThreadsListener(appPageUrl())]),
  );
  const inbox = Inbox.layer.pipe(Layer.provide([server, electronInboxListener(appPageUrl())]));
  const search = Search.layer.pipe(Layer.provide(server));
  const connectedAgents = ConnectedAgentsCalls.layer.pipe(Layer.provide(server));
  const studioDirectories = studioDirectoriesLayer({ build, storageFolder, storageRoot: storage });
  // Studio and Settings share this one.
  const connectedApps = connectionsLayer({
    isEnabled: connectionsEnabled && studioBootstrap.enabled,
    directory: offeredApps(build, process.env),
    remote: { version: app.getVersion(), clientMetadataUrl: null },
    folder: connectionsFolder,
    agentSetups: { home: homedir(), environment: process.env },
  }).pipe(
    Layer.provide([
      studioDirectories,
      Layer.succeed(StudioStore, studioBootstrap.store),
      Layer.succeed(RunnerSupervisor, studioBootstrap.supervisor),
      electronStudioFileShell,
      electronSystemBrowser,
    ]),
  );
  const connectionsCalls = ConnectionsCalls.layer.pipe(
    Layer.provide([
      connectedApps,
      ConnectionSuggester.layer.pipe(
        Layer.provide([
          connectedApps,
          studioDirectories,
          Layer.succeed(StudioStore, studioBootstrap.store),
        ]),
      ),
      electronConnectionsListener(appPageUrl()),
    ]),
  );
  // On top of `Live`, whose `PinsChanged` and `SavedItemsChanged` keep them live.
  const pins = Pins.layer.pipe(Layer.provide([server, electronPinsListener(appPageUrl())]));
  const drafts = Drafts.layer.pipe(Layer.provide([server, electronDraftsListener(appPageUrl())]));
  const savedItems = SavedItems.layer.pipe(
    Layer.provide([server, inbox, electronSavedItemsListener(appPageUrl())]),
  );
  // The open doc's sync, over Electron's `net.WebSocket` (main process
  // only, after `app.whenReady()`), and the docs list on top of it and of
  // `Live`, whose `DocsChanged` notices keep the list live.
  const docSync = DocSync.layer({ serverAddress }).pipe(
    Layer.provide([
      server,
      // A rescue copy keeps the pictures held here (`rescuePictures.ts`).
      docMediaPictures,
      DocSocket.layerWith(openNetWebSocket),
      electronDocSyncListener(appPageUrl()),
    ]),
  );
  const docs = Docs.layer.pipe(
    Layer.provide([server, electronDocsListener(appPageUrl())]),
    Layer.provideMerge(docSync),
  );
  // The Spaces and their homes, kept live by `Live`'s `SpacesChanged`.
  const spaces = Spaces.layer.pipe(Layer.provide([server, electronSpacesListener(appPageUrl())]));
  const docMedia = DocMedia.layer.pipe(Layer.provide([server, electronDocMediaShell]));
  // A Space workbook's calculation, in a utility process of its own, as Studio Sheets' is.
  const workbookLayers = WorkbookExport.layer(electronWorkbookSaveCopy).pipe(
    Layer.provideMerge(
      WorkbookCalc.layer(
        makeElectronSheetsWorkerFactory(path.join(import.meta.dirname, "studioSheetsWorker.js")),
      ),
    ),
  );
  // Files of the person's computer made into documents of a Space.
  const addedFiles = AddedFiles.layer.pipe(
    Layer.provide([
      server,
      docs,
      docMedia,
      workbookLayers,
      electronAddedFilesListener(appPageUrl()),
      electronAddedFilesShell,
    ]),
  );
  // On top of `Live`, whose notices say when a card's message changed.
  const boardCards = BoardCards.layer({ serverAddress }).pipe(
    Layer.provide([server, electronBoardCardsListener(appPageUrl()), docs]),
    Layer.provideMerge(workbookLayers),
  );
  const boardExport = BoardExport.layer(electronWorkbookSaveCopy);
  // A Space deck's export and its pictures for presenter view, read with the account's token.
  const deckExport = DeckExport.layer(electronDeckExportShell);
  const docExport = DocExport.layer(electronWorkbookSaveCopy);
  const studio = studioServiceLayer({
    directories: studioDirectories,
    storageRoot: storage,
    serverAddress,
    appPageUrl: appPageUrl(),
    boardPreviewPageUrl: pageUrlBesideApp(boardPreviewPageName),
    bootstrap: studioBootstrap,
  }).pipe(Layer.provide([server, connectedApps]));
  // Publishing a Studio document into a Space: Studio's file and store, the
  // account's session, and the docs and Spaces lists it refreshes.
  const studioPublish = StudioPublish.layer.pipe(
    Layer.provide([
      server,
      Layer.succeed(StudioStore, studioBootstrap.store),
      studio,
      docs,
      spaces,
    ]),
  );
  return Layer.mergeAll(
    followedThreads,
    inbox,
    search,
    connectedAgents,
    connectionsCalls,
    pins,
    savedItems,
    drafts,
    docs,
    spaces,
    docMedia,
    addedFiles,
    boardCards,
    boardExport,
    deckExport,
    docExport,
    studio,
    studioPublish,
    // A private copy of a Space document goes into Studio's library alone;
    // the server is asked only for the images it names.
    StudioPrivateCopy.layer.pipe(
      Layer.provide([server, Layer.succeed(StudioStore, studioBootstrap.store), studio]),
    ),
  ).pipe(
    Layer.provideMerge(Layer.mergeAll(live, slackReads, messageLinks)),
    Layer.provideMerge(
      notifications.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            members,
            slack,
            customEmoji,
            workspaceStorage,
            Layer.mergeAll(
              attachments,
              messageFiles,
              slackPictures,
              linkPreviewPictures,
              workspaceIconPictures,
              docMediaPictures,
            ).pipe(
              Layer.provideMerge(
                messages.pipe(Layer.provideMerge(unread), Layer.provideMerge(channels)),
              ),
            ),
            join,
            notificationSettings,
            analyticsConsent,
            Layer.effectDiscard(keepConnectionsToAccounts),
          ).pipe(
            Layer.provideMerge(
              workspaces.pipe(Layer.provideMerge(accounts), Layer.provideMerge(connections)),
            ),
          ),
        ),
      ),
    ),
  );
};

/** Refuses a window call that is not from our own page in our own window's main frame; see `isAppSender`. */
const refuseOtherSenders = (event: IpcMainInvokeEvent | IpcMainEvent) => {
  if (!isAppSender(ipcSenderOf(event), appPageUrl())) {
    throw new Error("These calls are answered only for the app's window.");
  }
};

/**
 * Answers the window's calls on `channels` with `handlers`, once they are
 * ready, and only for our own page in our own window's main frame.
 */
const answerWindowCalls = <Channel extends string>(
  channels: ReadonlyArray<Channel>,
  handlers: Promise<Record<Channel, (input: unknown) => Effect.Effect<unknown>>>,
) => {
  for (const channel of channels) {
    ipcMain.handle(channel, async (event, input: unknown) => {
      refuseOtherSenders(event);
      const ready = await handlers;
      return Effect.runPromise(ready[channel](input));
    });
  }
};

/**
 * Takes the window's messages on `channel` (sent with `ipcRenderer.send`,
 * so the window never waits on main) with `handler`, once it is ready, and
 * only from our own page in our own window's main frame: one from anywhere
 * else is dropped quietly, as there is no answer to refuse.
 */
const answerWindowSends = (
  channel: string,
  handler: Promise<(input: unknown) => Effect.Effect<void>>,
) => {
  ipcMain.on(channel, (event, input: unknown) => {
    if (!isAppSender(ipcSenderOf(event), appPageUrl())) {
      return;
    }
    void handler.then((ready) => Effect.runFork(ready(input)));
  });
};

/** Everything that runs once the app is ready. */
const runApp = (
  build: DesktopBuild,
  serverChoice: ServerChoice,
  appLinks: AppLinks,
  telemetry: Telemetry["Service"],
) =>
  Effect.gen(function* () {
    // The window comes first: building the accounts decrypts the saved
    // tokens, which on macOS can wait for a Keychain prompt. Until they are
    // ready, the window's account and workspace calls wait (it shows no
    // accounts yet).
    const accountsHandlers = Promise.withResolvers<AccountsIpcHandlers>();
    const workspacesHandlers = Promise.withResolvers<WorkspacesIpcHandlers>();
    const membersHandlers = Promise.withResolvers<MembersIpcHandlers>();
    const slackHandlers = Promise.withResolvers<SlackIpcHandlers>();
    const customEmojiHandlers = Promise.withResolvers<CustomEmojiIpcHandlers>();
    const workspaceStorageHandlers = Promise.withResolvers<WorkspaceStorageIpcHandlers>();
    const messageRetentionHandlers = Promise.withResolvers<MessageRetentionIpcHandlers>();
    const channelsHandlers = Promise.withResolvers<ChannelsIpcHandlers>();
    const messagesHandlers = Promise.withResolvers<MessagesIpcHandlers>();
    const attachmentsHandlers = Promise.withResolvers<AttachmentsIpcHandlers>();
    const messageFilesHandlers = Promise.withResolvers<MessageFilesIpcHandlers>();
    // The window's pictures of message files (`messageFiles/fileProtocol.ts`):
    // answered from here on, each waiting, like the calls, for the services.
    const answerPicture = Promise.withResolvers<(request: Request) => Promise<Response>>();
    answerMessageFileScheme(async (request) => (await answerPicture.promise)(request));
    const liveHandlers = Promise.withResolvers<LiveIpcHandlers>();
    const unreadHandlers = Promise.withResolvers<UnreadIpcHandlers>();
    const notificationSettingsHandlers = Promise.withResolvers<NotificationSettingsIpcHandlers>();
    const joinHandlers = Promise.withResolvers<JoinIpcHandlers>();
    const messageLinksHandlers = Promise.withResolvers<MessageLinksIpcHandlers>();
    const followedThreadsHandlers = Promise.withResolvers<FollowedThreadsIpcHandlers>();
    const inboxHandlers = Promise.withResolvers<InboxIpcHandlers>();
    const searchHandlers = Promise.withResolvers<SearchIpcHandlers>();
    const connectedAgentsHandlers = Promise.withResolvers<ConnectedAgentsIpcHandlers>();
    const connectionsHandlers = Promise.withResolvers<ConnectionsIpcHandlers>();
    const pinsHandlers = Promise.withResolvers<PinsIpcHandlers>();
    const savedItemsHandlers = Promise.withResolvers<SavedItemsIpcHandlers>();
    const draftsHandlers = Promise.withResolvers<DraftsIpcHandlers>();
    const docsHandlers = Promise.withResolvers<DocsIpcHandlers>();
    const spacesHandlers = Promise.withResolvers<SpacesIpcHandlers>();
    const addedFilesHandlers = Promise.withResolvers<AddedFilesIpcHandlers>();
    const docMediaHandlers = Promise.withResolvers<DocMediaIpcHandlers>();
    const workbookHandlers = Promise.withResolvers<WorkbookIpcHandlers>();
    const deckHandlers = Promise.withResolvers<DeckIpcHandlers>();
    const docFileHandlers = Promise.withResolvers<DocFileIpcHandlers>();
    const whiteboardHandlers = Promise.withResolvers<WhiteboardIpcHandlers>();
    const studioHandlers = Promise.withResolvers<StudioIpcHandlers>();
    const studioPublishHandlers = Promise.withResolvers<StudioPublishIpcHandlers>();
    const studioPrivateCopyHandlers = Promise.withResolvers<StudioPrivateCopyIpcHandlers>();
    const studioMachineLoadHandlers = Promise.withResolvers<StudioMachineLoadIpcHandlers>();
    // The window's doc edits come by `send`, not `invoke` (typing never
    // waits on main). Until the services are ready no doc is open, so
    // nothing is lost.
    answerWindowSends(
      IpcChannel.sendDocUpdate,
      docsHandlers.promise.then((handlers) => handlers[IpcChannel.sendDocUpdate]),
    );
    answerWindowSends(
      IpcChannel.sendDocCursor,
      docsHandlers.promise.then((handlers) => handlers[IpcChannel.sendDocCursor]),
    );

    // Not through `answerWindowCalls`: the answer is about the window that
    // asks, which only the event names.
    ipcMain.handle(IpcChannel.getFullScreen, (event) => {
      refuseOtherSenders(event);
      return BrowserWindow.fromWebContents(event.sender)?.isFullScreen() ?? false;
    });
    // The zoom is the asking window's own too.
    ipcMain.handle(IpcChannel.getZoom, (event) => {
      refuseOtherSenders(event);
      return zoomViewOf(event.sender.getZoomLevel());
    });
    ipcMain.handle(IpcChannel.changeZoom, (event, input: unknown) => {
      refuseOtherSenders(event);
      const step = zoomStepOf(input);
      const level = event.sender.getZoomLevel();
      if (step === null) {
        return zoomViewOf(level);
      }
      const next = zoomLevelAfter(level, step);
      event.sender.setZoomLevel(next);
      return zoomViewOf(next);
    });
    // Not through `answerWindowCalls` either: it copies from the page that asks.
    ipcMain.handle(IpcChannel.copyImageAt, (event, input: unknown) => {
      refuseOtherSenders(event);
      const point = imageCopyPoint(input, event.sender.getZoomFactor());
      if (point === null) {
        return false;
      }
      event.sender.copyImageAt(point.x, point.y);
      return true;
    });
    answerWindowCalls(accountsChannels, accountsHandlers.promise);
    answerWindowCalls(workspacesChannels, workspacesHandlers.promise);
    answerWindowCalls(membersChannels, membersHandlers.promise);
    answerWindowCalls(slackChannels, slackHandlers.promise);
    answerWindowCalls(customEmojiChannels, customEmojiHandlers.promise);
    answerWindowCalls(workspaceStorageChannels, workspaceStorageHandlers.promise);
    answerWindowCalls(messageRetentionChannels, messageRetentionHandlers.promise);
    answerWindowCalls(channelsChannels, channelsHandlers.promise);
    answerWindowCalls(messagesChannels, messagesHandlers.promise);
    answerWindowCalls(attachmentsChannels, attachmentsHandlers.promise);
    answerWindowCalls(messageFilesChannels, messageFilesHandlers.promise);
    answerWindowCalls(liveChannels, liveHandlers.promise);
    answerWindowCalls(unreadChannels, unreadHandlers.promise);
    answerWindowCalls(notificationSettingsChannels, notificationSettingsHandlers.promise);
    answerWindowCalls(joinChannels, joinHandlers.promise);
    answerWindowCalls(messageLinksChannels, messageLinksHandlers.promise);
    answerWindowCalls(threadsChannels, followedThreadsHandlers.promise);
    answerWindowCalls(inboxChannels, inboxHandlers.promise);
    answerWindowCalls(searchChannels, searchHandlers.promise);
    answerWindowCalls(connectedAgentsChannels, connectedAgentsHandlers.promise);
    answerWindowCalls(connectionsChannels, connectionsHandlers.promise);
    answerWindowCalls(pinsChannels, pinsHandlers.promise);
    answerWindowCalls(savedItemsChannels, savedItemsHandlers.promise);
    answerWindowCalls(draftsChannels, draftsHandlers.promise);
    answerWindowCalls(docsChannels, docsHandlers.promise);
    answerWindowCalls(spacesChannels, spacesHandlers.promise);
    answerWindowCalls(addedFilesChannels, addedFilesHandlers.promise);
    answerWindowCalls(docMediaChannels, docMediaHandlers.promise);
    answerWindowCalls(workbookChannels, workbookHandlers.promise);
    answerWindowCalls(deckChannels, deckHandlers.promise);
    answerWindowCalls(docFileChannels, docFileHandlers.promise);
    answerWindowCalls(whiteboardChannels, whiteboardHandlers.promise);
    answerWindowCalls(studioChannels, studioHandlers.promise);
    answerWindowCalls(studioPublishChannels, studioPublishHandlers.promise);
    answerWindowCalls(studioPrivateCopyChannels, studioPrivateCopyHandlers.promise);
    answerWindowCalls(studioMachineLoadChannels, studioMachineLoadHandlers.promise);

    // Apart from the services below, so it never waits for a Keychain prompt.
    // Its settings, like the theme below, belong to the computer. The
    // accounts and the theme are files only an earlier run writes, read
    // before anything here can write them.
    const userData = app.getPath("userData");
    reportElectronCrashes(telemetry, () => quitting);
    yield* telemetry.capture("app_opened", { cold_start: true });
    const studioBootstrap = yield* startStudioBootstrap({
      storageRoot: path.join(userData, serverChoice.storageFolder),
      runnerScriptPath: path.join(import.meta.dirname, "runner.js"),
      onQuittingChanged: (next) => {
        quitting = next;
      },
      onResetInstallingUpdate: () => {
        installingUpdate = false;
      },
      flushTelemetry: () => Effect.runPromise(telemetry.flush(quitFlushTimeout)),
      saveStudioEditors: () =>
        saveStudioEditorsIn(BrowserWindow.getAllWindows().map((window) => window.webContents)),
    });
    const hasActiveStudioRuns = studioBootstrap.hasActiveRuns;
    // Which harness ran Studio's runs, for how long and how they ended:
    // never a prompt, an answer, a path or an error's text.
    const studioRunAnalytics = makeStudioRunAnalytics();
    const stopStudioRunAnalytics = studioBootstrap.supervisor.subscribe((event) => {
      const analytics = studioRunAnalytics(event);
      if (analytics !== null) {
        Effect.runFork(telemetry.capture(analytics.event, analytics.properties));
      }
    });
    yield* Effect.addFinalizer(() => Effect.sync(stopStudioRunAnalytics));

    const updates = yield* startUpdates(
      build,
      appPageUrl(),
      {
        settingsFile: path.join(userData, "updates.json"),
        earlierRunFiles: [
          path.join(userData, serverChoice.storageFolder, "accounts.json"),
          path.join(userData, "appearance.json"),
          path.join(userData, "mac-options.json"),
        ],
      },
      studioBootstrap.updateInstallHooks,
    );
    // Ready at once, unlike the handlers above, which wait for the accounts.
    answerWindowCalls(updatesChannels, Promise.resolve(updates.handlers));
    answerWindowCalls(releaseNotesChannels, Promise.resolve(updates.releaseNotesHandlers));

    // Before the window, so it paints in the chosen theme. At the root of
    // the user-data folder, not per server: the theme belongs to the
    // computer, and applies before anyone signs in.
    const appearance = yield* startAppearance(
      appPageUrl(),
      path.join(app.getPath("userData"), "appearance.json"),
    );
    answerWindowCalls(appearanceChannels, Promise.resolve(appearance.handlers));

    // Before the window, whose close asks it. At the root of the user-data
    // folder like the theme: it belongs to the computer. Off macOS it
    // reads and writes nothing.
    const macOptions = yield* startMacOptions(
      appPageUrl(),
      path.join(userData, "mac-options.json"),
      {
        onMac,
        installed: build === "installed",
      },
    );
    answerWindowCalls(macOptionsChannels, Promise.resolve(macOptions.handlers));

    // Presenter view's windows and calls; it ends any presentation at a quit.
    yield* startSlidesPresenter(appPageUrl(), presentPageUrl());

    // The message box's formatting row and recent emoji, at the root of the
    // user-data folder like the theme: they belong to the computer.
    const composerChoices = yield* startComposerChoices(
      appPageUrl(),
      path.join(userData, "composer.json"),
    );
    answerWindowCalls(composerChoicesChannels, Promise.resolve(composerChoices.handlers));

    // The window's size, place and sidebar width, before the window opens
    // with them; at the root of the user-data folder: they belong to the
    // computer.
    const windowLayout = yield* startWindowLayout(path.join(userData, "window.json"));
    answerWindowCalls(windowLayoutChannels, Promise.resolve(windowLayout.handlers));

    // A window that hid has not closed, so this runs only after a real
    // close. Registered before the first window opens: without a listener
    // Electron would quit on its own.
    app.on("window-all-closed", () => {
      if (
        !quitting &&
        quitsWhenLastWindowCloses({
          onMac,
          keepRunning: macOptions.isKeepRunningOn(),
          hasActiveRuns: hasActiveStudioRuns(),
          installingUpdate,
        })
      ) {
        app.quit();
      }
    });

    if (build === "installed" && process.platform === "darwin") {
      const setMenu = (taken: ReadonlyArray<EditCommand>) =>
        Menu.setApplicationMenu(
          Menu.buildFromTemplate(
            installedAppMenu(
              updates.checkNow === undefined
                ? undefined
                : checkForUpdatesFromMenu(updates.checkNow),
              // As chosen by now, for a menu set again later.
              appearance.menus(),
              openSettingsFromMenu,
              {
                taken,
                send: (command) =>
                  Effect.runSync(sendToAppWindows(appPageUrl(), IpcChannel.editCommand, command)),
              },
              () => void shell.openPath(path.join(process.resourcesPath, thirdPartyNoticesFile)),
            ),
          ),
        );
      setMenu([]);
      followTakenEditCommands(
        ipcMain,
        (event) => isAppSender(ipcSenderOf(event), appPageUrl()),
        setMenu,
      );
    }

    yield* createWindow(
      macOptions.isKeepRunningOn,
      hasActiveStudioRuns,
      windowLayout,
      macOptions.missionControlScene,
      appearance.pageArgument,
    );

    // The Dock icon clicked, or the app opened again: the window hidden by
    // a close shows again as it was. A new one is built only when there is
    // none, as after an update's install that closed it and then failed.
    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        installingUpdate = false;
        Effect.runSync(
          createWindow(
            macOptions.isKeepRunningOn,
            hasActiveStudioRuns,
            windowLayout,
            macOptions.missionControlScene,
            appearance.pageArgument,
          ),
        );
      } else {
        Effect.runSync(showAppWindows(appPageUrl()));
      }
    });

    return yield* Effect.gen(function* () {
      accountsHandlers.resolve(yield* makeAccountsIpcHandlers);
      workspacesHandlers.resolve(yield* makeWorkspacesIpcHandlers);
      membersHandlers.resolve(yield* makeMembersIpcHandlers);
      slackHandlers.resolve(yield* makeSlackIpcHandlers);
      customEmojiHandlers.resolve(yield* makeCustomEmojiIpcHandlers);
      workspaceStorageHandlers.resolve(yield* makeWorkspaceStorageIpcHandlers);
      messageRetentionHandlers.resolve(yield* makeMessageRetentionIpcHandlers);
      channelsHandlers.resolve(yield* makeChannelsIpcHandlers);
      messagesHandlers.resolve(
        yield* makeMessagesIpcHandlers.pipe(
          Effect.provideService(ComposerChoices, composerChoices.composerChoices),
        ),
      );
      attachmentsHandlers.resolve(yield* makeAttachmentsIpcHandlers);
      messageFilesHandlers.resolve(yield* makeMessageFilesIpcHandlers);
      const runPicture = Effect.runPromiseWith(
        yield* Effect.context<
          | MessageFiles
          | SlackPictures
          | LinkPreviewPictures
          | CustomEmoji
          | WorkspaceIconPictures
          | DocMediaPictures
        >(),
      );
      answerPicture.resolve((request) =>
        runPicture(
          answerFileRequest({
            method: request.method,
            url: request.url,
            range: request.headers.get("range"),
          }),
        ),
      );
      liveHandlers.resolve(yield* makeLiveIpcHandlers);
      unreadHandlers.resolve(yield* makeUnreadIpcHandlers);
      notificationSettingsHandlers.resolve(yield* makeNotificationSettingsIpcHandlers);
      joinHandlers.resolve(yield* makeJoinIpcHandlers);
      messageLinksHandlers.resolve(yield* makeMessageLinksIpcHandlers);
      followedThreadsHandlers.resolve(yield* makeFollowedThreadsIpcHandlers);
      inboxHandlers.resolve(yield* makeInboxIpcHandlers);
      searchHandlers.resolve(yield* makeSearchIpcHandlers);
      connectedAgentsHandlers.resolve(yield* ConnectedAgentsCalls);
      connectionsHandlers.resolve(yield* ConnectionsCalls);
      pinsHandlers.resolve(yield* makePinsIpcHandlers);
      savedItemsHandlers.resolve(yield* makeSavedItemsIpcHandlers);
      draftsHandlers.resolve(yield* makeDraftsIpcHandlers);
      docsHandlers.resolve(yield* makeDocsIpcHandlers);
      spacesHandlers.resolve(yield* makeSpacesIpcHandlers);
      addedFilesHandlers.resolve(yield* makeAddedFilesIpcHandlers);
      docMediaHandlers.resolve(yield* makeDocMediaIpcHandlers);
      workbookHandlers.resolve(yield* makeWorkbookIpcHandlers);
      deckHandlers.resolve(yield* makeDeckIpcHandlers);
      docFileHandlers.resolve(yield* makeDocFileIpcHandlers);
      whiteboardHandlers.resolve(yield* makeWhiteboardIpcHandlers);
      const studioService = yield* Studio;
      studioBootstrap.setActiveRunCountSource(() => studioService.activeRunCount());
      studioHandlers.resolve(yield* makeStudioIpcHandlers);
      studioPublishHandlers.resolve(yield* makeStudioPublishIpcHandlers);
      studioPrivateCopyHandlers.resolve(yield* makeStudioPrivateCopyIpcHandlers);
      studioMachineLoadHandlers.resolve(yield* makeStudioMachineLoadIpcHandlers);
      // Electron calls these outside this Effect; they run with its services.
      const services = yield* Effect.context<
        Accounts | Join | Unread | SlackReads | Attachments | Slack | DocSync | Live
      >();
      const runFork = Effect.runForkWith(services);
      const runPromise = Effect.runPromiseWith(services);
      const accounts = yield* Accounts;
      const join = yield* Join;
      const slack = yield* Slack;
      const unread = yield* Unread;
      const cache = yield* Cache;
      // The app's scope is never closed at a quit, so the cache's finalizer
      // does not run there: a text written over leaves the cache's
      // write-ahead log here, if its truncation still waits for a timer.
      // Nor is what a round of drafts still under way has heard on the disk before this.
      app.on("will-quit", () =>
        Effect.runSync(Effect.andThen(cache.drafts.writeAll, cache.truncateDueLogs)),
      );
      // Uploads never sent hold the person's open-upload slots on the
      // server: a clean quit asks to remove them, never waiting for it.
      // Few of those requests leave before the app exits; what they miss
      // stays recorded and the next start removes it (`Attachments`). Asked
      // once: the doc's save below can make the quit emit `before-quit` twice.
      const attachments = yield* Attachments;
      let removingUnsentUploads = false;
      app.on("before-quit", (event) => {
        if (!event.defaultPrevented && !removingUnsentUploads) {
          removingUnsentUploads = true;
          runFork(attachments.removeUnsentUploads);
        }
      });
      // The open doc's edits still queued in memory, and its merged copy,
      // are written inside the unified `ShutdownCoordinator` before exit.
      // So do drafts the server does not have yet, once the windows told of
      // the words typed last; on the disk they are already.
      const docSync = yield* DocSync;
      const drafts = yield* Drafts;
      studioBootstrap.setDocSyncHooks({
        needsSave: () =>
          Effect.runSync(docSync.needsSaveAtQuit) || Effect.runSync(drafts.needsSaveAtQuit),
        saveNow: () =>
          runPromise(
            Effect.all([docSync.saveNow, drafts.saveNow], {
              concurrency: "unbounded",
              discard: true,
            }),
          ),
      });
      // The window's real focus, from Electron: the channel on screen is
      // marked read only while the person can see it.
      // Focus also asks Slack whether the person read anything there (`SlackReads`).
      const slackReads = yield* SlackReads;
      followAppWindowFocus((focused) => {
        runFork(unread.windowFocusChanged(focused));
        runFork(slackReads.windowFocusChanged(focused));
      });
      const live = yield* Live;
      followResume(() => runFork(live.networkReturned));
      // Links that arrived earlier wait in `appLinks` until now.
      appLinks.deliverTo({
        signIn: (code) => runFork(accounts.completeSignIn(code)),
        invite: (code) => runFork(join.receive(code)),
        slack: (code) => runFork(slack.receiveCode(code)),
      });

      // Keep the services, and the fibers they started, alive until the app quits.
      return yield* Effect.never;
    }).pipe(Effect.provide(servicesLayer(build, serverChoice, studioBootstrap, telemetry)));
  });

const main = Effect.gen(function* () {
  app.setAppUserModelId(appId);
  allowSlowConnections();

  // A development run has its own link scheme, so it never takes sign-in
  // links away from an installed copy of the app on the same computer.
  const build: DesktopBuild = app.isPackaged ? "installed" : "development";

  // The server is decided once, from the environment the app started with.
  const serverChoice = serverAddressFor(build, process.env);
  if (serverChoice.problem !== undefined) {
    yield* Effect.logWarning(serverChoice.problem);
  }

  // Before the app is ready: macOS may deliver a sign-in or invite link
  // while the app is still starting.
  // A link brings the window to the front, also one a close hid.
  const appLinks = claimAppLinks(desktopLinkScheme[build], () =>
    Effect.runSync(showAppWindows(appPageUrl())),
  );
  if (!appLinks.isOnlyCopy) {
    // Another copy runs; it receives the link through `second-instance`.
    return yield* Effect.sync(() => app.quit());
  }

  // Electron's own updater on macOS, which electron-updater's install ends
  // in (see `installingUpdate`). Only an installed release ever installs.
  if (build === "installed" && onMac) {
    autoUpdater.on("before-quit-for-update", () => {
      installingUpdate = true;
    });
  }

  // Before the app is ready, as Electron requires of a privileged scheme.
  declareMessageFileScheme();

  yield* Effect.promise(() => app.whenReady());

  // The scope keeps what `runApp` starts, the updates among it, until the app quits.
  return yield* Effect.scoped(
    Effect.gen(function* () {
      // First, so a failure while the rest starts is reported. At the root
      // of the user-data folder like the theme: it belongs to the computer.
      // A build without a PostHog token reads, writes and sends nothing.
      const telemetrySettings = builtTelemetrySettings();
      const telemetry = yield* startTelemetry(
        appPageUrl(),
        path.join(app.getPath("userData"), "telemetry.json"),
        {
          token: telemetrySettings.token,
          ingestUrl: telemetryIngestUrlFor(telemetrySettings, {
            installed: build === "installed",
            serverAddress: serverChoice.address,
          }),
          platform: analyticsPlatformOf(process.platform),
          environment: build === "installed" ? "production" : "development",
          ...electronTelemetryFacts(),
        },
      );
      answerWindowCalls(telemetryChannels, Promise.resolve(telemetry.handlers));
      return yield* runApp(build, serverChoice, appLinks, telemetry.telemetry).pipe(
        // Reported while the scope, and the sends it holds, are still open.
        Effect.tapCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : telemetry.telemetry
                .captureException(cause, { source: "main-startup" })
                .pipe(Effect.andThen(telemetry.telemetry.flush(quitFlushTimeout))),
        ),
      );
    }),
  );
});

Effect.runFork(
  main.pipe(
    Effect.catchCause((cause) =>
      Effect.logFatal("Zeke Desktop failed to start", cause).pipe(
        Effect.andThen(Effect.sync(() => app.exit(1))),
      ),
    ),
  ),
);
