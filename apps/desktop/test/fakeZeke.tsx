import type {
  AccountsViewEncoded,
  AttachmentsSendOutcome,
  AttachmentsViewEncoded,
  DraftPlace,
  AddConversationPeopleHistory,
  AddConversationPeopleOutcome,
  AppearanceViewEncoded,
  ChannelsViewEncoded,
  JoinViewEncoded,
  LiveViewEncoded,
  MacOptionsViewEncoded,
  TelemetryViewEncoded,
  ComposerChoicesViewEncoded,
  MembersViewEncoded,
  CustomEmojiViewEncoded,
  WorkspaceStorageViewEncoded,
  MessageRetentionEstimateAnswerEncoded,
  MessageRetentionSaveAnswerEncoded,
  SlackLinkChoicesView,
  SlackViewEncoded,
  MessageSendOutcome,
  MessageFilePlaceView,
  SlackFilePlaceView,
  MessageFilesViewEncoded,
  PdfUnopenableReason,
  MessagesViewEncoded,
  NotificationSettingsViewEncoded,
  ReleaseNotesViewEncoded,
  SaveNotificationSettingsRequest,
  SendReplyRequest,
  ShownPage,
  MatchSlackPersonRequest,
  ChannelNotify,
  FontChoice,
  ThemeChoice,
  UnreadViewEncoded,
  UpdatesViewEncoded,
  WorkspacesViewEncoded,
  OpenedPlace,
} from "@zeke/shared";
import { screen, within } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import { vi } from "vitest";
import type { EditCommand } from "../src/editMenuIpc.ts";
import type { SlackInviteInput, ZekeApi } from "../src/ipc.ts";
import type { TitleBar } from "../src/titleBar.ts";
import { zoomLevelAfter, zoomViewOf } from "../src/windowZoom.ts";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import { type FakeBoardCardsOptions, fakeBoardCardsApi } from "./fakeBoardCards.ts";
import { type FakeDocsOptions, fakeDocsApi } from "./fakeDocs.ts";
import { type FakeSpacesOptions, fakeSpacesApi } from "./fakeSpaces.ts";
import { type FakeAddedFilesOptions, fakeAddedFilesApi } from "./fakeAddedFiles.ts";
import { type FakeInboxOptions, fakeInboxApi } from "./fakeInbox.ts";
import { type FakeSearchOptions, fakeSearchApi } from "./fakeSearch.ts";
import { type FakeDraftsOptions, fakeDraftsApi } from "./fakeDrafts.ts";
import { type FakeConnectedAgentsOptions, fakeConnectedAgentsApi } from "./fakeConnectedAgents.ts";
import { type FakeConnectionsOptions, fakeConnectionsApi } from "./fakeConnections.ts";
import { type FakePinsAndSavedOptions, fakePinsAndSavedApi } from "./fakePinsAndSaved.ts";
import { fakePresenterApi } from "./fakeSlidesOutput.ts";
import { type FakeStudioOptions, fakeStudioApi } from "./fakeStudio.ts";
import { type FakeThreadsOptions, fakeThreadsApi } from "./fakeThreads.ts";

/**
 * A stand-in for the preload's `window.zeke`, for window tests in jsdom.
 * Each account call records itself and answers with `answer` (by default
 * the current view); `push` acts as the main process sending a new view.
 * Workspace calls do the same with `workspaces`, `answerWorkspaces` and
 * `pushWorkspaces`; members calls with `members`, `answerMembers` and
 * `pushMembers`; channels calls with `channels`, `answerChannels` and
 * `pushChannels` (adding people to a conversation answers
 * `addPeopleOutcome` too; the channel header's quiet load of a channel's
 * people answers `quietPeopleLoad` and is recorded apart, in
 * `quietPeopleLoads`, since it runs whenever a channel is on screen); messages calls with `messages`, `answerMessages` and
 * `pushMessages`; join calls with `join`, `answerJoin` and `pushJoin`; live
 * calls with `live` and `pushLive`; unread marks with `unread` and
 * `pushUnread`, the window's reports of what it shows in `shownPageReports`
 * and its channel settings in `channelNotifyCalls`;
 * followed threads as `fakeThreads.ts` says; docs as `fakeDocs.ts` says; the Inbox as `fakeInbox.ts`
 * says; workspace search as `fakeSearch.ts` says;
 * notification settings with `notificationSettings`,
 * `answerSaveNotificationSettings`, `pushNotificationSettings` and
 * `notificationSettingsCalls`; update calls with `updates`,
 * `answerUpdates` and `pushUpdates`; release notes calls with
 * `releaseNotes`, `answerReleaseNotes` and `pushReleaseNotes`, recorded in
 * `releaseNotesCalls`; appearance calls with `appearance`
 * and `pushAppearance`, choosing the theme and the font as the main process does; Mac
 * option calls with `macOptions` (off macOS by default), `answerMacOptions`
 * and `pushMacOptions`, recorded in `macOptionCalls`; the diagnostics
 * switch with `telemetry` (a build without telemetry by default) and
 * `pushTelemetry`, recorded in `telemetryCalls`; the message box's
 * choices with `composerChoices` (the row shown, no emoji used, by
 * default) and `pushComposerChoices`, recorded in `composerChoiceCalls`
 * and answered as the main process does; the message boxes' files with
 * `attachments`, `answerAttachments`, `attachmentsSend`, `attachmentImage`
 * and `pushAttachments`, recorded in `attachmentCalls`; the
 * window's frame with `titleBar` (native by default), `isFullScreen` (not
 * full screen by default) and `pushFullScreen`; Mission Control with
 * `pushMissionControl`; the sidebar's width with
 * `sidebarWidth` (300 by default), its changes recorded in
 * `sidebarWidthCalls`; the menu's Settings… with
 * `pushOpenSettings`. Each
 * call's arguments are recorded in order (`workspaceCalls`, `memberCalls`,
 * `channelCalls`, `messageCalls`, `joinCalls`, `liveCalls`, `updateCalls`,
 * `appearanceCalls`), as the window passed them; an optional
 * argument the window left out is not recorded.
 *
 * Opening and closing a thread act as the main process does when a test
 * gives no answer of its own: `openThread` opens the named thread, with
 * its message from the main list when it is there, loading;
 * `closeThread` closes it.
 */

export const emptyView: AccountsViewEncoded = {
  _tag: "AccountsView",
  server: "configured",
  remembersAccounts: true,
  accounts: [],
  signIn: "idle",
  notice: null,
};

export const adaAccount = {
  id: "ada-id",
  name: "Ada Lovelace",
  email: "ada@test.invalid",
  status: "signed-in",
} as const;

export const graceAccount = {
  id: "grace-id",
  name: "Grace Hopper",
  email: "grace@test.invalid",
  status: "unreachable",
} as const;

export const systemAppearance: AppearanceViewEncoded = {
  _tag: "AppearanceView",
  theme: "system",
  font: "default",
  notice: null,
};

/** Off macOS: the "On this Mac" group does not apply. */
export const notOnMac: MacOptionsViewEncoded = {
  _tag: "MacOptionsView",
  applies: false,
  openAtLogin: false,
  canChangeOpenAtLogin: false,
  keepRunning: true,
  missionControlScene: true,
  notice: null,
};

/** The installed app on macOS, with the defaults: not at login, keep running. */
export const installedOnMac: MacOptionsViewEncoded = {
  ...notOnMac,
  applies: true,
  canChangeOpenAtLogin: true,
};

type MacOptionsCall = "setOpenAtLogin" | "setKeepRunning" | "setMissionControlScene";

/** A build without telemetry: no switch, nothing sent. */
export const noTelemetry: TelemetryViewEncoded = {
  _tag: "TelemetryView",
  available: false,
  enabled: false,
  sessionReplayEnabled: false,
  accountId: null,
  ingestUrl: null,
  appVersion: "0.0.0",
  notice: null,
};

/** A release build with diagnostics on for Ada, and session replay off, as at first. */
export const telemetryOn: TelemetryViewEncoded = {
  ...noTelemetry,
  available: true,
  enabled: true,
  accountId: adaAccount.id,
  ingestUrl: "https://work.zeke.so/ingest",
};

export const emptyWorkspaces: WorkspacesViewEncoded = {
  _tag: "WorkspacesView",
  accounts: [],
  selected: null,
  notice: null,
};

/**
 * Ada's one workspace, the Analytical Engine, loaded and on screen: the
 * usual window, with the rail and the sidebar, rather than onboarding.
 */
export const adaInEngine: WorkspacesViewEncoded = {
  _tag: "WorkspacesView",
  activeAccountId: adaAccount.id,
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      workspaces: [{ id: "w-engine", name: "Analytical Engine", role: "owner" }],
    },
  ],
  selected: { accountId: adaAccount.id, workspaceId: "w-engine" },
  notice: null,
};

type AccountsCall =
  "startSignIn" | "cancelSignIn" | "pasteSignInCode" | "checkAccounts" | "signOut";

type WorkspacesCall =
  | "refreshWorkspaces"
  | "createWorkspace"
  | "renameWorkspace"
  | "deleteWorkspace"
  | "setWorkspaceLinkPreviews"
  | "setWorkspaceIcon"
  | "removeWorkspaceIcon"
  | "selectWorkspace"
  | "selectAccount";

export const emptyCustomEmoji: CustomEmojiViewEncoded = {
  _tag: "CustomEmojiView",
  workspace: null,
  notice: null,
};

/** One custom emoji call, as the window made it. */
export type CustomEmojiCallRecord =
  | { readonly name: "refreshCustomEmoji" }
  | { readonly name: "showCustomEmojiSettings"; readonly shown: boolean }
  | {
      readonly name: "addCustomEmoji";
      readonly accountId: string;
      readonly workspaceId: string;
      readonly emojiName: string;
      readonly file: File;
    }
  | {
      readonly name: "removeCustomEmoji";
      readonly accountId: string;
      readonly workspaceId: string;
      readonly emojiId: string;
    }
  | { readonly name: "importSlackEmoji"; readonly accountId: string; readonly workspaceId: string }
  | { readonly name: "dismissCustomEmojiFailure"; readonly which: string };

export const emptyWorkspaceStorage: WorkspaceStorageViewEncoded = {
  _tag: "WorkspaceStorageView",
  workspace: null,
};

/** One storage call, as the window made it. */
export type WorkspaceStorageCallRecord =
  | { readonly name: "refreshWorkspaceStorage" }
  | { readonly name: "showWorkspaceStorage"; readonly shown: boolean }
  | { readonly name: "contactZekeAboutStorage" };

/** One "Keep messages" call, as the window made it. */
export type RetentionCallRecord =
  | {
      readonly name: "setWorkspaceMessageRetention";
      readonly workspaceId: string;
      readonly keep: string;
    }
  | {
      readonly name: "setChannelMessageRetention";
      readonly workspaceId: string;
      readonly channelId: string;
      readonly keep: string | null;
    }
  | {
      readonly name: "estimateMessageRetention";
      readonly workspaceId: string;
      readonly channelId: string | null;
      readonly keep: string;
    };

export const emptyMembers: MembersViewEncoded = {
  _tag: "MembersView",
  workspace: null,
  notice: null,
};

export const emptySlack: SlackViewEncoded = { _tag: "SlackView", workspace: null, notice: null };

type SlackCall =
  | "refreshSlack"
  | "reloadSlack"
  | "connectSlack"
  | "pasteSlackCode"
  | "retrySlackConnect"
  | "cancelSlackConnect"
  | "disconnectSlack"
  | "connectOwnSlack"
  | "disconnectOwnSlack"
  | "refreshSlackPeople"
  | "searchSlackPeople"
  | "moreSlackPeople"
  | "reportSlackPeopleShown"
  | "matchSlackPerson"
  | "searchSlackChannels"
  | "reportSlackChannelsShown"
  | "moreSlackChannels"
  | "linkSlackChannel"
  | "unlinkSlackChannel"
  | "addSlackBot"
  | "loadSlackAutoSync"
  | "reportSlackAutoSyncShown"
  | "setSlackAutoSync"
  | "decideSlackAutoSync"
  | "setSlackDmPolicy"
  | "startSlackDmSync"
  | "stopSlackDmSync"
  | "stopChannelSlackDmSync"
  | "resumeChannelSlackDmSync"
  | "setSlackSharedChannels"
  | "slackLinkChoices";

export const emptyJoin: JoinViewEncoded = { _tag: "JoinView", invite: null, notice: null };

type MembersCall =
  | "refreshMembers"
  | "changeMemberRole"
  | "setGuestAccessEnd"
  | "removeMember"
  | "leaveWorkspace"
  | "createInvite"
  | "sendEmailInvites"
  | "sendSlackInvites"
  | "resendInvite"
  | "regenerateInvite"
  | "revokeInvite"
  | "copyInviteLink"
  | "dismissInviteLink";

export const emptyChannels: ChannelsViewEncoded = {
  _tag: "ChannelsView",
  workspace: null,
  notice: null,
};

type ChannelsCall =
  | "refreshChannels"
  | "selectChannel"
  | "viewChannel"
  | "createChannel"
  | "createSharedChannel"
  | "renameChannel"
  | "updateChannelDescription"
  | "setChannelArchived"
  | "browseChannels"
  | "joinChannel"
  | "leaveChannel"
  | "loadChannelPeople"
  | "addToChannel"
  | "removeFromChannel"
  | "startConversation"
  | "addConversationPeople"
  | "hideConversation"
  | "setChannelFavorite"
  | "loadConversationCandidates";

export const emptyMessages: MessagesViewEncoded = {
  _tag: "MessagesView",
  channel: null,
  unsentCounts: [],
  goneUnsent: [],
  uncheckedAccounts: [],
  notice: null,
};

type MessagesCall =
  | "refreshMessages"
  | "loadOlderMessages"
  | "sendMessage"
  | "openThread"
  | "closeThread"
  | "revealHandled"
  | "loadOlderReplies"
  | "retryUnsentMessage"
  | "retryAllUnsent"
  | "deleteUnsentMessage"
  | "deleteGoneUnsent"
  | "editMessage"
  | "retryMessageEdit"
  | "cancelMessageEdit"
  | "deleteMessage"
  | "retryMessageDelete"
  | "cancelMessageDelete"
  | "setReaction"
  | "retryReaction"
  | "dismissReactionFailure"
  | "removeLinkPreviews"
  | "showLinkPreviews"
  | "retryLinkPreviewChange"
  | "dismissLinkPreviewFailure"
  | "openMessageLink"
  | "openInSlack"
  | "openSlackFile"
  | "retrySlackSync";

type JoinCall = "pasteInviteCode" | "retryInvite" | "joinWorkspace" | "dismissInvite";

export const emptyLive: LiveViewEncoded = { _tag: "LiveView", workspace: null };

export const emptyUnread: UnreadViewEncoded = { _tag: "UnreadView", workspaces: [], newLine: null };

export const emptyNotificationSettings: NotificationSettingsViewEncoded = {
  _tag: "NotificationSettingsView",
  accounts: [],
};

type LiveCall = "refreshLive" | "reportLiveUse" | "reportTyping";

export const idleUpdates: UpdatesViewEncoded = {
  _tag: "UpdatesView",
  status: "idle",
  runningVersion: "0.1.0",
  platform: "mac",
  chip: "arm64",
  newVersion: null,
  notice: null,
  problem: null,
  lastCheckedAt: null,
  download: null,
  automaticDownloads: true,
};

type UpdatesCall = "checkForUpdates" | "downloadUpdate" | "setAutomaticDownloads" | "installUpdate";

/** The notes of a build running 0.1.0, which has updated itself nowhere yet. */
export const runningReleaseNotes: ReleaseNotesViewEncoded = {
  _tag: "ReleaseNotesView",
  releases: [
    {
      version: "0.1.0",
      date: null,
      headline: "The first release of Zeke for Mac.",
      changes: ["Create workspaces and invite people with a link."],
      fixed: [],
    },
  ],
  runningVersion: "0.1.0",
  announcedVersion: null,
  published: "not-needed",
  justUpdated: false,
};

type ReleaseNotesCall = "refreshReleaseNotes" | "dismissUpdatedNotice";

/** An argument a call was made with, as the window passed it. */
type CallArgument =
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<string>
  | ReadonlyArray<SlackInviteInput>
  | SendReplyRequest
  | MatchSlackPersonRequest
  | { readonly kind: "new" }
  | { readonly kind: "existing"; readonly channelId: string }
  | { readonly kind: "link" | "skip" | "undo" }
  | { readonly kind: "create"; readonly name: string };

/** `args`, then `optional` only when the window passed it. */
const withOptional = (
  args: Array<CallArgument>,
  optional: CallArgument | undefined,
): Array<CallArgument> => (optional === undefined ? args : [...args, optional]);

/** The messages view once the thread of `parentMessageId` opened, as the main process answers. */
const withThreadOpened = (view: MessagesViewEncoded, parentMessageId: string) =>
  view.channel === null
    ? view
    : {
        ...view,
        channel: {
          ...view.channel,
          thread: {
            parentMessageId,
            parent: view.channel.messages.find((message) => message.id === parentMessageId) ?? null,
            replies: [],
            status: "loading" as const,
            hasOlder: false,
            olderStatus: "idle" as const,
            unsent: [],
            newAfterSequence: null,
            following: false,
          },
        },
      };

/** No draft holds an attachment. */
export const noAttachmentsView: AttachmentsViewEncoded = { _tag: "AttachmentsView", drafts: [] };

type AttachmentsCall =
  | "chooseFiles"
  | "addDroppedFiles"
  | "setAttachmentPreview"
  | "readAttachmentImage"
  | "removeAttachment"
  | "retryAttachment"
  | "dismissAttachmentNotice"
  | "clearAttachmentsSendEnded"
  | "sendWithAttachments";

/** One attachments call, as the window made it: the draft, then its other arguments. */
export interface AttachmentsCallRecord {
  readonly name: AttachmentsCall;
  readonly draft: DraftPlace;
  readonly args: ReadonlyArray<unknown>;
}

/** Nothing known of any file beyond its message. */
export const noMessageFilesView: MessageFilesViewEncoded = {
  unavailable: [],
  waiting: [],
  attempts: [],
  downloads: [],
  slackDownloads: [],
  refused: [],
  unplayable: [],
  unopenable: [],
};

/** One call about the files of saved messages, as the window made it. */
export type MessageFileCallRecord =
  | { readonly name: "downloadMessageFile"; readonly place: MessageFilePlaceView }
  | { readonly name: "downloadSlackFile"; readonly place: SlackFilePlaceView }
  | {
      readonly name: "showDownloadedSlackFile";
      readonly accountId: string;
      readonly messageId: string;
      readonly position: number;
    }
  | {
      readonly name: "showDownloadedFile" | "retryMessageFile" | "mediaPlayFailed";
      readonly accountId: string;
      readonly fileId: string;
    }
  | { readonly name: "readMessagePdf"; readonly place: MessageFilePlaceView }
  | { readonly name: "copyImageAt"; readonly x: number; readonly y: number }
  | {
      readonly name: "pdfOpenFailed";
      readonly accountId: string;
      readonly fileId: string;
      readonly reason: PdfUnopenableReason;
    };

export function stubZeke(
  options: FakeThreadsOptions &
    FakeInboxOptions &
    FakeSearchOptions &
    FakePinsAndSavedOptions &
    FakeConnectedAgentsOptions &
    FakeConnectionsOptions &
    FakeDraftsOptions &
    FakeDocsOptions &
    FakeBoardCardsOptions &
    FakeSpacesOptions &
    FakeAddedFilesOptions &
    FakeStudioOptions & {
      /** Whether a second display is there for presenter view; none by default. */
      presenterViewOffered?: boolean;
      view?: AccountsViewEncoded;
      /** Answers the first ask for the accounts; defaults to the current view. */
      getAccounts?: ZekeApi["getAccounts"];
      /** The view each call answers with; defaults to the current one. */
      answer?: Partial<Record<AccountsCall, AccountsViewEncoded>>;
      workspaces?: WorkspacesViewEncoded;
      /** Answers the first ask for the workspaces; defaults to the current view. */
      getWorkspaces?: ZekeApi["getWorkspaces"];
      /** The workspaces view each call answers with; defaults to the current one. */
      answerWorkspaces?: Partial<Record<WorkspacesCall, WorkspacesViewEncoded>>;
      slack?: SlackViewEncoded;
      /** The link dialog's choices; none by default. */
      slackLinkChoices?: (
        accountId: string,
        workspaceId: string,
        slackChannelId: string,
      ) => Promise<SlackLinkChoicesView>;
      /** The Slack view each call answers with; defaults to the current one. */
      answerSlack?: Partial<Record<SlackCall, SlackViewEncoded>>;
      customEmoji?: CustomEmojiViewEncoded;
      workspaceStorage?: WorkspaceStorageViewEncoded;
      /** Answers a "Keep messages" save; defaults to saved. */
      saveRetention?: () => Promise<MessageRetentionSaveAnswerEncoded>;
      /** Answers an estimate; defaults to one that never settles. */
      estimateRetention?: () => Promise<MessageRetentionEstimateAnswerEncoded>;
      /** The custom emoji view each call answers with; defaults to the current one. */
      answerCustomEmoji?: Partial<Record<CustomEmojiCallRecord["name"], CustomEmojiViewEncoded>>;
      members?: MembersViewEncoded;
      /** Answers the first ask for the members; defaults to the current view. */
      getMembers?: ZekeApi["getMembers"];
      /** The members view each call answers with; defaults to the current one. */
      answerMembers?: Partial<Record<MembersCall, MembersViewEncoded>>;
      channels?: ChannelsViewEncoded;
      /** The channels view each call answers with; defaults to the current one. */
      answerChannels?: Partial<Record<ChannelsCall, ChannelsViewEncoded>>;
      /**
       * Whether `selectChannel` selects the channel asked for when it is
       * listed, or views a direct message hidden from Home, as the main
       * process does (`Channels.ts`), and changes nothing otherwise; by
       * default it answers as any other call.
       */
      selectsListedChannels?: boolean;
      /**
       * What `loadChannelPeopleQuietly` answers with, or "fail" for a call
       * that never reaches the main process; defaults to the current view.
       */
      quietPeopleLoad?: ChannelsViewEncoded | "fail";
      /** Handles `searchChannelSlackPeople` calls in tests; defaults to returning the current view. */
      searchChannelSlackPeople?: (
        accountId: string,
        workspaceId: string,
        channelId: string,
        query: string,
      ) => Promise<ChannelsViewEncoded>;
      /**
       * What became of adding people to a conversation, or a function of the
       * history choice the window sent; `opened` by default.
       */
      addPeopleOutcome?:
        | AddConversationPeopleOutcome
        | ((history: AddConversationPeopleHistory) => AddConversationPeopleOutcome);
      messages?: MessagesViewEncoded;
      /** The messages view each call answers with; defaults to the current one. */
      answerMessages?: Partial<Record<MessagesCall, MessagesViewEncoded>>;
      /** What became of each message sent (`sendMessage`); `queued` by default. */
      sendOutcome?: MessageSendOutcome;
      join?: JoinViewEncoded;
      stopChannelSlackDmSync?: ZekeApi["stopChannelSlackDmSync"];
      resumeChannelSlackDmSync?: ZekeApi["resumeChannelSlackDmSync"];
      /** Answers the first ask for the join view; defaults to the current view. */
      getJoin?: ZekeApi["getJoin"];
      /** The join view each call answers with; defaults to the current one. */
      answerJoin?: Partial<Record<JoinCall, JoinViewEncoded>>;
      live?: LiveViewEncoded;
      unread?: UnreadViewEncoded;
      /** What `copyMessageLink` answers; copied (`true`) by default. */
      copyMessageLinkAnswer?: boolean;
      notificationSettings?: NotificationSettingsViewEncoded;
      /**
       * What saving an account's notification settings answers with;
       * defaults to the current view with the settings applied as saved.
       */
      answerSaveNotificationSettings?: NotificationSettingsViewEncoded;
      updates?: UpdatesViewEncoded;
      /** The updates view each call answers with; defaults to the current one. */
      answerUpdates?: Partial<Record<UpdatesCall, UpdatesViewEncoded>>;
      releaseNotes?: ReleaseNotesViewEncoded;
      /** The release notes view each call answers with; defaults to the current one. */
      answerReleaseNotes?: Partial<Record<ReleaseNotesCall, ReleaseNotesViewEncoded>>;
      appearance?: AppearanceViewEncoded;
      macOptions?: MacOptionsViewEncoded;
      /**
       * The Mac options view each call answers with; by default the current
       * one with the value asked for.
       */
      answerMacOptions?: Partial<Record<MacOptionsCall, MacOptionsViewEncoded>>;
      telemetry?: TelemetryViewEncoded;
      composerChoices?: ComposerChoicesViewEncoded;
      attachments?: AttachmentsViewEncoded;
      /** The attachments view each call answers with; defaults to the current one. */
      answerAttachments?: Partial<Record<AttachmentsCall, AttachmentsViewEncoded>>;
      /** What became of a send with files, and its id; `queued` with "client-1" by default. */
      attachmentsSend?: { outcome: AttachmentsSendOutcome; clientMessageId: string | null };
      /** What `readAttachmentImage` answers; `null` by default. */
      attachmentImage?: Uint8Array | null;
      /** The names of the files `fileHasPath` says are on the disk; none by default. */
      filesWithPaths?: ReadonlyArray<string>;
      /** The files of saved messages, as the main process knows them; nothing known by default. */
      messageFiles?: MessageFilesViewEncoded;
      /** What `readMessagePdf` answers; `unavailable` by default. */
      readMessagePdf?: ZekeApi["readMessagePdf"];
      /** What `copyImageAt` answers; that it copied by default. */
      copyImageAt?: ZekeApi["copyImageAt"];
      titleBar?: TitleBar;
      /** The sidebar's width when the window opened; 300 by default. */
      sidebarWidth?: number;
      /** Answers the ask whether the window is full screen; defaults to not. */
      isFullScreen?: ZekeApi["isFullScreen"];
    } = {},
) {
  let current = options.view ?? emptyView;
  const listeners = new Set<(view: AccountsViewEncoded) => void>();
  const placeListeners = new Set<(place: OpenedPlace) => void>();
  const calls: Array<{ name: AccountsCall; argument?: string }> = [];
  let currentWorkspaces = options.workspaces ?? emptyWorkspaces;
  const workspaceListeners = new Set<(view: WorkspacesViewEncoded) => void>();
  const workspaceCalls: Array<{ name: WorkspacesCall; arguments: Array<string> }> = [];

  const respondWorkspaces = (name: WorkspacesCall, ...args: Array<string>) => {
    workspaceCalls.push({ name, arguments: args });
    currentWorkspaces = options.answerWorkspaces?.[name] ?? currentWorkspaces;
    return Promise.resolve(currentWorkspaces);
  };

  let currentWorkspaceStorage = options.workspaceStorage ?? emptyWorkspaceStorage;
  const workspaceStorageListeners = new Set<(view: WorkspaceStorageViewEncoded) => void>();
  const workspaceStorageCalls: Array<WorkspaceStorageCallRecord> = [];
  // Reads of the view the main process keeps: never a call to the server.
  let workspaceStorageGets = 0;
  const respondWorkspaceStorage = (call: WorkspaceStorageCallRecord) => {
    workspaceStorageCalls.push(call);
    return Promise.resolve(currentWorkspaceStorage);
  };
  const retentionCalls: Array<RetentionCallRecord> = [];
  const saveRetention = (call: RetentionCallRecord) => {
    retentionCalls.push(call);
    return (
      options.saveRetention?.() ??
      Promise.resolve({ _tag: "MessageRetentionSaveAnswer" as const, saved: true, problem: null })
    );
  };
  let currentCustomEmoji = options.customEmoji ?? emptyCustomEmoji;
  const customEmojiListeners = new Set<(view: CustomEmojiViewEncoded) => void>();
  const customEmojiCalls: Array<CustomEmojiCallRecord> = [];
  const respondCustomEmoji = (call: CustomEmojiCallRecord) => {
    customEmojiCalls.push(call);
    currentCustomEmoji = options.answerCustomEmoji?.[call.name] ?? currentCustomEmoji;
    return Promise.resolve(currentCustomEmoji);
  };

  let currentMembers = options.members ?? emptyMembers;
  const memberListeners = new Set<(view: MembersViewEncoded) => void>();
  const memberCalls: Array<{ name: MembersCall; arguments: Array<CallArgument> }> = [];
  const respondMembers = (name: MembersCall, ...args: Array<CallArgument>) => {
    memberCalls.push({ name, arguments: args });
    currentMembers = options.answerMembers?.[name] ?? currentMembers;
    return Promise.resolve(currentMembers);
  };

  let currentSlack = options.slack ?? emptySlack;
  const slackListeners = new Set<(view: SlackViewEncoded) => void>();
  const slackCalls: Array<{ name: SlackCall; arguments: Array<CallArgument> }> = [];
  const respondSlack = (name: SlackCall, ...args: Array<CallArgument>) => {
    slackCalls.push({ name, arguments: args });
    currentSlack = options.answerSlack?.[name] ?? currentSlack;
    return Promise.resolve(currentSlack);
  };

  let currentChannels = options.channels ?? emptyChannels;
  const channelListeners = new Set<(view: ChannelsViewEncoded) => void>();
  const channelCalls: Array<{ name: ChannelsCall; arguments: Array<CallArgument> }> = [];
  const respondChannels = (name: ChannelsCall, ...args: Array<CallArgument>) => {
    channelCalls.push({ name, arguments: args });
    currentChannels = options.answerChannels?.[name] ?? currentChannels;
    return Promise.resolve(currentChannels);
  };
  const quietPeopleLoads: Array<{ accountId: string; workspaceId: string; channelId: string }> = [];
  const slackPeopleSearches: Array<{
    accountId: string;
    workspaceId: string;
    channelId: string;
    query: string;
  }> = [];

  let currentMessages = options.messages ?? emptyMessages;
  const messageListeners = new Set<(view: MessagesViewEncoded) => void>();
  const messageCalls: Array<{ name: MessagesCall; arguments: Array<CallArgument> }> = [];
  const respondMessages = (name: MessagesCall, ...args: Array<CallArgument>) => {
    messageCalls.push({ name, arguments: args });
    currentMessages = options.answerMessages?.[name] ?? currentMessages;
    return Promise.resolve(currentMessages);
  };
  const respondThread = (
    name: "openThread" | "closeThread",
    args: Array<string>,
    parentMessageId: string | null,
  ) => {
    messageCalls.push({ name, arguments: args });
    const answer = options.answerMessages?.[name];
    if (answer !== undefined) {
      currentMessages = answer;
    } else if (parentMessageId !== null) {
      currentMessages = withThreadOpened(currentMessages, parentMessageId);
    } else if (currentMessages.channel !== null) {
      currentMessages = {
        ...currentMessages,
        channel: { ...currentMessages.channel, thread: null },
      };
    }
    return Promise.resolve(currentMessages);
  };

  let currentJoin = options.join ?? emptyJoin;
  const joinListeners = new Set<(view: JoinViewEncoded) => void>();
  const joinCalls: Array<{ name: JoinCall; arguments: Array<CallArgument> }> = [];
  const respondJoin = (name: JoinCall, ...args: Array<CallArgument>) => {
    joinCalls.push({ name, arguments: args });
    currentJoin = options.answerJoin?.[name] ?? currentJoin;
    return Promise.resolve(currentJoin);
  };

  let currentLive = options.live ?? emptyLive;
  const liveListeners = new Set<(view: LiveViewEncoded) => void>();
  const liveCalls: Array<{ name: LiveCall; arguments: Array<CallArgument> }> = [];
  const respondLive = (name: LiveCall, ...args: Array<CallArgument>) => {
    liveCalls.push({ name, arguments: args });
    return Promise.resolve(currentLive);
  };

  let currentUnread = options.unread ?? emptyUnread;
  const unreadListeners = new Set<(view: UnreadViewEncoded) => void>();
  /** What the window said about showing the channel's page, in order. */
  const shownPageReports: Array<ShownPage> = [];
  const threads = fakeThreadsApi(options);
  const inbox = fakeInboxApi(options);
  const search = fakeSearchApi(options);
  const pinsAndSaved = fakePinsAndSavedApi(options);
  const connectedAgents = fakeConnectedAgentsApi(options);
  const connections = fakeConnectionsApi(options);
  const drafts = fakeDraftsApi(options);
  /** The draft each send named. */
  const sentDraftIds: Array<string | null> = [];
  const docs = fakeDocsApi(options);
  const boardCards = fakeBoardCardsApi(options);
  const spaces = fakeSpacesApi(options);
  const addedFiles = fakeAddedFilesApi(options);
  const studio = fakeStudioApi(options);
  const presenter = fakePresenterApi({ offered: options.presenterViewOffered ?? false });
  studioStore.getState().actions.resetForTests();
  /** Every `setChannelNotify` call, as the window passed it. */
  const channelNotifyCalls: Array<{
    accountId: string;
    workspaceId: string;
    channelId: string;
    setting: ChannelNotify;
  }> = [];

  /** Every `markUnread` call, as the window passed it. */
  const markUnreadCalls: Array<{
    accountId: string;
    workspaceId: string;
    channelId: string;
    messageId: string;
  }> = [];
  /** Every `copyMessageLink` call, as the window passed it. */
  const copyMessageLinkCalls: Array<{
    workspaceId: string;
    channelId: string;
    messageId: string;
  }> = [];

  let currentNotificationSettings = options.notificationSettings ?? emptyNotificationSettings;
  const notificationSettingsListeners = new Set<(view: NotificationSettingsViewEncoded) => void>();
  /** Every `saveNotificationSettings` call, as the window passed it. */
  const notificationSettingsCalls: Array<{
    accountId: string;
    settings: SaveNotificationSettingsRequest;
  }> = [];
  /** Every `reloadNotificationSettings` call's account. */
  const notificationSettingsReloads: Array<string> = [];

  let currentUpdates = options.updates ?? idleUpdates;
  const updateListeners = new Set<(view: UpdatesViewEncoded) => void>();
  const updateCalls: Array<{ name: UpdatesCall; on?: boolean }> = [];
  const respondUpdates = (name: UpdatesCall, on?: boolean) => {
    updateCalls.push(on === undefined ? { name } : { name, on });
    currentUpdates = options.answerUpdates?.[name] ?? currentUpdates;
    return Promise.resolve(currentUpdates);
  };

  let currentReleaseNotes = options.releaseNotes ?? runningReleaseNotes;
  const releaseNotesListeners = new Set<(view: ReleaseNotesViewEncoded) => void>();
  const releaseNotesCalls: Array<ReleaseNotesCall> = [];
  const respondReleaseNotes = (name: ReleaseNotesCall) => {
    releaseNotesCalls.push(name);
    currentReleaseNotes = options.answerReleaseNotes?.[name] ?? currentReleaseNotes;
    return Promise.resolve(currentReleaseNotes);
  };

  let currentAppearance = options.appearance ?? systemAppearance;
  const appearanceListeners = new Set<(view: AppearanceViewEncoded) => void>();
  const appearanceCalls: Array<
    { name: "setTheme"; theme: ThemeChoice } | { name: "setFont"; font: FontChoice }
  > = [];

  let currentComposerChoices: ComposerChoicesViewEncoded = options.composerChoices ?? {
    _tag: "ComposerChoicesView",
    formattingShown: true,
    recentEmoji: [],
    quickReactions: ["👍", "✅", "🎉"],
  };
  const composerChoiceListeners = new Set<(view: ComposerChoicesViewEncoded) => void>();
  const sidebarWidthCalls: Array<number> = [];
  let zoomLevel = 0;
  const composerChoiceCalls: Array<
    { name: "setFormattingShown"; shown: boolean } | { name: "rememberEmoji"; emoji: string }
  > = [];
  let currentMacOptions = options.macOptions ?? notOnMac;
  const macOptionListeners = new Set<(view: MacOptionsViewEncoded) => void>();
  const macOptionCalls: Array<{ name: MacOptionsCall | "getMacOptions"; on?: boolean }> = [];
  const respondMacOptions = (name: MacOptionsCall, on: boolean) => {
    macOptionCalls.push({ name, on });
    const asked =
      name === "setOpenAtLogin"
        ? { ...currentMacOptions, openAtLogin: on }
        : name === "setKeepRunning"
          ? { ...currentMacOptions, keepRunning: on }
          : { ...currentMacOptions, missionControlScene: on };
    currentMacOptions = options.answerMacOptions?.[name] ?? asked;
    return Promise.resolve(currentMacOptions);
  };

  let currentTelemetry = options.telemetry ?? noTelemetry;
  const telemetryListeners = new Set<(view: TelemetryViewEncoded) => void>();
  const telemetryCalls: Array<
    | { name: "getTelemetry" | "retryTelemetrySave" }
    | { name: "setTelemetryEnabled" | "setSessionReplayEnabled"; on: boolean }
  > = [];

  let currentAttachments = options.attachments ?? noAttachmentsView;
  let currentMessageFiles = options.messageFiles ?? noMessageFilesView;
  const messageFileListeners = new Set<(view: MessageFilesViewEncoded) => void>();
  const messageFileCalls: Array<MessageFileCallRecord> = [];
  const attachmentListeners = new Set<(view: AttachmentsViewEncoded) => void>();
  const attachmentCalls: Array<AttachmentsCallRecord> = [];
  const respondAttachments = (
    name: AttachmentsCall,
    draft: DraftPlace,
    ...args: ReadonlyArray<unknown>
  ) => {
    attachmentCalls.push({ name, draft, args });
    currentAttachments = options.answerAttachments?.[name] ?? currentAttachments;
    return Promise.resolve(currentAttachments);
  };

  const fullScreenListeners = new Set<(fullScreen: boolean) => void>();
  const missionControlListeners = new Set<(open: boolean) => void>();
  const openSettingsListeners = new Set<(section: unknown) => void>();
  const studioSaves = new Set<() => Promise<unknown>>();
  const editCommandListeners = new Set<(command: EditCommand) => void>();
  const takenEditCommands: Array<ReadonlyArray<EditCommand>> = [];

  const respond = (name: AccountsCall, argument?: string) => {
    calls.push(argument === undefined ? { name } : { name, argument });
    current = options.answer?.[name] ?? current;
    return Promise.resolve(current);
  };

  const zeke: ZekeApi = {
    ...threads.api,
    ...inbox.api,
    ...search.api,
    ...pinsAndSaved.api,
    ...connectedAgents.api,
    ...connections.api,
    ...drafts.api,
    ...docs.api,
    ...boardCards.api,
    ...spaces.api,
    ...addedFiles.api,
    ...studio.api,
    ...presenter.api,
    getAccounts: options.getAccounts ?? (() => Promise.resolve(current)),
    startSignIn: () => respond("startSignIn"),
    cancelSignIn: () => respond("cancelSignIn"),
    pasteSignInCode: (code) => respond("pasteSignInCode", code),
    checkAccounts: () => respond("checkAccounts"),
    signOut: (accountId) => respond("signOut", accountId),
    onAccountsChanged: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getWorkspaces: options.getWorkspaces ?? (() => Promise.resolve(currentWorkspaces)),
    refreshWorkspaces: () => respondWorkspaces("refreshWorkspaces"),
    createWorkspace: (accountId, name) => respondWorkspaces("createWorkspace", accountId, name),
    renameWorkspace: (accountId, workspaceId, name) =>
      respondWorkspaces("renameWorkspace", accountId, workspaceId, name),
    deleteWorkspace: (accountId, workspaceId) =>
      respondWorkspaces("deleteWorkspace", accountId, workspaceId),
    setWorkspaceLinkPreviews: (accountId, workspaceId, on) =>
      respondWorkspaces("setWorkspaceLinkPreviews", accountId, workspaceId, String(on)),
    setWorkspaceIcon: (accountId, workspaceId, file) =>
      respondWorkspaces("setWorkspaceIcon", accountId, workspaceId, file.name),
    removeWorkspaceIcon: (accountId, workspaceId) =>
      respondWorkspaces("removeWorkspaceIcon", accountId, workspaceId),
    selectWorkspace: (accountId, workspaceId) =>
      respondWorkspaces("selectWorkspace", accountId, workspaceId),
    selectAccount: (accountId) => respondWorkspaces("selectAccount", accountId),
    onWorkspacesChanged: (listener) => {
      workspaceListeners.add(listener);
      return () => workspaceListeners.delete(listener);
    },
    getCustomEmoji: () => Promise.resolve(currentCustomEmoji),
    refreshCustomEmoji: () => respondCustomEmoji({ name: "refreshCustomEmoji" }),
    showCustomEmojiSettings: (shown) =>
      respondCustomEmoji({ name: "showCustomEmojiSettings", shown }),
    addCustomEmoji: (accountId, workspaceId, emojiName, file) =>
      respondCustomEmoji({ name: "addCustomEmoji", accountId, workspaceId, emojiName, file }),
    removeCustomEmoji: (accountId, workspaceId, emojiId) =>
      respondCustomEmoji({ name: "removeCustomEmoji", accountId, workspaceId, emojiId }),
    importSlackEmoji: (accountId, workspaceId) =>
      respondCustomEmoji({ name: "importSlackEmoji", accountId, workspaceId }),
    dismissCustomEmojiFailure: (which) =>
      respondCustomEmoji({ name: "dismissCustomEmojiFailure", which }),
    onCustomEmojiChanged: (listener) => {
      customEmojiListeners.add(listener);
      return () => customEmojiListeners.delete(listener);
    },
    setWorkspaceMessageRetention: (_accountId, workspaceId, keep) =>
      saveRetention({ name: "setWorkspaceMessageRetention", workspaceId, keep }),
    setChannelMessageRetention: (_accountId, workspaceId, channelId, keep) =>
      saveRetention({ name: "setChannelMessageRetention", workspaceId, channelId, keep }),
    estimateMessageRetention: (_accountId, workspaceId, channelId, keep) => {
      retentionCalls.push({ name: "estimateMessageRetention", workspaceId, channelId, keep });
      return options.estimateRetention?.() ?? new Promise(() => undefined);
    },
    getWorkspaceStorage: () => {
      workspaceStorageGets += 1;
      return Promise.resolve(currentWorkspaceStorage);
    },
    refreshWorkspaceStorage: () => respondWorkspaceStorage({ name: "refreshWorkspaceStorage" }),
    showWorkspaceStorage: (shown) =>
      respondWorkspaceStorage({ name: "showWorkspaceStorage", shown }),
    contactZekeAboutStorage: () => respondWorkspaceStorage({ name: "contactZekeAboutStorage" }),
    onWorkspaceStorageChanged: (listener) => {
      workspaceStorageListeners.add(listener);
      return () => workspaceStorageListeners.delete(listener);
    },
    getMembers: options.getMembers ?? (() => Promise.resolve(currentMembers)),
    refreshMembers: () => respondMembers("refreshMembers"),
    changeMemberRole: (accountId, workspaceId, userId, role) =>
      respondMembers("changeMemberRole", accountId, workspaceId, userId, role),
    setGuestAccessEnd: (accountId, workspaceId, userId, endDay) =>
      respondMembers("setGuestAccessEnd", accountId, workspaceId, userId, endDay),
    removeMember: (accountId, workspaceId, userId) =>
      respondMembers("removeMember", accountId, workspaceId, userId),
    leaveWorkspace: (accountId, workspaceId) =>
      respondMembers("leaveWorkspace", accountId, workspaceId),
    createInvite: (accountId, workspaceId, role, guestAccessEndDay, slackPersonId) =>
      slackPersonId === undefined
        ? respondMembers("createInvite", accountId, workspaceId, role, guestAccessEndDay)
        : respondMembers(
            "createInvite",
            accountId,
            workspaceId,
            role,
            guestAccessEndDay,
            slackPersonId,
          ),
    sendEmailInvites: (accountId, workspaceId, emails, role, guestAccessEndDay) =>
      respondMembers("sendEmailInvites", accountId, workspaceId, emails, role, guestAccessEndDay),
    sendSlackInvites: (accountId, workspaceId, people) =>
      respondMembers("sendSlackInvites", accountId, workspaceId, people),
    resendInvite: (accountId, workspaceId, inviteId) =>
      respondMembers("resendInvite", accountId, workspaceId, inviteId),
    regenerateInvite: (accountId, workspaceId, inviteId) =>
      respondMembers("regenerateInvite", accountId, workspaceId, inviteId),
    revokeInvite: (accountId, workspaceId, inviteId) =>
      respondMembers("revokeInvite", accountId, workspaceId, inviteId),
    copyInviteLink: (accountId, workspaceId) =>
      respondMembers("copyInviteLink", accountId, workspaceId),
    dismissInviteLink: (accountId, workspaceId) =>
      respondMembers("dismissInviteLink", accountId, workspaceId),
    onMembersChanged: (listener) => {
      memberListeners.add(listener);
      return () => memberListeners.delete(listener);
    },
    getSlack: () => Promise.resolve(currentSlack),
    refreshSlack: () => respondSlack("refreshSlack"),
    reloadSlack: () => respondSlack("reloadSlack"),
    connectSlack: (accountId, workspaceId, sharedChannels) =>
      sharedChannels === true
        ? respondSlack("connectSlack", accountId, workspaceId, true)
        : respondSlack("connectSlack", accountId, workspaceId),
    pasteSlackCode: (text, purpose) =>
      respondSlack("pasteSlackCode", ...withOptional([text], purpose)),
    retrySlackConnect: () => respondSlack("retrySlackConnect"),
    cancelSlackConnect: () => respondSlack("cancelSlackConnect"),
    disconnectSlack: (accountId, workspaceId) =>
      respondSlack("disconnectSlack", accountId, workspaceId),
    connectOwnSlack: (accountId, workspaceId, emoji, dms) =>
      dms === true
        ? respondSlack("connectOwnSlack", accountId, workspaceId, emoji === true, true)
        : emoji === true
          ? respondSlack("connectOwnSlack", accountId, workspaceId, true)
          : respondSlack("connectOwnSlack", accountId, workspaceId),
    disconnectOwnSlack: (accountId, workspaceId, removeCopies) =>
      removeCopies === true
        ? respondSlack("disconnectOwnSlack", accountId, workspaceId, true)
        : respondSlack("disconnectOwnSlack", accountId, workspaceId),
    refreshSlackPeople: (accountId, workspaceId) =>
      respondSlack("refreshSlackPeople", accountId, workspaceId),
    // Recorded as the tab and the Members filter (`null` on Apps).
    searchSlackPeople: (accountId, workspaceId, query, show) =>
      respondSlack(
        "searchSlackPeople",
        accountId,
        workspaceId,
        query,
        show.tab,
        show.tab === "members" ? show.filter : null,
      ),
    moreSlackPeople: (accountId, workspaceId) =>
      respondSlack("moreSlackPeople", accountId, workspaceId),
    reportSlackPeopleShown: (accountId, workspaceId, shown) =>
      respondSlack("reportSlackPeopleShown", accountId, workspaceId, shown),
    matchSlackPerson: (accountId, workspaceId, personId, choice) =>
      respondSlack("matchSlackPerson", accountId, workspaceId, personId, choice),
    searchSlackChannels: (accountId, workspaceId, query) =>
      respondSlack("searchSlackChannels", accountId, workspaceId, query),
    moreSlackChannels: (accountId, workspaceId) =>
      respondSlack("moreSlackChannels", accountId, workspaceId),
    reportSlackChannelsShown: (accountId, workspaceId, shown) =>
      respondSlack("reportSlackChannelsShown", accountId, workspaceId, shown),
    linkSlackChannel: (accountId, workspaceId, slackChannelId, target) =>
      respondSlack("linkSlackChannel", accountId, workspaceId, slackChannelId, target),
    unlinkSlackChannel: (accountId, workspaceId, slackChannelId, linkId) =>
      respondSlack("unlinkSlackChannel", accountId, workspaceId, slackChannelId, linkId),
    addSlackBot: (accountId, workspaceId, slackChannelId, linkId) =>
      respondSlack("addSlackBot", accountId, workspaceId, slackChannelId, linkId),
    loadSlackAutoSync: (accountId, workspaceId) =>
      respondSlack("loadSlackAutoSync", accountId, workspaceId),
    reportSlackAutoSyncShown: (accountId, workspaceId, shown) =>
      respondSlack("reportSlackAutoSyncShown", accountId, workspaceId, shown),
    setSlackAutoSync: (accountId, workspaceId, on) =>
      respondSlack("setSlackAutoSync", accountId, workspaceId, on),
    decideSlackAutoSync: (accountId, workspaceId, slackChannelId, action) =>
      respondSlack("decideSlackAutoSync", accountId, workspaceId, slackChannelId, action),
    setSlackDmPolicy: (accountId, workspaceId, allowed) =>
      respondSlack("setSlackDmPolicy", accountId, workspaceId, allowed),
    startSlackDmSync: (accountId, workspaceId) =>
      respondSlack("startSlackDmSync", accountId, workspaceId),
    stopSlackDmSync: (accountId, workspaceId, removeCopies) =>
      respondSlack("stopSlackDmSync", accountId, workspaceId, removeCopies),
    stopChannelSlackDmSync: (accountId, workspaceId, channelId) => {
      slackCalls.push({
        name: "stopChannelSlackDmSync",
        arguments: [accountId, workspaceId, channelId],
      });
      return (
        options.stopChannelSlackDmSync?.(accountId, workspaceId, channelId) ??
        Promise.resolve({ ok: true })
      );
    },
    resumeChannelSlackDmSync: (accountId, workspaceId, channelId) => {
      slackCalls.push({
        name: "resumeChannelSlackDmSync",
        arguments: [accountId, workspaceId, channelId],
      });
      return (
        options.resumeChannelSlackDmSync?.(accountId, workspaceId, channelId) ??
        Promise.resolve({ ok: true })
      );
    },
    setSlackSharedChannels: (accountId, workspaceId, enabled) =>
      respondSlack("setSlackSharedChannels", accountId, workspaceId, enabled),
    slackLinkChoices: (accountId, workspaceId, slackChannelId) => {
      slackCalls.push({
        name: "slackLinkChoices",
        arguments: [accountId, workspaceId, slackChannelId],
      });
      return (
        options.slackLinkChoices?.(accountId, workspaceId, slackChannelId) ??
        Promise.resolve({ kind: "choices", channels: [] })
      );
    },
    onSlackChanged: (listener) => {
      slackListeners.add(listener);
      return () => slackListeners.delete(listener);
    },
    getJoin: options.getJoin ?? (() => Promise.resolve(currentJoin)),
    pasteInviteCode: (text) => respondJoin("pasteInviteCode", text),
    retryInvite: () => respondJoin("retryInvite"),
    joinWorkspace: (accountId) => respondJoin("joinWorkspace", accountId),
    dismissInvite: () => respondJoin("dismissInvite"),
    onJoinChanged: (listener) => {
      joinListeners.add(listener);
      return () => joinListeners.delete(listener);
    },
    getChannels: () => Promise.resolve(currentChannels),
    refreshChannels: () => respondChannels("refreshChannels"),
    selectChannel: (accountId, workspaceId, channelId) => {
      const shown = currentChannels.workspace;
      if (
        options.selectsListedChannels === true &&
        shown !== null &&
        shown.accountId === accountId &&
        shown.workspaceId === workspaceId &&
        shown.channels.some((channel) => channel.id === channelId)
      ) {
        currentChannels = {
          ...currentChannels,
          workspace: { ...shown, selectedChannelId: channelId },
        };
      } else if (
        options.selectsListedChannels === true &&
        shown !== null &&
        shown.accountId === accountId &&
        shown.workspaceId === workspaceId
      ) {
        const hidden = shown.hiddenConversations?.find((channel) => channel.id === channelId);
        if (hidden !== undefined) {
          currentChannels = {
            ...currentChannels,
            workspace: { ...shown, selectedChannelId: channelId, viewedChannel: hidden },
          };
        }
      }
      return respondChannels("selectChannel", accountId, workspaceId, channelId);
    },
    viewChannel: (accountId, workspaceId, channelId) =>
      respondChannels("viewChannel", accountId, workspaceId, channelId),
    createChannel: (accountId, workspaceId, name, visibility, description) =>
      // Recorded only when sent, as the window leaves it out with none.
      description === undefined
        ? respondChannels("createChannel", accountId, workspaceId, name, visibility)
        : respondChannels("createChannel", accountId, workspaceId, name, visibility, description),
    createSharedChannel: (accountId, workspaceId, name, visibility, recipientEmail) =>
      respondChannels(
        "createSharedChannel",
        accountId,
        workspaceId,
        name,
        visibility,
        recipientEmail,
      ),
    renameChannel: (accountId, workspaceId, channelId, name) =>
      respondChannels("renameChannel", accountId, workspaceId, channelId, name),
    updateChannelDescription: (accountId, workspaceId, channelId, description) =>
      respondChannels("updateChannelDescription", accountId, workspaceId, channelId, description),
    setChannelArchived: (accountId, workspaceId, channelId, archived) =>
      respondChannels("setChannelArchived", accountId, workspaceId, channelId, archived),
    browseChannels: (accountId, workspaceId) =>
      respondChannels("browseChannels", accountId, workspaceId),
    joinChannel: (accountId, workspaceId, channelId) =>
      respondChannels("joinChannel", accountId, workspaceId, channelId),
    leaveChannel: (accountId, workspaceId, channelId) =>
      respondChannels("leaveChannel", accountId, workspaceId, channelId),
    loadChannelPeople: (accountId, workspaceId, channelId) =>
      respondChannels("loadChannelPeople", accountId, workspaceId, channelId),
    loadChannelPeopleQuietly: (accountId, workspaceId, channelId) => {
      quietPeopleLoads.push({ accountId, workspaceId, channelId });
      if (options.quietPeopleLoad === "fail") {
        return Promise.reject(new Error("The main process did not answer."));
      }
      currentChannels = options.quietPeopleLoad ?? currentChannels;
      return Promise.resolve(currentChannels);
    },
    searchChannelSlackPeople: (accountId, workspaceId, channelId, query) => {
      slackPeopleSearches.push({ accountId, workspaceId, channelId, query });
      if (options.searchChannelSlackPeople !== undefined) {
        return options
          .searchChannelSlackPeople(accountId, workspaceId, channelId, query)
          .then((view) => {
            currentChannels = view;
            for (const listener of channelListeners) listener(view);
            return view;
          });
      }
      return Promise.resolve(currentChannels);
    },
    addToChannel: (accountId, workspaceId, channelId, userId) =>
      respondChannels("addToChannel", accountId, workspaceId, channelId, userId),
    removeFromChannel: (accountId, workspaceId, channelId, userId) =>
      respondChannels("removeFromChannel", accountId, workspaceId, channelId, userId),
    startConversation: (accountId, workspaceId, userIds) =>
      respondChannels("startConversation", accountId, workspaceId, userIds),
    addConversationPeople: (accountId, workspaceId, channelId, userIds, history) =>
      respondChannels(
        "addConversationPeople",
        accountId,
        workspaceId,
        channelId,
        userIds,
        history,
      ).then((view) => {
        const outcome = options.addPeopleOutcome ?? "opened";
        return { outcome: typeof outcome === "function" ? outcome(history) : outcome, view };
      }),
    hideConversation: (accountId, workspaceId, channelId) =>
      respondChannels("hideConversation", accountId, workspaceId, channelId),
    setChannelFavorite: (accountId, workspaceId, channelId, favorite) =>
      respondChannels("setChannelFavorite", accountId, workspaceId, channelId, favorite),
    loadConversationCandidates: (accountId, workspaceId) =>
      respondChannels("loadConversationCandidates", accountId, workspaceId),
    onChannelsChanged: (listener) => {
      channelListeners.add(listener);
      return () => channelListeners.delete(listener);
    },
    getMessages: () => Promise.resolve(currentMessages),
    refreshMessages: () => respondMessages("refreshMessages"),
    loadOlderMessages: (accountId, workspaceId, channelId) =>
      respondMessages("loadOlderMessages", accountId, workspaceId, channelId),
    sendMessage: (accountId, workspaceId, channelId, text, reply, draftId) => {
      sentDraftIds.push(draftId);
      return respondMessages(
        "sendMessage",
        ...withOptional([accountId, workspaceId, channelId, text], reply),
      ).then((view) => ({
        outcome: options.sendOutcome ?? "queued",
        view,
      }));
    },
    openThread: (accountId, workspaceId, channelId, parentMessageId) =>
      respondThread(
        "openThread",
        [accountId, workspaceId, channelId, parentMessageId],
        parentMessageId,
      ),
    closeThread: (accountId, workspaceId, channelId) =>
      respondThread("closeThread", [accountId, workspaceId, channelId], null),
    // As the main process does: the target numbered `id` is dropped.
    revealHandled: (accountId, workspaceId, channelId, id) => {
      const channel = currentMessages.channel;
      if (options.answerMessages?.revealHandled === undefined && channel?.reveal?.id === id) {
        const { reveal: _handled, ...rest } = channel;
        currentMessages = { ...currentMessages, channel: rest };
      }
      return respondMessages("revealHandled", accountId, workspaceId, channelId, id);
    },
    loadOlderReplies: (accountId, workspaceId, channelId, parentMessageId) =>
      respondMessages("loadOlderReplies", accountId, workspaceId, channelId, parentMessageId),
    retryUnsentMessage: (accountId, workspaceId, channelId, clientMessageId) =>
      respondMessages("retryUnsentMessage", accountId, workspaceId, channelId, clientMessageId),
    retryAllUnsent: (accountId, workspaceId, channelId) =>
      respondMessages("retryAllUnsent", accountId, workspaceId, channelId),
    deleteUnsentMessage: (accountId, workspaceId, channelId, clientMessageId) =>
      respondMessages("deleteUnsentMessage", accountId, workspaceId, channelId, clientMessageId),
    deleteGoneUnsent: (accountId, clientMessageIds) =>
      respondMessages("deleteGoneUnsent", accountId, clientMessageIds),
    editMessage: (accountId, workspaceId, channelId, messageId, text) => {
      // As the real main process does: the edit is in the answer's view,
      // saving (it never finishes here), unless the test gives the answer.
      const channel = currentMessages.channel;
      if (options.answerMessages?.editMessage === undefined && channel !== null) {
        currentMessages = {
          ...currentMessages,
          channel: {
            ...channel,
            edits: [
              ...channel.edits.filter((edit) => edit.messageId !== messageId),
              { messageId, text, status: "saving", problem: null },
            ],
          },
        };
      }
      return respondMessages("editMessage", accountId, workspaceId, channelId, messageId, text);
    },
    retryMessageEdit: (accountId, workspaceId, channelId, messageId) =>
      respondMessages("retryMessageEdit", accountId, workspaceId, channelId, messageId),
    cancelMessageEdit: (accountId, workspaceId, channelId, messageId) =>
      respondMessages("cancelMessageEdit", accountId, workspaceId, channelId, messageId),
    deleteMessage: (accountId, workspaceId, channelId, messageId) => {
      // As the real main process does: the delete is in the answer's view,
      // deleting (it never finishes here), unless the test gives the answer.
      const channel = currentMessages.channel;
      if (options.answerMessages?.deleteMessage === undefined && channel !== null) {
        currentMessages = {
          ...currentMessages,
          channel: {
            ...channel,
            deletes: [
              ...channel.deletes.filter((entry) => entry.messageId !== messageId),
              { messageId, status: "deleting", problem: null },
            ],
          },
        };
      }
      return respondMessages("deleteMessage", accountId, workspaceId, channelId, messageId);
    },
    retryMessageDelete: (accountId, workspaceId, channelId, messageId) =>
      respondMessages("retryMessageDelete", accountId, workspaceId, channelId, messageId),
    cancelMessageDelete: (accountId, workspaceId, channelId, messageId) =>
      respondMessages("cancelMessageDelete", accountId, workspaceId, channelId, messageId),
    setReaction: (accountId, workspaceId, channelId, messageId, emoji, on) =>
      respondMessages("setReaction", accountId, workspaceId, channelId, messageId, emoji, on),
    retryReaction: (accountId, workspaceId, channelId, messageId, emoji) =>
      respondMessages("retryReaction", accountId, workspaceId, channelId, messageId, emoji),
    dismissReactionFailure: (accountId, workspaceId, channelId, messageId, emoji) =>
      respondMessages(
        "dismissReactionFailure",
        accountId,
        workspaceId,
        channelId,
        messageId,
        emoji,
      ),
    removeLinkPreviews: (accountId, workspaceId, channelId, messageId, urls) =>
      respondMessages(
        "removeLinkPreviews",
        accountId,
        workspaceId,
        channelId,
        messageId,
        urls.join(" "),
      ),
    showLinkPreviews: (accountId, workspaceId, channelId, messageId) =>
      respondMessages("showLinkPreviews", accountId, workspaceId, channelId, messageId),
    retryLinkPreviewChange: (accountId, workspaceId, channelId, messageId) =>
      respondMessages("retryLinkPreviewChange", accountId, workspaceId, channelId, messageId),
    dismissLinkPreviewFailure: (accountId, workspaceId, channelId, messageId) =>
      respondMessages("dismissLinkPreviewFailure", accountId, workspaceId, channelId, messageId),
    openMessageLink: (url) => respondMessages("openMessageLink", url),
    onPlaceOpened: (listener) => {
      placeListeners.add(listener);
      return () => placeListeners.delete(listener);
    },
    openInSlack: (accountId, workspaceId, channelId, messageId) =>
      respondMessages("openInSlack", accountId, workspaceId, channelId, messageId),
    openSlackFile: (accountId, workspaceId, channelId, messageId, position) =>
      respondMessages("openSlackFile", accountId, workspaceId, channelId, messageId, position),
    retrySlackSync: (accountId, workspaceId, channelId, messageId) =>
      respondMessages("retrySlackSync", accountId, workspaceId, channelId, messageId),
    onMessagesChanged: (listener) => {
      messageListeners.add(listener);
      return () => messageListeners.delete(listener);
    },
    getLive: () => Promise.resolve(currentLive),
    refreshLive: (reason) => respondLive("refreshLive", reason),
    reportLiveUse: () => respondLive("reportLiveUse").then(() => undefined),
    reportTyping: (accountId, workspaceId, channelId, typing, parentMessageId) =>
      respondLive(
        "reportTyping",
        ...withOptional([accountId, workspaceId, channelId, typing], parentMessageId),
      ).then(() => undefined),
    onLiveChanged: (listener) => {
      liveListeners.add(listener);
      return () => liveListeners.delete(listener);
    },
    getUnread: () => Promise.resolve(currentUnread),
    reportShownPage: (page) => {
      shownPageReports.push(page);
      return Promise.resolve();
    },
    setChannelNotify: (accountId, workspaceId, channelId, setting) => {
      channelNotifyCalls.push({ accountId, workspaceId, channelId, setting });
      return Promise.resolve(currentUnread);
    },
    markUnread: (accountId, workspaceId, channelId, messageId) => {
      markUnreadCalls.push({ accountId, workspaceId, channelId, messageId });
      return Promise.resolve();
    },
    copyMessageLink: (workspaceId, channelId, messageId) => {
      copyMessageLinkCalls.push({ workspaceId, channelId, messageId });
      return Promise.resolve(options.copyMessageLinkAnswer ?? true);
    },
    onUnreadChanged: (listener) => {
      unreadListeners.add(listener);
      return () => unreadListeners.delete(listener);
    },
    getNotificationSettings: () => Promise.resolve(currentNotificationSettings),
    saveNotificationSettings: (accountId, settings) => {
      notificationSettingsCalls.push({ accountId, settings });
      currentNotificationSettings = options.answerSaveNotificationSettings ?? {
        ...currentNotificationSettings,
        accounts: currentNotificationSettings.accounts.map((account) =>
          account.accountId === accountId ? { ...account, ...settings } : account,
        ),
      };
      return Promise.resolve(currentNotificationSettings);
    },
    reloadNotificationSettings: (accountId) => {
      notificationSettingsReloads.push(accountId);
      return Promise.resolve(currentNotificationSettings);
    },
    onNotificationSettingsChanged: (listener) => {
      notificationSettingsListeners.add(listener);
      return () => notificationSettingsListeners.delete(listener);
    },
    getUpdates: () => Promise.resolve(currentUpdates),
    checkForUpdates: () => respondUpdates("checkForUpdates"),
    downloadUpdate: () => respondUpdates("downloadUpdate"),
    setAutomaticDownloads: (on) => respondUpdates("setAutomaticDownloads", on),
    installUpdate: () => respondUpdates("installUpdate"),
    onUpdatesChanged: (listener) => {
      updateListeners.add(listener);
      return () => updateListeners.delete(listener);
    },
    getReleaseNotes: () => Promise.resolve(currentReleaseNotes),
    refreshReleaseNotes: () => respondReleaseNotes("refreshReleaseNotes"),
    dismissUpdatedNotice: () => respondReleaseNotes("dismissUpdatedNotice"),
    onReleaseNotesChanged: (listener) => {
      releaseNotesListeners.add(listener);
      return () => releaseNotesListeners.delete(listener);
    },
    getAppearance: () => Promise.resolve(currentAppearance),
    setTheme: (theme) => {
      appearanceCalls.push({ name: "setTheme", theme });
      currentAppearance = { ...currentAppearance, theme };
      return Promise.resolve(currentAppearance);
    },
    setFont: (font) => {
      appearanceCalls.push({ name: "setFont", font });
      currentAppearance = { ...currentAppearance, font };
      return Promise.resolve(currentAppearance);
    },
    font: currentAppearance.font,
    onAppearanceChanged: (listener) => {
      appearanceListeners.add(listener);
      return () => appearanceListeners.delete(listener);
    },
    getMacOptions: () => {
      macOptionCalls.push({ name: "getMacOptions" });
      return Promise.resolve(currentMacOptions);
    },
    setOpenAtLogin: (open) => respondMacOptions("setOpenAtLogin", open),
    setKeepRunning: (on) => respondMacOptions("setKeepRunning", on),
    setMissionControlScene: (on) => respondMacOptions("setMissionControlScene", on),
    onMacOptionsChanged: (listener) => {
      macOptionListeners.add(listener);
      return () => macOptionListeners.delete(listener);
    },
    getTelemetry: () => {
      telemetryCalls.push({ name: "getTelemetry" });
      return Promise.resolve(currentTelemetry);
    },
    setTelemetryEnabled: (on) => {
      telemetryCalls.push({ name: "setTelemetryEnabled", on });
      currentTelemetry = {
        ...currentTelemetry,
        enabled: on,
        sessionReplayEnabled: on && currentTelemetry.sessionReplayEnabled,
      };
      return Promise.resolve(currentTelemetry);
    },
    setSessionReplayEnabled: (on) => {
      telemetryCalls.push({ name: "setSessionReplayEnabled", on });
      currentTelemetry = { ...currentTelemetry, sessionReplayEnabled: on };
      return Promise.resolve(currentTelemetry);
    },
    retryTelemetrySave: () => {
      telemetryCalls.push({ name: "retryTelemetrySave" });
      currentTelemetry = { ...currentTelemetry, notice: null };
      return Promise.resolve(currentTelemetry);
    },
    onTelemetryChanged: (listener) => {
      telemetryListeners.add(listener);
      return () => telemetryListeners.delete(listener);
    },
    getComposerChoices: () => Promise.resolve(currentComposerChoices),
    setFormattingShown: (shown) => {
      composerChoiceCalls.push({ name: "setFormattingShown", shown });
      currentComposerChoices = { ...currentComposerChoices, formattingShown: shown };
      return Promise.resolve(currentComposerChoices);
    },
    rememberEmoji: (emoji) => {
      composerChoiceCalls.push({ name: "rememberEmoji", emoji });
      currentComposerChoices = {
        ...currentComposerChoices,
        recentEmoji: [
          emoji,
          ...currentComposerChoices.recentEmoji.filter((known) => known !== emoji),
        ],
      };
      return Promise.resolve(currentComposerChoices);
    },
    onComposerChoicesChanged: (listener) => {
      composerChoiceListeners.add(listener);
      return () => composerChoiceListeners.delete(listener);
    },
    getAttachments: () => Promise.resolve(currentAttachments),
    chooseFiles: (draft) => respondAttachments("chooseFiles", draft),
    addDroppedFiles: (draft, files) =>
      respondAttachments(
        "addDroppedFiles",
        draft,
        files.map((file) => file.name),
      ),
    setAttachmentPreview: (draft, attachmentId, preview, width, height, durationMillis, pages) =>
      pages !== undefined && pages !== null
        ? respondAttachments(
            "setAttachmentPreview",
            draft,
            attachmentId,
            preview,
            width,
            height,
            durationMillis ?? null,
            pages,
          )
        : durationMillis === undefined || durationMillis === null
          ? respondAttachments("setAttachmentPreview", draft, attachmentId, preview, width, height)
          : respondAttachments(
              "setAttachmentPreview",
              draft,
              attachmentId,
              preview,
              width,
              height,
              durationMillis,
            ),
    fileHasPath: (file) => options.filesWithPaths?.includes(file.name) === true,
    readAttachmentImage: (draft, attachmentId) => {
      attachmentCalls.push({ name: "readAttachmentImage", draft, args: [attachmentId] });
      return Promise.resolve(options.attachmentImage ?? null);
    },
    removeAttachment: (draft, attachmentId) =>
      respondAttachments("removeAttachment", draft, attachmentId),
    retryAttachment: (draft, attachmentId) =>
      respondAttachments("retryAttachment", draft, attachmentId),
    dismissAttachmentNotice: (draft) => respondAttachments("dismissAttachmentNotice", draft),
    clearAttachmentsSendEnded: (draft, clientMessageId) => {
      // As the main process does: the draft's end of that send goes.
      currentAttachments = {
        ...currentAttachments,
        drafts: currentAttachments.drafts.map((shown) =>
          shown.sendEnded?.clientMessageId === clientMessageId &&
          shown.draft.channelId === draft.channelId &&
          shown.draft.parentMessageId === draft.parentMessageId
            ? { ...shown, sendEnded: null }
            : shown,
        ),
      };
      return respondAttachments("clearAttachmentsSendEnded", draft, clientMessageId);
    },
    sendWithAttachments: (draft, text, attachmentIds, alsoInChannel, draftId) => {
      sentDraftIds.push(draftId);
      return respondAttachments(
        "sendWithAttachments",
        draft,
        text,
        attachmentIds,
        alsoInChannel,
      ).then((view) => ({
        outcome: options.attachmentsSend?.outcome ?? "queued",
        clientMessageId:
          options.attachmentsSend === undefined
            ? "client-1"
            : options.attachmentsSend.clientMessageId,
        view,
      }));
    },
    onAttachmentsChanged: (listener) => {
      attachmentListeners.add(listener);
      return () => attachmentListeners.delete(listener);
    },
    getMessageFiles: () => Promise.resolve(currentMessageFiles),
    downloadMessageFile: (place) => {
      messageFileCalls.push({ name: "downloadMessageFile", place });
      return Promise.resolve(currentMessageFiles);
    },
    showDownloadedFile: (accountId, fileId) => {
      messageFileCalls.push({ name: "showDownloadedFile", accountId, fileId });
      return Promise.resolve(currentMessageFiles);
    },
    retryMessageFile: (accountId, fileId) => {
      messageFileCalls.push({ name: "retryMessageFile", accountId, fileId });
      return Promise.resolve(currentMessageFiles);
    },
    mediaPlayFailed: (accountId, fileId) => {
      messageFileCalls.push({ name: "mediaPlayFailed", accountId, fileId });
      return Promise.resolve(currentMessageFiles);
    },
    readMessagePdf: (place) => {
      messageFileCalls.push({ name: "readMessagePdf", place });
      return options.readMessagePdf?.(place) ?? Promise.resolve({ status: "unavailable" });
    },
    copyImageAt: (x, y) => {
      messageFileCalls.push({ name: "copyImageAt", x, y });
      return options.copyImageAt?.(x, y) ?? Promise.resolve(true);
    },
    pdfOpenFailed: (accountId, fileId, reason) => {
      messageFileCalls.push({ name: "pdfOpenFailed", accountId, fileId, reason });
      return Promise.resolve(currentMessageFiles);
    },
    downloadSlackFile: (place) => {
      messageFileCalls.push({ name: "downloadSlackFile", place });
      return Promise.resolve(currentMessageFiles);
    },
    showDownloadedSlackFile: (accountId, messageId, position) => {
      messageFileCalls.push({ name: "showDownloadedSlackFile", accountId, messageId, position });
      return Promise.resolve(currentMessageFiles);
    },
    onMessageFilesChanged: (listener) => {
      messageFileListeners.add(listener);
      return () => messageFileListeners.delete(listener);
    },
    titleBar: options.titleBar ?? "native",
    sidebarWidth: options.sidebarWidth ?? 300,
    setSidebarWidth: (width) => {
      sidebarWidthCalls.push(width);
      return Promise.resolve();
    },
    isFullScreen: options.isFullScreen ?? (() => Promise.resolve(false)),
    getZoom: () => Promise.resolve(zoomViewOf(zoomLevel)),
    changeZoom: (step) => {
      zoomLevel = zoomLevelAfter(zoomLevel, step);
      return Promise.resolve(zoomViewOf(zoomLevel));
    },
    onFullScreenChanged: (listener) => {
      fullScreenListeners.add(listener);
      return () => fullScreenListeners.delete(listener);
    },
    onMissionControlChanged: (listener) => {
      missionControlListeners.add(listener);
      return () => missionControlListeners.delete(listener);
    },
    onOpenSettings: (listener) => {
      openSettingsListeners.add(listener);
      return () => openSettingsListeners.delete(listener);
    },
    takeEditCommands: (commands) => {
      takenEditCommands.push(commands);
    },
    onSaveStudioEdits: (save) => {
      studioSaves.add(save);
      return () => {
        studioSaves.delete(save);
      };
    },
    onEditCommand: (listener) => {
      editCommandListeners.add(listener);
      return () => editCommandListeners.delete(listener);
    },
  };
  vi.stubGlobal("zeke", zeke);

  return {
    calls,
    push(view: AccountsViewEncoded) {
      current = view;
      for (const listener of listeners) listener(view);
    },
    pushPlaceOpened(place: OpenedPlace) {
      for (const listener of placeListeners) listener(place);
    },
    workspaceCalls,
    pushWorkspaces(view: WorkspacesViewEncoded) {
      currentWorkspaces = view;
      for (const listener of workspaceListeners) listener(view);
    },
    slackCalls,
    pushSlack(view: SlackViewEncoded) {
      currentSlack = view;
      for (const listener of slackListeners) listener(view);
    },
    workspaceStorageCalls,
    workspaceStorageGets: () => workspaceStorageGets,
    workspaceStorageListenerCount: () => workspaceStorageListeners.size,
    retentionCalls,
    pushWorkspaceStorage(view: WorkspaceStorageViewEncoded) {
      currentWorkspaceStorage = view;
      for (const listener of workspaceStorageListeners) listener(view);
    },
    customEmojiCalls,
    pushCustomEmoji(view: CustomEmojiViewEncoded) {
      currentCustomEmoji = view;
      for (const listener of customEmojiListeners) listener(view);
    },
    memberCalls,
    pushMembers(view: MembersViewEncoded) {
      currentMembers = view;
      for (const listener of memberListeners) listener(view);
    },
    channelCalls,
    quietPeopleLoads,
    slackPeopleSearches,
    pushChannels(view: ChannelsViewEncoded) {
      currentChannels = view;
      for (const listener of channelListeners) listener(view);
    },
    messageCalls,
    pushMessages(view: MessagesViewEncoded) {
      currentMessages = view;
      for (const listener of messageListeners) listener(view);
    },
    joinCalls,
    pushJoin(view: JoinViewEncoded) {
      currentJoin = view;
      for (const listener of joinListeners) listener(view);
    },
    liveCalls,
    pushLive(view: LiveViewEncoded) {
      currentLive = view;
      for (const listener of liveListeners) listener(view);
    },
    shownPageReports,
    threadCalls: threads.threadCalls,
    pushFollowedThreads: threads.pushFollowedThreads,
    inboxCalls: inbox.inboxCalls,
    pushInbox: inbox.pushInbox,
    docCalls: docs.docCalls,
    boardCardCalls: boardCards.calls,
    pushBoardCardsChanged: boardCards.pushChanged,
    docUpdates: docs.docUpdates,
    docCursors: docs.docCursors,
    closedDocSessions: docs.closedSessions,
    pushDocs: docs.pushDocs,
    pushDocSessionEvent: docs.pushDocSessionEvent,
    setDocComments: docs.setComments,
    setLinkPreviews: docs.setLinkPreviews,
    failDocVersions: docs.failVersions,
    failPublicDocLinks: docs.failPublicLinks,
    setPublicDocLinks: docs.setPublicLinks,
    holdDocVersionReads: docs.holdVersionReads,
    heldDocVersionReads: docs.heldVersionReads,
    pushDocAgentRunsChanged: docs.pushDocAgentRunsChanged,
    pushDocCommentsChanged: docs.pushDocCommentsChanged,
    spaceCalls: spaces.spaceCalls,
    /** Every call about files added to Spaces, in order. */
    addedFilesCalls: addedFiles.addedFilesCalls,
    pushAddedFiles: addedFiles.pushAddedFiles,
    pushSpaces: spaces.pushSpaces,
    searchCalls: search.searchCalls,
    openSearchResultCalls: search.openSearchResultCalls,
    stopOpeningSearch: search.stopOpening,
    drafts,
    sentDraftIds,
    pinCalls: pinsAndSaved.pinCalls,
    connectedAgentCalls: connectedAgents.connectedAgentCalls,
    connectionCalls: connections.connectionCalls,
    pushConnectionsNotice: connections.pushConnectionsNotice,
    savedCalls: pinsAndSaved.savedCalls,
    pushSavedItems: pinsAndSaved.pushSavedItems,
    pushPinsChanged: pinsAndSaved.pushPinsChanged,
    channelNotifyCalls,
    markUnreadCalls,
    copyMessageLinkCalls,
    notificationSettingsCalls,
    notificationSettingsReloads,
    pushNotificationSettings(view: NotificationSettingsViewEncoded) {
      currentNotificationSettings = view;
      for (const listener of notificationSettingsListeners) listener(view);
    },
    pushUnread(view: UnreadViewEncoded) {
      currentUnread = view;
      for (const listener of unreadListeners) listener(view);
    },
    updateCalls,
    pushUpdates(view: UpdatesViewEncoded) {
      currentUpdates = view;
      for (const listener of updateListeners) listener(view);
    },
    releaseNotesCalls,
    pushReleaseNotes(view: ReleaseNotesViewEncoded) {
      currentReleaseNotes = view;
      for (const listener of releaseNotesListeners) listener(view);
    },
    appearanceCalls,
    /** Zooms as the View menu does: the page is only resized. */
    pushZoomLevel(level: number) {
      zoomLevel = level;
      window.dispatchEvent(new Event("resize"));
    },
    pushAppearance(view: AppearanceViewEncoded) {
      currentAppearance = view;
      for (const listener of appearanceListeners) listener(view);
    },
    macOptionCalls,
    pushMacOptions(view: MacOptionsViewEncoded) {
      currentMacOptions = view;
      for (const listener of macOptionListeners) listener(view);
    },
    telemetryCalls,
    pushTelemetry(view: TelemetryViewEncoded) {
      currentTelemetry = view;
      for (const listener of telemetryListeners) listener(view);
    },
    composerChoiceCalls,
    sidebarWidthCalls,
    pushComposerChoices(view: ComposerChoicesViewEncoded) {
      currentComposerChoices = view;
      for (const listener of composerChoiceListeners) listener(view);
    },
    attachmentCalls,
    /** How many listeners follow the attachments' pushes now. */
    attachmentListenerCount: () => attachmentListeners.size,
    pushAttachments(view: AttachmentsViewEncoded) {
      currentAttachments = view;
      for (const listener of attachmentListeners) listener(view);
    },
    messageFileCalls,
    pushMessageFiles(view: MessageFilesViewEncoded) {
      currentMessageFiles = view;
      for (const listener of messageFileListeners) listener(view);
    },
    pushFullScreen(fullScreen: boolean) {
      for (const listener of fullScreenListeners) listener(fullScreen);
    },
    pushMissionControl(open: boolean) {
      for (const listener of missionControlListeners) listener(open);
    },
    /** As the main process does for the menu's Settings…; any value, as IPC could carry. */
    pushOpenSettings(section: unknown) {
      for (const listener of openSettingsListeners) listener(section);
    },
    /** The Edit menu's commands the window answers itself, each time it said so. */
    takenEditCommands,
    /** As the main process does when a taken command is chosen in the Edit menu. */
    pushEditCommand(command: EditCommand) {
      for (const listener of editCommandListeners) listener(command);
    },
    /** As the main process does before the window closes; `null` while no Studio editor is open. */
    askToSaveStudioEdits: () =>
      studioSaves.size === 0 ? null : Promise.all([...studioSaves].map((save) => save())),
    studioCalls: studio.studioCalls,
    presenter,
    setStudioSnapshot: studio.setStudioSnapshot,
    pushStudioChanged: studio.pushStudioChanged,
    pushStudioMachineWarning: studio.pushStudioMachineWarning,
    pushStudioInvalidated: studio.pushStudioInvalidated,
  };
}

/**
 * Opens Settings at Accounts the way a person does: the rail's account
 * menu, then Switch account › Manage accounts (or its Accounts row, with
 * no account yet). Resolves to the Settings page.
 */
export async function openAccountsSettings(user: UserEvent) {
  await user.click(await screen.findByRole("button", { name: "Account menu" }));
  const menu = await screen.findByRole("menu", { name: "Account menu" });
  const switcher = within(menu).queryByRole("menuitem", { name: /^Switch account/ });
  if (switcher === null) {
    await user.click(within(menu).getByRole("menuitem", { name: "Accounts" }));
  } else {
    await user.click(switcher);
    await user.click(await screen.findByRole("menuitem", { name: "Manage accounts" }));
  }
  return screen.findByRole("main", { name: "Accounts" });
}

/**
 * Opens the rail's workspace menu, then its Switch workspace submenu, the
 * way a person does. Resolves to the submenu, which lists the active
 * account's workspaces.
 */
export async function openWorkspaceSwitcher(user: UserEvent) {
  const menu = await openWorkspaceMenu(user);
  await user.click(within(menu).getByRole("menuitem", { name: "Switch workspace" }));
  // A submenu is named by its trigger.
  return screen.findByRole("menu", { name: "Switch workspace" });
}

/** Opens the rail's workspace menu the way a person does, and resolves to it. */
export async function openWorkspaceMenu(user: UserEvent) {
  await user.click(await screen.findByRole("button", { name: "Workspace menu" }));
  return screen.findByRole("menu", { name: "Workspace menu" });
}

/** Opens Members, in Settings, from the workspace menu, and resolves to its page. */
export async function openMembers(user: UserEvent) {
  const menu = await openWorkspaceMenu(user);
  await user.click(within(menu).getByRole("menuitem", { name: "Members" }));
  return screen.findByRole("main", { name: "Members" });
}

/** Chooses `item` ("Create a workspace", "Join with a code") from the rail's "+" menu. */
export async function chooseFromRailPlus(user: UserEvent, item: string) {
  await user.click(await screen.findByRole("button", { name: "Create or join" }));
  await user.click(await screen.findByRole("menuitem", { name: item }));
}

/**
 * Chooses `item` ("Rename", "Leave channel") from the channel header's
 * "Channel actions" menu, the way a person does.
 */
export async function chooseChannelAction(user: UserEvent, item: string) {
  await user.click(await screen.findByRole("button", { name: "Channel actions" }));
  await user.click(await screen.findByRole("menuitem", { name: item }));
}

/**
 * Opens the Create channel dialog from the sidebar's "Add channels" menu,
 * the way a person does.
 */
export async function openCreateChannel(user: UserEvent) {
  const sidebar = await screen.findByRole("complementary", { name: "Workspace" });
  await user.click(await within(sidebar).findByRole("button", { name: "Add channels" }));
  await user.click(await screen.findByRole("menuitem", { name: "Create a channel" }));
  return screen.findByRole("dialog", { name: "Create channel" });
}

/**
 * Opens the Browse channels page from the sidebar's row under its
 * channels, and gives back the page.
 */
export async function openBrowseChannels(user: UserEvent) {
  const sidebar = await screen.findByRole("complementary", { name: "Workspace" });
  await user.click(await within(sidebar).findByRole("button", { name: /^Browse channels/ }));
  return screen.findByRole("main", { name: "Browse channels" });
}

/**
 * jsdom has no Web Animations API; ui-sdk asks for running animations
 * before it unmounts a closed dialog. None run here. And jsdom has no
 * showPopover(), so ui-sdk renders dialogs into <body> but still sets the
 * popover attribute, which jsdom's own stylesheet hides: show popovers so
 * dialogs are in the accessibility tree.
 */
export function installDialogShims() {
  Object.defineProperty(Element.prototype, "getAnimations", {
    value: () => [],
    configurable: true,
  });
  // A menu scrolls the item the arrow keys reach into view; jsdom lays
  // nothing out, so there is nothing to scroll.
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    value: () => undefined,
    configurable: true,
  });
  document.head.append(
    Object.assign(document.createElement("style"), {
      textContent: "[popover] { display: block; }",
    }),
  );
}

/** The text of the elements an `aria-labelledby` or `aria-describedby` names, or `null` for none. */
const textOfIds = (ids: string | null) =>
  ids === null
    ? null
    : ids
        .split(" ")
        .map((id) => document.getElementById(id)?.textContent ?? "")
        .join(" ");

/**
 * A menu item as a person hears it: its name, then ", " and its
 * description when it has one (`DropdownMenuItem`'s `description`, read
 * through its `aria-labelledby` and `aria-describedby`), for comparing a
 * whole menu in order.
 */
export function menuItemWords(item: Element): string {
  const name = textOfIds(item.getAttribute("aria-labelledby")) ?? item.textContent ?? "";
  const description = textOfIds(item.getAttribute("aria-describedby"));
  return description === null ? name : `${name}, ${description}`;
}
