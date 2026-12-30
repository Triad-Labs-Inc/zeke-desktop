import type {
  AccountsViewEncoded,
  AddConversationPeopleAnswerEncoded,
  AddConversationPeopleHistory,
  AppearanceViewEncoded,
  AttachmentsSendAnswerEncoded,
  AttachmentsViewEncoded,
  ChannelNotify,
  DraftPlace,
  FontChoice,
  MessageFilePlaceView,
  MessageFilesViewEncoded,
  PdfUnopenableReason,
  SlackFilePlaceView,
  ComposerChoicesViewEncoded,
  CustomEmojiViewEncoded,
  WorkspaceStorageViewEncoded,
  MessageRetentionEstimateAnswerEncoded,
  MessageRetentionSaveAnswerEncoded,
  ChannelsViewEncoded,
  ChannelVisibility,
  GrantableRole,
  JoinViewEncoded,
  LiveViewEncoded,
  MacOptionsViewEncoded,
  TelemetryViewEncoded,
  MembersViewEncoded,
  MessageSendAnswerEncoded,
  MessagesViewEncoded,
  NotificationSettingsViewEncoded,
  ReleaseNotesViewEncoded,
  SaveNotificationSettingsRequest,
  SendReplyRequest,
  ShownPage,
  MatchSlackPersonRequest,
  SlackConnectPurpose,
  SlackLinkChoicesView,
  SlackPeopleShow,
  SlackViewEncoded,
  ThemeChoice,
  UnreadViewEncoded,
  UpdatesViewEncoded,
  WorkspacesViewEncoded,
  OpenedPlace,
} from "@zeke/shared";
import type { RetentionChoice } from "@zeke/shared/messageRetention";
import { DeckIpcChannel, type DeckZekeApi } from "./deckIpc.ts";
import { DocFileIpcChannel, type DocFileZekeApi } from "./docFileIpc.ts";
import type { StudioSavesZekeApi } from "./studioSavesIpc.ts";
import { EditMenuIpcChannel, type EditMenuZekeApi } from "./editMenuIpc.ts";
import { AddedFilesIpcChannel, type AddedFilesZekeApi } from "./addedFilesIpc.ts";
import { DocsIpcChannel, type DocsZekeApi } from "./docsIpc.ts";
import { InboxIpcChannel, type InboxZekeApi } from "./inboxIpc.ts";
import { SearchIpcChannel, type SearchZekeApi } from "./searchIpc.ts";
import { PinsIpcChannel, type PinsZekeApi } from "./pinsIpc.ts";
import { DraftsIpcChannel, type DraftsZekeApi } from "./draftsIpc.ts";
import { SavedItemsIpcChannel, type SavedItemsZekeApi } from "./savedItemsIpc.ts";
import { SpacesIpcChannel, type SpacesZekeApi } from "./spacesIpc.ts";
import { StudioIpcChannel, type StudioZekeApi } from "./studioIpc.ts";
import { StudioPublishIpcChannel, type StudioPublishZekeApi } from "./studioPublishIpc.ts";
import {
  StudioPrivateCopyIpcChannel,
  type StudioPrivateCopyZekeApi,
} from "./studioPrivateCopyIpc.ts";
import {
  StudioMachineLoadIpcChannel,
  type StudioMachineLoadZekeApi,
} from "./studioMachineLoadIpc.ts";
import type { SlidesPresenterZekeApi } from "./slidesPresenterIpc.ts";
import { ThreadsIpcChannel, type ThreadsZekeApi } from "./threadsIpc.ts";
import { WhiteboardIpcChannel, type WhiteboardZekeApi } from "./whiteboardIpc.ts";
import { WorkbookIpcChannel, type WorkbookZekeApi } from "./workbookIpc.ts";

export { deckChannels, type DeckChannel } from "./deckIpc.ts";
export { docFileChannels, type DocFileChannel } from "./docFileIpc.ts";
export { whiteboardChannels, type WhiteboardChannel } from "./whiteboardIpc.ts";
export {
  docMediaChannels,
  type DocMediaChannel,
  docsChannels,
  type DocsChannel,
} from "./docsIpc.ts";
export { inboxChannels, type InboxChannel } from "./inboxIpc.ts";
export { searchChannels, type SearchChannel } from "./searchIpc.ts";
export { pinsChannels, type PinsChannel } from "./pinsIpc.ts";
export { draftsChannels, type DraftsChannel } from "./draftsIpc.ts";
export { savedItemsChannels, type SavedItemsChannel } from "./savedItemsIpc.ts";
export { spacesChannels, type SpacesChannel } from "./spacesIpc.ts";
export { addedFilesChannels, type AddedFilesChannel } from "./addedFilesIpc.ts";
export { studioChannels, type StudioChannel } from "./studioIpc.ts";
export { studioPublishChannels, type StudioPublishChannel } from "./studioPublishIpc.ts";
export {
  studioPrivateCopyChannels,
  type StudioPrivateCopyChannel,
} from "./studioPrivateCopyIpc.ts";
export {
  studioMachineLoadChannels,
  type StudioMachineLoadChannel,
} from "./studioMachineLoadIpc.ts";
export { threadsChannels, type ThreadsChannel } from "./threadsIpc.ts";
export { workbookChannels, type WorkbookChannel } from "./workbookIpc.ts";
import type { TitleBar } from "./titleBar.ts";
import type { ZoomStep, ZoomView } from "./windowZoom.ts";

/** IPC channel names shared by the main process and the preload script. */
export const IpcChannel = {
  getAccounts: "accounts:get",
  startSignIn: "accounts:start-sign-in",
  cancelSignIn: "accounts:cancel-sign-in",
  pasteSignInCode: "accounts:paste-sign-in-code",
  checkAccounts: "accounts:check",
  signOut: "accounts:sign-out",
  /** Main to window: the accounts or the sign-in changed. */
  accountsChanged: "accounts:changed",
  getWorkspaces: "workspaces:get",
  refreshWorkspaces: "workspaces:refresh",
  createWorkspace: "workspaces:create",
  renameWorkspace: "workspaces:rename",
  deleteWorkspace: "workspaces:delete",
  setWorkspaceLinkPreviews: "workspaces:set-link-previews",
  setWorkspaceIcon: "workspaces:set-icon",
  removeWorkspaceIcon: "workspaces:remove-icon",
  selectWorkspace: "workspaces:select",
  selectAccount: "workspaces:select-account",
  /** Main to window: the workspaces, the selection or the notice changed. */
  workspacesChanged: "workspaces:changed",
  getMembers: "members:get",
  refreshMembers: "members:refresh",
  changeMemberRole: "members:change-role",
  setGuestAccessEnd: "members:set-guest-access-end",
  removeMember: "members:remove",
  leaveWorkspace: "members:leave",
  createInvite: "members:create-invite",
  sendEmailInvites: "members:send-email-invites",
  sendSlackInvites: "members:send-slack-invites",
  resendInvite: "members:resend-invite",
  regenerateInvite: "members:regenerate-invite",
  revokeInvite: "members:revoke-invite",
  copyInviteLink: "members:copy-invite-link",
  dismissInviteLink: "members:dismiss-invite-link",
  /** Main to window: the members, the invite links or the notice changed. */
  membersChanged: "members:changed",
  getCustomEmoji: "custom-emoji:get",
  refreshCustomEmoji: "custom-emoji:refresh",
  showCustomEmojiSettings: "custom-emoji:show-settings",
  addCustomEmoji: "custom-emoji:add",
  removeCustomEmoji: "custom-emoji:remove",
  importSlackEmoji: "custom-emoji:import-slack",
  dismissCustomEmojiFailure: "custom-emoji:dismiss-failure",
  /** Main to window: the custom emoji, an action's state or the notice changed. */
  customEmojiChanged: "custom-emoji:changed",
  getWorkspaceStorage: "workspace-storage:get",
  refreshWorkspaceStorage: "workspace-storage:refresh",
  showWorkspaceStorage: "workspace-storage:show",
  contactZekeAboutStorage: "workspace-storage:contact-zeke",
  /** Main to window: the selected workspace's storage changed. */
  workspaceStorageChanged: "workspace-storage:changed",
  setWorkspaceMessageRetention: "message-retention:set-workspace",
  setChannelMessageRetention: "message-retention:set-channel",
  estimateMessageRetention: "message-retention:estimate",
  getSlack: "slack:get",
  refreshSlack: "slack:refresh",
  reloadSlack: "slack:reload",
  connectSlack: "slack:connect",
  pasteSlackCode: "slack:paste-code",
  retrySlackConnect: "slack:retry-connect",
  cancelSlackConnect: "slack:cancel-connect",
  disconnectSlack: "slack:disconnect",
  connectOwnSlack: "slack:connect-own",
  disconnectOwnSlack: "slack:disconnect-own",
  refreshSlackPeople: "slack:refresh-people",
  searchSlackPeople: "slack:search-people",
  moreSlackPeople: "slack:more-people",
  reportSlackPeopleShown: "slack:report-people-shown",
  matchSlackPerson: "slack:match-person",
  searchSlackChannels: "slack:search-channels",
  reportSlackChannelsShown: "slack:report-channels-shown",
  moreSlackChannels: "slack:more-channels",
  linkSlackChannel: "slack:link-channel",
  unlinkSlackChannel: "slack:unlink-channel",
  addSlackBot: "slack:add-bot",
  loadSlackAutoSync: "slack:load-auto-sync",
  reportSlackAutoSyncShown: "slack:report-auto-sync-shown",
  setSlackAutoSync: "slack:set-auto-sync",
  decideSlackAutoSync: "slack:decide-auto-sync",
  setSlackDmPolicy: "slack:set-dm-policy",
  startSlackDmSync: "slack:start-dm-sync",
  stopSlackDmSync: "slack:stop-dm-sync",
  stopChannelSlackDmSync: "slack:stop-channel-dm-sync",
  resumeChannelSlackDmSync: "slack:resume-channel-dm-sync",
  setSlackSharedChannels: "slack:set-shared-channels",
  slackLinkChoices: "slack:link-choices",
  /** Main to window: the Slack connection, a connection's progress or the notice changed. */
  slackChanged: "slack:changed",
  getJoin: "join:get",
  pasteInviteCode: "join:paste-invite-code",
  retryInvite: "join:retry",
  joinWorkspace: "join:join",
  dismissInvite: "join:dismiss",
  /** Main to window: the pending invite or the notice changed. */
  joinChanged: "join:changed",
  getChannels: "channels:get",
  refreshChannels: "channels:refresh",
  selectChannel: "channels:select",
  viewChannel: "channels:view",
  createChannel: "channels:create",
  createSharedChannel: "channels:create-shared",
  renameChannel: "channels:rename",
  setChannelDescription: "channels:set-description",
  setChannelArchived: "channels:set-archived",
  browseChannels: "channels:browse",
  joinChannel: "channels:join",
  leaveChannel: "channels:leave",
  loadChannelPeople: "channels:load-people",
  loadChannelPeopleQuietly: "channels:load-people-quietly",
  searchChannelSlackPeople: "channels:search-slack-people",
  addToChannel: "channels:add-person",
  removeFromChannel: "channels:remove-person",
  startConversation: "channels:start-conversation",
  addConversationPeople: "channels:add-conversation-people",
  hideConversation: "channels:hide-conversation",
  setChannelFavorite: "channels:set-favorite",
  loadConversationCandidates: "channels:load-conversation-candidates",
  /** Main to window: the channels, the selected channel or the notice changed. */
  channelsChanged: "channels:changed",
  getMessages: "messages:get",
  refreshMessages: "messages:refresh",
  loadOlderMessages: "messages:load-older",
  sendMessage: "messages:send",
  openThread: "messages:open-thread",
  closeThread: "messages:close-thread",
  revealHandled: "messages:reveal-handled",
  loadOlderReplies: "messages:load-older-replies",
  retryUnsentMessage: "messages:retry-unsent",
  retryAllUnsent: "messages:retry-all-unsent",
  deleteUnsentMessage: "messages:delete-unsent",
  deleteGoneUnsent: "messages:delete-gone",
  editMessage: "messages:edit",
  retryMessageEdit: "messages:retry-edit",
  cancelMessageEdit: "messages:cancel-edit",
  deleteMessage: "messages:delete",
  retryMessageDelete: "messages:retry-delete",
  cancelMessageDelete: "messages:cancel-delete",
  setReaction: "messages:set-reaction",
  retryReaction: "messages:retry-reaction",
  dismissReactionFailure: "messages:dismiss-reaction-failure",
  removeLinkPreviews: "messages:remove-link-previews",
  showLinkPreviews: "messages:show-link-previews",
  retryLinkPreviewChange: "messages:retry-link-preview-change",
  dismissLinkPreviewFailure: "messages:dismiss-link-preview-failure",
  openMessageLink: "messages:open-link",
  /** Main to window: show a doc or a Studio thread ({@link OpenedPlace}). */
  placeOpened: "places:opened",
  openInSlack: "messages:open-in-slack",
  openSlackFile: "messages:open-slack-file",
  retrySlackSync: "messages:retry-slack-sync",
  /** Main to window: the messages of the channel on screen, or the notice, changed. */
  messagesChanged: "messages:changed",
  getLive: "live:get",
  refreshLive: "live:refresh",
  reportLiveUse: "live:report-use",
  reportTyping: "live:report-typing",
  /** Main to window: the selected workspace's connection, presence or typing changed. */
  liveChanged: "live:changed",
  getUnread: "unread:get",
  reportShownPage: "unread:report-shown-page",
  setChannelNotify: "unread:set-channel-notify",
  markUnread: "unread:mark-unread",
  copyMessageLink: "message-links:copy",
  /** Main to window: what is unread, or the "NEW" line of the channel on screen, changed. */
  unreadChanged: "unread:changed",
  getNotificationSettings: "notification-settings:get",
  saveNotificationSettings: "notification-settings:save",
  reloadNotificationSettings: "notification-settings:reload",
  /** Main to window: an account's notification settings, or a save of them, changed. */
  notificationSettingsChanged: "notification-settings:changed",
  getUpdates: "updates:get",
  checkForUpdates: "updates:check",
  downloadUpdate: "updates:download",
  setAutomaticDownloads: "updates:set-automatic-downloads",
  installUpdate: "updates:install",
  /** Main to window: a check, a download or a restart moved on, or the setting changed. */
  updatesChanged: "updates:changed",
  getReleaseNotes: "release-notes:get",
  refreshReleaseNotes: "release-notes:refresh",
  dismissUpdatedNotice: "release-notes:dismiss-updated-notice",
  /** Main to window: the release notes, the version announced or "Updated to" changed. */
  releaseNotesChanged: "release-notes:changed",
  getAppearance: "appearance:get",
  setTheme: "appearance:set-theme",
  setFont: "appearance:set-font",
  /** Main to window: the theme or the font was chosen, here or in the menu. */
  appearanceChanged: "appearance:changed",
  getMacOptions: "mac-options:get",
  setOpenAtLogin: "mac-options:set-open-at-login",
  setKeepRunning: "mac-options:set-keep-running",
  setMissionControlScene: "mac-options:set-mission-control-scene",
  /** Main to window: an option on this Mac changed. */
  macOptionsChanged: "mac-options:changed",
  getTelemetry: "telemetry:get",
  setTelemetryEnabled: "telemetry:set-enabled",
  setSessionReplayEnabled: "telemetry:set-session-replay-enabled",
  retryTelemetrySave: "telemetry:retry-save",
  /** Main to window: the diagnostics switch changed. */
  telemetryChanged: "telemetry:changed",
  getComposerChoices: "composer-choices:get",
  setFormattingShown: "composer-choices:set-formatting-shown",
  rememberEmoji: "composer-choices:remember-emoji",
  /** Main to window: the formatting row was shown or hidden, or an emoji used. */
  composerChoicesChanged: "composer-choices:changed",
  getAttachments: "attachments:get",
  chooseFiles: "attachments:choose-files",
  addFiles: "attachments:add-files",
  setAttachmentPreview: "attachments:set-preview",
  removeAttachment: "attachments:remove",
  retryAttachment: "attachments:retry",
  dismissAttachmentNotice: "attachments:dismiss-notice",
  clearAttachmentsSendEnded: "attachments:clear-send-ended",
  sendWithAttachments: "attachments:send",
  readAttachmentImage: "attachments:read-image",
  /** Main to window: an attachment was added, moved on, or left; a send with files moved on. */
  attachmentsChanged: "attachments:changed",
  getMessageFiles: "message-files:get",
  downloadMessageFile: "message-files:download",
  showDownloadedFile: "message-files:show-downloaded",
  retryMessageFile: "message-files:retry",
  mediaPlayFailed: "message-files:media-play-failed",
  readMessagePdf: "message-files:read-pdf",
  pdfOpenFailed: "message-files:pdf-open-failed",
  downloadSlackFile: "message-files:download-slack-file",
  showDownloadedSlackFile: "message-files:show-downloaded-slack-file",
  /** Main to window: a file turned out gone, its picture waits or loads again, a download moved on. */
  messageFilesChanged: "message-files:changed",
  /** Whether the sender's window is full screen; answered only for the app's page. */
  getFullScreen: "window:get-full-screen",
  getZoom: "window:get-zoom",
  changeZoom: "window:change-zoom",
  /** Copies the image under a point of the sender's page; answered only for the app's page. */
  copyImageAt: "window:copy-image-at",
  /** Main to window: the window entered or left full screen. */
  fullScreenChanged: "window:full-screen-changed",
  /** Main to window: macOS's Mission Control opened or closed over the window. */
  missionControlChanged: "window:mission-control-changed",
  /** The sidebar's new width, dragged by the person; remembered on this computer. */
  setSidebarWidth: "window:set-sidebar-width",
  /** Opens a prefilled Help & support email in the system mail app. */
  contactSupport: "support:contact",
  /** Main to window: open Settings at the section named, from the menu's Settings…. */
  openSettings: "settings:open",
  ...ThreadsIpcChannel,
  ...InboxIpcChannel,
  ...SearchIpcChannel,
  ...PinsIpcChannel,
  ...SavedItemsIpcChannel,
  ...DraftsIpcChannel,
  ...DocsIpcChannel,
  ...SpacesIpcChannel,
  ...AddedFilesIpcChannel,
  ...StudioIpcChannel,
  ...StudioPublishIpcChannel,
  ...StudioPrivateCopyIpcChannel,
  ...StudioMachineLoadIpcChannel,
  ...WorkbookIpcChannel,
  ...DeckIpcChannel,
  ...DocFileIpcChannel,
  ...WhiteboardIpcChannel,
  ...EditMenuIpcChannel,
} as const;

/**
 * The channels the window invokes for accounts; each answers with the new
 * view. `AccountsChannel` is derived from this list, so a channel added
 * here must also get a handler (`AccountsIpcHandlers` is keyed by it) and
 * none can have a handler without being registered.
 */
export const accountsChannels = [
  IpcChannel.getAccounts,
  IpcChannel.startSignIn,
  IpcChannel.cancelSignIn,
  IpcChannel.pasteSignInCode,
  IpcChannel.checkAccounts,
  IpcChannel.signOut,
] as const;

export type AccountsChannel = (typeof accountsChannels)[number];

/** The channels the window invokes for workspaces, like `accountsChannels`. */
export const workspacesChannels = [
  IpcChannel.getWorkspaces,
  IpcChannel.refreshWorkspaces,
  IpcChannel.createWorkspace,
  IpcChannel.renameWorkspace,
  IpcChannel.deleteWorkspace,
  IpcChannel.setWorkspaceLinkPreviews,
  IpcChannel.setWorkspaceIcon,
  IpcChannel.removeWorkspaceIcon,
  IpcChannel.selectWorkspace,
  IpcChannel.selectAccount,
] as const;

export type WorkspacesChannel = (typeof workspacesChannels)[number];

/** The channels the window invokes for members and invite links, like `accountsChannels`. */
export const membersChannels = [
  IpcChannel.getMembers,
  IpcChannel.refreshMembers,
  IpcChannel.changeMemberRole,
  IpcChannel.setGuestAccessEnd,
  IpcChannel.removeMember,
  IpcChannel.leaveWorkspace,
  IpcChannel.createInvite,
  IpcChannel.sendEmailInvites,
  IpcChannel.sendSlackInvites,
  IpcChannel.resendInvite,
  IpcChannel.regenerateInvite,
  IpcChannel.revokeInvite,
  IpcChannel.copyInviteLink,
  IpcChannel.dismissInviteLink,
] as const;

export type MembersChannel = (typeof membersChannels)[number];

/** The channels the window invokes for the selected workspace's Slack connection. */
export const slackChannels = [
  IpcChannel.getSlack,
  IpcChannel.refreshSlack,
  IpcChannel.reloadSlack,
  IpcChannel.connectSlack,
  IpcChannel.pasteSlackCode,
  IpcChannel.retrySlackConnect,
  IpcChannel.cancelSlackConnect,
  IpcChannel.disconnectSlack,
  IpcChannel.connectOwnSlack,
  IpcChannel.disconnectOwnSlack,
  IpcChannel.refreshSlackPeople,
  IpcChannel.searchSlackPeople,
  IpcChannel.moreSlackPeople,
  IpcChannel.reportSlackPeopleShown,
  IpcChannel.matchSlackPerson,
  IpcChannel.searchSlackChannels,
  IpcChannel.reportSlackChannelsShown,
  IpcChannel.moreSlackChannels,
  IpcChannel.linkSlackChannel,
  IpcChannel.unlinkSlackChannel,
  IpcChannel.addSlackBot,
  IpcChannel.loadSlackAutoSync,
  IpcChannel.reportSlackAutoSyncShown,
  IpcChannel.setSlackAutoSync,
  IpcChannel.decideSlackAutoSync,
  IpcChannel.setSlackDmPolicy,
  IpcChannel.startSlackDmSync,
  IpcChannel.stopSlackDmSync,
  IpcChannel.stopChannelSlackDmSync,
  IpcChannel.resumeChannelSlackDmSync,
  IpcChannel.setSlackSharedChannels,
  IpcChannel.slackLinkChoices,
] as const;

export type SlackChannel = (typeof slackChannels)[number];

/** The channels the window invokes for joining with an invite, like `accountsChannels`. */
export const joinChannels = [
  IpcChannel.getJoin,
  IpcChannel.pasteInviteCode,
  IpcChannel.retryInvite,
  IpcChannel.joinWorkspace,
  IpcChannel.dismissInvite,
] as const;

export type JoinChannel = (typeof joinChannels)[number];

/**
 * The IPC channels the window invokes for the workspace's channels (chat
 * channels, hence the doubled name), like `accountsChannels`.
 */
export const channelsChannels = [
  IpcChannel.getChannels,
  IpcChannel.refreshChannels,
  IpcChannel.selectChannel,
  IpcChannel.viewChannel,
  IpcChannel.createChannel,
  IpcChannel.createSharedChannel,
  IpcChannel.renameChannel,
  IpcChannel.setChannelDescription,
  IpcChannel.setChannelArchived,
  IpcChannel.browseChannels,
  IpcChannel.joinChannel,
  IpcChannel.leaveChannel,
  IpcChannel.loadChannelPeople,
  IpcChannel.loadChannelPeopleQuietly,
  IpcChannel.searchChannelSlackPeople,
  IpcChannel.addToChannel,
  IpcChannel.removeFromChannel,
  IpcChannel.startConversation,
  IpcChannel.addConversationPeople,
  IpcChannel.hideConversation,
  IpcChannel.setChannelFavorite,
  IpcChannel.loadConversationCandidates,
] as const;

export type ChannelsChannel = (typeof channelsChannels)[number];

/** The channels the window invokes for the messages of the channel on screen, like `accountsChannels`. */
export const messagesChannels = [
  IpcChannel.getMessages,
  IpcChannel.refreshMessages,
  IpcChannel.loadOlderMessages,
  IpcChannel.sendMessage,
  IpcChannel.openThread,
  IpcChannel.closeThread,
  IpcChannel.revealHandled,
  IpcChannel.loadOlderReplies,
  IpcChannel.retryUnsentMessage,
  IpcChannel.retryAllUnsent,
  IpcChannel.deleteUnsentMessage,
  IpcChannel.deleteGoneUnsent,
  IpcChannel.editMessage,
  IpcChannel.retryMessageEdit,
  IpcChannel.cancelMessageEdit,
  IpcChannel.deleteMessage,
  IpcChannel.retryMessageDelete,
  IpcChannel.cancelMessageDelete,
  IpcChannel.setReaction,
  IpcChannel.retryReaction,
  IpcChannel.dismissReactionFailure,
  IpcChannel.removeLinkPreviews,
  IpcChannel.showLinkPreviews,
  IpcChannel.retryLinkPreviewChange,
  IpcChannel.dismissLinkPreviewFailure,
  IpcChannel.openMessageLink,
  IpcChannel.openInSlack,
  IpcChannel.openSlackFile,
  IpcChannel.retrySlackSync,
] as const;

export type MessagesChannel = (typeof messagesChannels)[number];

/** The channels the window invokes for the live connection, like `accountsChannels`. */
export const liveChannels = [
  IpcChannel.getLive,
  IpcChannel.refreshLive,
  IpcChannel.reportLiveUse,
  IpcChannel.reportTyping,
] as const;

export type LiveChannel = (typeof liveChannels)[number];

/** The channels the window invokes for unread marks, like `accountsChannels`. */
export const unreadChannels = [
  IpcChannel.getUnread,
  IpcChannel.reportShownPage,
  IpcChannel.setChannelNotify,
  IpcChannel.markUnread,
] as const;

export type UnreadChannel = (typeof unreadChannels)[number];

/** The channels the window invokes for message links, like `accountsChannels`. */
export const messageLinksChannels = [IpcChannel.copyMessageLink] as const;

export type MessageLinksChannel = (typeof messageLinksChannels)[number];

/** The channels the window invokes for the accounts' notification settings, like `accountsChannels`. */
export const notificationSettingsChannels = [
  IpcChannel.getNotificationSettings,
  IpcChannel.saveNotificationSettings,
  IpcChannel.reloadNotificationSettings,
] as const;

export type NotificationSettingsChannel = (typeof notificationSettingsChannels)[number];

/** The channels the window invokes for updating the app, like `accountsChannels`. */
export const updatesChannels = [
  IpcChannel.getUpdates,
  IpcChannel.checkForUpdates,
  IpcChannel.downloadUpdate,
  IpcChannel.setAutomaticDownloads,
  IpcChannel.installUpdate,
] as const;

export type UpdatesChannel = (typeof updatesChannels)[number];

/** The channels the window invokes for the release notes, like `accountsChannels`. */
export const releaseNotesChannels = [
  IpcChannel.getReleaseNotes,
  IpcChannel.refreshReleaseNotes,
  IpcChannel.dismissUpdatedNotice,
] as const;

export type ReleaseNotesChannel = (typeof releaseNotesChannels)[number];

/** The channels the window invokes for the theme and the font, like `accountsChannels`. */
export const appearanceChannels = [
  IpcChannel.getAppearance,
  IpcChannel.setTheme,
  IpcChannel.setFont,
] as const;

export type AppearanceChannel = (typeof appearanceChannels)[number];

/** The channels the window invokes for Settings › General on macOS, like `accountsChannels`. */
export const macOptionsChannels = [
  IpcChannel.getMacOptions,
  IpcChannel.setOpenAtLogin,
  IpcChannel.setKeepRunning,
  IpcChannel.setMissionControlScene,
] as const;

export type MacOptionsChannel = (typeof macOptionsChannels)[number];

/** The channels the window invokes for Settings › General's diagnostics switch, like `macOptionsChannels`. */
export const telemetryChannels = [
  IpcChannel.getTelemetry,
  IpcChannel.setTelemetryEnabled,
  IpcChannel.setSessionReplayEnabled,
  IpcChannel.retryTelemetrySave,
] as const;

export type TelemetryChannel = (typeof telemetryChannels)[number];

/** The channels the window invokes for custom emoji; each answers with the whole `CustomEmojiView`. */
export const customEmojiChannels = [
  IpcChannel.getCustomEmoji,
  IpcChannel.refreshCustomEmoji,
  IpcChannel.showCustomEmojiSettings,
  IpcChannel.addCustomEmoji,
  IpcChannel.removeCustomEmoji,
  IpcChannel.importSlackEmoji,
  IpcChannel.dismissCustomEmojiFailure,
] as const;

export type CustomEmojiChannel = (typeof customEmojiChannels)[number];

/** The channels the window invokes for the workspace's storage; each answers with the whole `WorkspaceStorageView`. */
export const workspaceStorageChannels = [
  IpcChannel.getWorkspaceStorage,
  IpcChannel.refreshWorkspaceStorage,
  IpcChannel.showWorkspaceStorage,
  IpcChannel.contactZekeAboutStorage,
] as const;

export type WorkspaceStorageChannel = (typeof workspaceStorageChannels)[number];

/**
 * The channels the window invokes for "Keep messages": a change answers
 * `MessageRetentionSaveAnswer`, an estimate `MessageRetentionEstimateAnswer`.
 */
export const messageRetentionChannels = [
  IpcChannel.setWorkspaceMessageRetention,
  IpcChannel.setChannelMessageRetention,
  IpcChannel.estimateMessageRetention,
] as const;

export type MessageRetentionChannel = (typeof messageRetentionChannels)[number];

/** The channels the window invokes for the message box's choices on this computer. */
export const composerChoicesChannels = [
  IpcChannel.getComposerChoices,
  IpcChannel.setFormattingShown,
  IpcChannel.rememberEmoji,
] as const;

export type ComposerChoicesChannel = (typeof composerChoicesChannels)[number];

/** The channels the window invokes about its layout, like `accountsChannels`. */
export const windowLayoutChannels = [IpcChannel.setSidebarWidth] as const;

export type WindowLayoutChannel = (typeof windowLayoutChannels)[number];

/** The channels the window invokes for Help & support. */
export const supportChannels = [IpcChannel.contactSupport] as const;

export type SupportChannel = (typeof supportChannels)[number];

/**
 * The channels the window invokes for the files attached in the message
 * boxes. Each answers with the whole `AttachmentsView`, except
 * `sendWithAttachments` (an `AttachmentsSendAnswer`) and
 * `readAttachmentImage` (an image's bytes, or `null`).
 */
export const attachmentsChannels = [
  IpcChannel.getAttachments,
  IpcChannel.chooseFiles,
  IpcChannel.addFiles,
  IpcChannel.setAttachmentPreview,
  IpcChannel.removeAttachment,
  IpcChannel.retryAttachment,
  IpcChannel.dismissAttachmentNotice,
  IpcChannel.clearAttachmentsSendEnded,
  IpcChannel.sendWithAttachments,
  IpcChannel.readAttachmentImage,
] as const;

export type AttachmentsChannel = (typeof attachmentsChannels)[number];

/**
 * The most files one drop or paste hands over (`addDroppedFiles`): the
 * preload stops there, and the main process refuses a longer list. Past
 * the cap of `maxFilesPerMessage` they are only counted, never read.
 */
export const handedFilesMaxCount = 1000;

/**
 * The channels the window invokes for the files of saved messages; each
 * answers with the whole `MessageFilesView`. The pictures themselves are
 * not IPC: they load through `messageFileUrl` (see `messageFiles/`).
 */
export const messageFilesChannels = [
  IpcChannel.getMessageFiles,
  IpcChannel.downloadMessageFile,
  IpcChannel.showDownloadedFile,
  IpcChannel.retryMessageFile,
  IpcChannel.mediaPlayFailed,
  IpcChannel.readMessagePdf,
  IpcChannel.pdfOpenFailed,
  IpcChannel.downloadSlackFile,
  IpcChannel.showDownloadedSlackFile,
] as const;

export type MessageFilesChannel = (typeof messageFilesChannels)[number];

/**
 * What `readMessagePdf` answers: the PDF's bytes, read whole into memory
 * (never written anywhere); `gone` once the server said it no longer has
 * the file for the person (the files view says so too); `unavailable`
 * for anything else that failed (the connection, the sign-in being
 * checked, an answer that did not add up), which Try again asks again.
 */
export type MessagePdfAnswer =
  | { readonly status: "ok"; readonly bytes: Uint8Array }
  | { readonly status: "gone" }
  | { readonly status: "unavailable" };

/** Result of stopping or resuming Slack sync on a single DM conversation. */
export type SlackDmLinkActionResult =
  { readonly ok: true } | { readonly ok: false; readonly notice: string };

/** One Slack person to invite by email over IPC. */
export interface SlackInviteInput {
  readonly slackPersonId: string;
  readonly role: GrantableRole;
  readonly guestAccessEndDay: string | null;
}

/**
 * What the preload script exposes to the window as `window.zeke`. Account
 * calls answer with the whole `AccountsView`, workspace calls with the
 * whole `WorkspacesView`, members calls with the whole `MembersView`,
 * channels calls with the whole `ChannelsView`, messages calls with the
 * whole `MessagesView`, live calls with the whole `LiveView`, the unread
 * call with the whole `UnreadView`, join
 * calls with the whole `JoinView`, update calls with the whole
 * `UpdatesView`, release notes calls with the whole `ReleaseNotesView`
 * appearance calls with the whole `AppearanceView`, Mac option
 * calls with the whole `MacOptionsView` and the message box's choices
 * with the whole `ComposerChoicesView`.
 * None ever
 * holds a token, and none holds an invite code except the `MembersView`'s
 * one link just created. Problems arrive in the view's `notice`.
 *
 * Every members call that changes something names the workspace it acts
 * on, as the view's `workspace.accountId` and `workspace.workspaceId`; it
 * does nothing unless that workspace is still the one on screen, so a
 * click that lands after the selection changed cannot act on another.
 * Channels calls do the same, and also name the channel they act on, and
 * so do messages calls: a message typed in one channel is never sent to
 * another.
 */
export interface ZekeApi
  extends
    ThreadsZekeApi,
    InboxZekeApi,
    SearchZekeApi,
    PinsZekeApi,
    SavedItemsZekeApi,
    DraftsZekeApi,
    DocsZekeApi,
    SpacesZekeApi,
    AddedFilesZekeApi,
    StudioZekeApi,
    StudioPublishZekeApi,
    StudioPrivateCopyZekeApi,
    StudioMachineLoadZekeApi,
    SlidesPresenterZekeApi,
    WorkbookZekeApi,
    EditMenuZekeApi,
    StudioSavesZekeApi,
    DeckZekeApi,
    DocFileZekeApi,
    WhiteboardZekeApi {
  getAccounts(): Promise<AccountsViewEncoded>;
  /** Opens the system browser at the sign-in page. */
  startSignIn(): Promise<AccountsViewEncoded>;
  cancelSignIn(): Promise<AccountsViewEncoded>;
  /** Finishes the pending sign-in with the code the sign-in page shows. */
  pasteSignInCode(code: string): Promise<AccountsViewEncoded>;
  /** Asks the server again about every account. */
  checkAccounts(): Promise<AccountsViewEncoded>;
  signOut(accountId: string): Promise<AccountsViewEncoded>;
  /** Calls `listener` with every new view; returns a function that stops it. */
  onAccountsChanged(listener: (view: AccountsViewEncoded) => void): () => void;
  getWorkspaces(): Promise<WorkspacesViewEncoded>;
  /** Loads every signed-in account's workspaces again. */
  refreshWorkspaces(): Promise<WorkspacesViewEncoded>;
  /** Creates a workspace for the account and selects it. */
  createWorkspace(accountId: string, name: string): Promise<WorkspacesViewEncoded>;
  renameWorkspace(
    accountId: string,
    workspaceId: string,
    name: string,
  ): Promise<WorkspacesViewEncoded>;
  /** Permanently deletes a workspace (owners and admins; the server decides). */
  deleteWorkspace(accountId: string, workspaceId: string): Promise<WorkspacesViewEncoded>;
  /**
   * Turns the workspace's "Show link previews" on or off (owners and
   * admins: `canChangeLinkPreviews`; the server decides). A refusal or a
   * failure shows as the view's notice.
   */
  setWorkspaceLinkPreviews(
    accountId: string,
    workspaceId: string,
    on: boolean,
  ): Promise<WorkspacesViewEncoded>;
  /**
   * Replaces the workspace's picture with `file`, a PNG, JPEG or WebP of
   * at most `workspaceIconMaxBytes` (owners and admins:
   * `canChangeWorkspaceIcon`; the server decides). Only the file's path,
   * or a pasted image's bytes, crosses: the main process reads and checks
   * it. A refusal or a failure shows as the view's notice.
   */
  setWorkspaceIcon(
    accountId: string,
    workspaceId: string,
    file: File,
  ): Promise<WorkspacesViewEncoded>;
  /** Removes the workspace's picture (owners and admins), as `setWorkspaceIcon`. */
  removeWorkspaceIcon(accountId: string, workspaceId: string): Promise<WorkspacesViewEncoded>;
  /** Shows the workspace, reached through the account, and remembers it. */
  selectWorkspace(accountId: string, workspaceId: string): Promise<WorkspacesViewEncoded>;
  /** Switches the active account, restoring its last selected workspace if remembered. */
  selectAccount(accountId: string): Promise<WorkspacesViewEncoded>;
  /** Calls `listener` with every new view; returns a function that stops it. */
  onWorkspacesChanged(listener: (view: WorkspacesViewEncoded) => void): () => void;

  /** The people and invite links of the selected workspace. */
  getMembers(): Promise<MembersViewEncoded>;
  /** Loads the selected workspace's people and invite links again. */
  refreshMembers(): Promise<MembersViewEncoded>;
  /** Gives a person another role. Never `owner`. */
  changeMemberRole(
    accountId: string,
    workspaceId: string,
    userId: string,
    role: GrantableRole,
  ): Promise<MembersViewEncoded>;
  /**
   * Sets the day a guest's access ends, as `YYYY-MM-DD` from a date picker,
   * or clears it with `null`. Access ends at the end of that day in this
   * computer's time zone (see `CalendarDate`).
   */
  setGuestAccessEnd(
    accountId: string,
    workspaceId: string,
    userId: string,
    endDay: string | null,
  ): Promise<MembersViewEncoded>;
  removeMember(accountId: string, workspaceId: string, userId: string): Promise<MembersViewEncoded>;
  /** The person leaves the workspace; it leaves the rail and the selection moves on. */
  leaveWorkspace(accountId: string, workspaceId: string): Promise<MembersViewEncoded>;
  /**
   * Creates an invite link that gives `role`. `guestAccessEndDay` is for a
   * guest link only (`YYYY-MM-DD`, as for `setGuestAccessEnd`); pass `null`
   * otherwise. The new link shows once, in `workspace.createdInvite`.
   * `slackPersonId` names the person of Settings › Slack › Members it is
   * made for, whose row then says "Invited" while it is live.
   */
  createInvite(
    accountId: string,
    workspaceId: string,
    role: GrantableRole,
    guestAccessEndDay: string | null,
    slackPersonId?: string,
  ): Promise<MembersViewEncoded>;
  /** Sends single-use 7-day email invites to up to 50 addresses. */
  sendEmailInvites(
    accountId: string,
    workspaceId: string,
    emails: ReadonlyArray<string>,
    role: GrantableRole,
    guestAccessEndDay: string | null,
  ): Promise<MembersViewEncoded>;
  /** Sends single-use 7-day email invites to up to 50 Slack roster people. */
  sendSlackInvites(
    accountId: string,
    workspaceId: string,
    people: ReadonlyArray<SlackInviteInput>,
  ): Promise<MembersViewEncoded>;
  /** Manually resends a live email invite with a fresh link, revoking the old one. */
  resendInvite(
    accountId: string,
    workspaceId: string,
    inviteId: string,
  ): Promise<MembersViewEncoded>;
  /**
   * Swaps a live copyable link for a fresh one with the same role and guest
   * end date in one write. The new link shows once, in `workspace.createdInvite`.
   */
  regenerateInvite(
    accountId: string,
    workspaceId: string,
    inviteId: string,
  ): Promise<MembersViewEncoded>;
  revokeInvite(
    accountId: string,
    workspaceId: string,
    inviteId: string,
  ): Promise<MembersViewEncoded>;
  /** Copies the link just created to the clipboard; the window never handles the text. */
  copyInviteLink(accountId: string, workspaceId: string): Promise<MembersViewEncoded>;
  /** Forgets the link just created. */
  dismissInviteLink(accountId: string, workspaceId: string): Promise<MembersViewEncoded>;
  /** Calls `listener` with every new view; returns a function that stops it. */
  onMembersChanged(listener: (view: MembersViewEncoded) => void): () => void;

  /** The selected workspace's Slack connection. */
  getSlack(): Promise<SlackViewEncoded>;
  /** Loads it again and clears the notice, for Try again. */
  refreshSlack(): Promise<SlackViewEncoded>;
  /** Loads it again, quietly, for the window's focus: the notice stays. */
  reloadSlack(): Promise<SlackViewEncoded>;
  /**
   * Starts connecting the workspace on screen: Slack opens in the system
   * browser. Owners and admins. `sharedChannels` asks Slack for incremental
   * Slack Connect bot scopes and enables shared channels once approved.
   */
  connectSlack(
    accountId: string,
    workspaceId: string,
    sharedChannels?: boolean,
  ): Promise<SlackViewEncoded>;
  /**
   * Finishes with the code Slack's page showed, pasted; only the code is
   * read from the text. `purpose`: what the row it was pasted in connects
   * (the workspace's card, or "Your Slack account"), for a code this run
   * did not start.
   */
  pasteSlackCode(text: string, purpose?: SlackConnectPurpose): Promise<SlackViewEncoded>;
  /** Finishes again with the code a finish could not send. */
  retrySlackConnect(): Promise<SlackViewEncoded>;
  /** Stops waiting for the browser. */
  cancelSlackConnect(): Promise<SlackViewEncoded>;
  /** Disconnects the workspace on screen from Slack. Owners and admins. */
  disconnectSlack(accountId: string, workspaceId: string): Promise<SlackViewEncoded>;
  /**
   * Starts connecting the person's own Slack account: Slack opens in the
   * system browser. `emoji` also asks Slack for leave to read the
   * workspace's custom emoji; `dms` asks for personal DM sync scopes.
   */
  connectOwnSlack(
    accountId: string,
    workspaceId: string,
    emoji?: boolean,
    dms?: boolean,
  ): Promise<SlackViewEncoded>;
  /**
   * Disconnects the person's own Slack account in the workspace on screen.
   * `removeCopies` also removes their exclusive Slack-origin DM copies.
   */
  disconnectOwnSlack(
    accountId: string,
    workspaceId: string,
    removeCopies?: boolean,
  ): Promise<SlackViewEncoded>;
  /** Turns workspace "Allow direct message sync" on or off (owners and admins). */
  setSlackDmPolicy(
    accountId: string,
    workspaceId: string,
    allowed: boolean,
  ): Promise<SlackViewEncoded>;
  /** Starts personal Slack DM sync for the signed-in member. */
  startSlackDmSync(accountId: string, workspaceId: string): Promise<SlackViewEncoded>;
  /** Stops personal Slack DM sync for the signed-in member, optionally removing copies. */
  stopSlackDmSync(
    accountId: string,
    workspaceId: string,
    removeCopies: boolean,
  ): Promise<SlackViewEncoded>;
  /** Stops Slack sync on a single DM conversation (keeping its history in Zeke). */
  stopChannelSlackDmSync(
    accountId: string,
    workspaceId: string,
    channelId: string,
  ): Promise<SlackDmLinkActionResult>;
  /** Resumes Slack sync on a single DM conversation previously stopped by this member. */
  resumeChannelSlackDmSync(
    accountId: string,
    workspaceId: string,
    channelId: string,
  ): Promise<SlackDmLinkActionResult>;
  /** Turns workspace "Shared channels (Slack Connect)" on or off (owners and admins). */
  setSlackSharedChannels(
    accountId: string,
    workspaceId: string,
    enabled: boolean,
  ): Promise<SlackViewEncoded>;
  /** Reads the people from Slack again. Owners and admins. */
  refreshSlackPeople(accountId: string, workspaceId: string): Promise<SlackViewEncoded>;
  /**
   * Loads the first page of the Members tab with its filter, or of the
   * Apps tab (`show`), for a search (empty for everyone).
   */
  searchSlackPeople(
    accountId: string,
    workspaceId: string,
    query: string,
    show: SlackPeopleShow,
  ): Promise<SlackViewEncoded>;
  /** Loads the Members or Apps tab's next page. */
  moreSlackPeople(accountId: string, workspaceId: string): Promise<SlackViewEncoded>;
  /**
   * The window shows the Members or Apps tab of the workspace on screen,
   * or no longer does: hidden, the main process drops its people and
   * reloads none.
   */
  reportSlackPeopleShown(
    accountId: string,
    workspaceId: string,
    shown: boolean,
  ): Promise<SlackViewEncoded>;
  /**
   * An owner's or admin's choice for a Slack person: a member, "Not in
   * Zeke", or "Match automatically" (`MatchSlackPersonRequest`).
   */
  matchSlackPerson(
    accountId: string,
    workspaceId: string,
    personId: string,
    choice: MatchSlackPersonRequest,
  ): Promise<SlackViewEncoded>;
  /** Loads the Channels tab's first page for a search (empty for everyone). */
  searchSlackChannels(
    accountId: string,
    workspaceId: string,
    query: string,
  ): Promise<SlackViewEncoded>;
  /** Loads the Channels tab's next page. */
  moreSlackChannels(accountId: string, workspaceId: string): Promise<SlackViewEncoded>;
  /**
   * The window shows the Channels tab of the workspace on screen, or no
   * longer does: hidden, the main process drops its channels and reloads
   * none.
   */
  reportSlackChannelsShown(
    accountId: string,
    workspaceId: string,
    shown: boolean,
  ): Promise<SlackViewEncoded>;
  /**
   * Links a Slack channel (the tab's `id`) to a new channel, or to the
   * existing channel `channelId`. Owners and admins.
   */
  linkSlackChannel(
    accountId: string,
    workspaceId: string,
    slackChannelId: string,
    target: { readonly kind: "new" } | { readonly kind: "existing"; readonly channelId: string },
  ): Promise<SlackViewEncoded>;
  /**
   * Turns a Slack channel's link off; its Zeke channel stays. Owners and
   * admins. Answers once the server did: the tab and the connection load
   * again after.
   */
  unlinkSlackChannel(
    accountId: string,
    workspaceId: string,
    slackChannelId: string,
    linkId: string,
  ): Promise<SlackViewEncoded>;
  /**
   * "Add Zeke Sync": puts the Zeke Sync bot in the Slack channel of the
   * link `linkId`. Owners and admins, where the row offers it. Answers
   * once the server did: the tab and the connection load again after.
   */
  addSlackBot(
    accountId: string,
    workspaceId: string,
    slackChannelId: string,
    linkId: string,
  ): Promise<SlackViewEncoded>;
  /** Loads auto-sync's held and auto-synced channels (owners and admins). */
  loadSlackAutoSync(accountId: string, workspaceId: string): Promise<SlackViewEncoded>;
  /**
   * The window shows auto-sync's list of the workspace on screen, or no
   * longer does: hidden, the main process drops it and reloads nothing.
   */
  reportSlackAutoSyncShown(
    accountId: string,
    workspaceId: string,
    shown: boolean,
  ): Promise<SlackViewEncoded>;
  /** Turns "New Slack channels" on or off. Owners and admins. */
  setSlackAutoSync(accountId: string, workspaceId: string, on: boolean): Promise<SlackViewEncoded>;
  /**
   * Decides for a held or auto-synced Slack channel (the tab's `id`): link
   * it to the Zeke channel it clashed with (for a private one, with the
   * `key` of who would newly see its history, as confirmed), create it
   * under `name`, dismiss it, or Undo. Owners and admins. Answers once the
   * server did.
   */
  decideSlackAutoSync(
    accountId: string,
    workspaceId: string,
    slackChannelId: string,
    action:
      | { readonly kind: "link"; readonly confirmNewlySee?: string }
      | { readonly kind: "create"; readonly name: string }
      | { readonly kind: "skip" }
      | { readonly kind: "undo" },
  ): Promise<SlackViewEncoded>;
  /** The Zeke channels the link dialog may offer for a Slack channel (the tab's `id`), from the server. */
  slackLinkChoices(
    accountId: string,
    workspaceId: string,
    slackChannelId: string,
  ): Promise<SlackLinkChoicesView>;
  /** Calls `listener` with every new view; returns a function that stops it. */
  onSlackChanged(listener: (view: SlackViewEncoded) => void): () => void;

  /** The invite being joined, if any. */
  getJoin(): Promise<JoinViewEncoded>;
  /**
   * Makes the invite in pasted text the pending one: the bare code, the
   * shared link or the app link. Only the code is used, never an address.
   */
  pasteInviteCode(text: string): Promise<JoinViewEncoded>;
  /** Asks the server again about an invite it could not be asked about. */
  retryInvite(): Promise<JoinViewEncoded>;
  /** Joins the pending invite's workspace with a signed-in account, and selects it. */
  joinWorkspace(accountId: string): Promise<JoinViewEncoded>;
  /** Forgets the pending invite. */
  dismissInvite(): Promise<JoinViewEncoded>;
  /** Calls `listener` with every new view; returns a function that stops it. */
  onJoinChanged(listener: (view: JoinViewEncoded) => void): () => void;

  /** The channels of the selected workspace. */
  getChannels(): Promise<ChannelsViewEncoded>;
  /** Loads the person's channels in the selected workspace again. Shows no notice. */
  refreshChannels(): Promise<ChannelsViewEncoded>;
  /** Shows a channel the person is in, and remembers it for this workspace. */
  selectChannel(
    accountId: string,
    workspaceId: string,
    channelId: string,
  ): Promise<ChannelsViewEncoded>;
  /**
   * Creates a channel and selects it. `name` must already have the shape
   * of a channel name (see `channelNames.ts`); the main process refuses
   * any other. `description` is optional (blank is saved as none), at most
   * `channelDescriptionMaxLength` once trimmed.
   */
  createChannel(
    accountId: string,
    workspaceId: string,
    name: string,
    visibility: ChannelVisibility,
    description?: string | null,
  ): Promise<ChannelsViewEncoded>;
  /**
   * Creates a Slack Connect shared channel, invites `recipientEmail`, links
   * it to a new Zeke channel, and selects it. Owners and admins.
   */
  createSharedChannel(
    accountId: string,
    workspaceId: string,
    name: string,
    visibility: ChannelVisibility,
    recipientEmail: string,
  ): Promise<ChannelsViewEncoded>;
  renameChannel(
    accountId: string,
    workspaceId: string,
    channelId: string,
    name: string,
  ): Promise<ChannelsViewEncoded>;
  /**
   * Sets a channel's description (`null` or blank for none). The server
   * decides who may; a refusal shows as the channels notice.
   */
  updateChannelDescription(
    accountId: string,
    workspaceId: string,
    channelId: string,
    description: string | null,
  ): Promise<ChannelsViewEncoded>;
  /**
   * Archives a channel (`archived`) or brings it back. Its people stay in
   * it; while archived it is read-only. Never "general".
   */
  setChannelArchived(
    accountId: string,
    workspaceId: string,
    channelId: string,
    archived: boolean,
  ): Promise<ChannelsViewEncoded>;
  /** Loads the workspace's public channels into `workspace.browse`. */
  browseChannels(accountId: string, workspaceId: string): Promise<ChannelsViewEncoded>;
  /**
   * Shows a public channel from `workspace.browse` that the person is not
   * in, to read it without joining: it becomes `workspace.viewedChannel`
   * and `workspace.selectedChannelId`. It is not remembered. Joining it
   * (`joinChannel`) makes it one of the person's channels.
   */
  viewChannel(
    accountId: string,
    workspaceId: string,
    channelId: string,
  ): Promise<ChannelsViewEncoded>;
  /** Joins a public channel and selects it. */
  joinChannel(
    accountId: string,
    workspaceId: string,
    channelId: string,
  ): Promise<ChannelsViewEncoded>;
  /** Leaves a channel; the selection moves on. */
  leaveChannel(
    accountId: string,
    workspaceId: string,
    channelId: string,
  ): Promise<ChannelsViewEncoded>;
  /** Loads a channel's people into `workspace.people`. */
  loadChannelPeople(
    accountId: string,
    workspaceId: string,
    channelId: string,
  ): Promise<ChannelsViewEncoded>;
  /**
   * `loadChannelPeople` without clearing or setting the notice, for the
   * channel header, which loads them whenever a channel comes on screen.
   */
  loadChannelPeopleQuietly(
    accountId: string,
    workspaceId: string,
    channelId: string,
  ): Promise<ChannelsViewEncoded>;
  /**
   * Searches Slack-only people mentionable in a channel
   * (`GET …/channels/<channelId>/slack-people?query=...`) when
   * `slackPeopleHasMore` is true and merges matches into the channels view.
   */
  searchChannelSlackPeople(
    accountId: string,
    workspaceId: string,
    channelId: string,
    query: string,
  ): Promise<ChannelsViewEncoded>;
  addToChannel(
    accountId: string,
    workspaceId: string,
    channelId: string,
    userId: string,
  ): Promise<ChannelsViewEncoded>;
  removeFromChannel(
    accountId: string,
    workspaceId: string,
    channelId: string,
    userId: string,
  ): Promise<ChannelsViewEncoded>;
  /**
   * Starts the conversation of the person and `userIds` (the others, at
   * most `conversationPeopleLimit - 1`, each once), or opens the one they
   * have, and selects it. `[]` opens the person's notes. It needs the
   * server: offline the notice says so.
   */
  startConversation(
    accountId: string,
    workspaceId: string,
    userIds: ReadonlyArray<string>,
  ): Promise<ChannelsViewEncoded>;
  /**
   * Adds `userIds` to the conversation `channelId`, which makes or opens
   * the conversation of the larger set, and selects it. Ask first with
   * `history: null`: it opens that conversation if it exists, or answers
   * `needs-history-choice`, and the window then asks whether to share the
   * history and calls again with `"shared"` or `"none"`.
   */
  addConversationPeople(
    accountId: string,
    workspaceId: string,
    channelId: string,
    userIds: ReadonlyArray<string>,
    history: AddConversationPeopleHistory,
  ): Promise<AddConversationPeopleAnswerEncoded>;
  /**
   * Hides a conversation from the person's list until its next message;
   * the selection moves on. Not their notes, and not while it holds
   * unsent messages (the notice says to send or delete them first).
   */
  hideConversation(
    accountId: string,
    workspaceId: string,
    channelId: string,
  ): Promise<ChannelsViewEncoded>;
  /**
   * Stars (`favorite`) or unstars a channel or conversation the person is
   * in, shown at once and put back, with the channels notice, if the
   * server refuses.
   */
  setChannelFavorite(
    accountId: string,
    workspaceId: string,
    channelId: string,
    favorite: boolean,
  ): Promise<ChannelsViewEncoded>;
  /** Loads the people the person may message into `workspace.candidates`. */
  loadConversationCandidates(accountId: string, workspaceId: string): Promise<ChannelsViewEncoded>;
  /** Calls `listener` with every new view; returns a function that stops it. */
  onChannelsChanged(listener: (view: ChannelsViewEncoded) => void): () => void;

  /**
   * The messages of the channel on screen (the channels view's
   * `selectedChannelId`). They load by themselves when that channel
   * changes.
   */
  getMessages(): Promise<MessagesViewEncoded>;
  /**
   * Loads the newest messages of the channel on screen again; the window
   * calls it when it gets focus, in case a live notice was lost. Shows no
   * notice.
   */
  refreshMessages(): Promise<MessagesViewEncoded>;
  /** Loads the page of messages before the first one loaded; see `channel.olderStatus`. */
  loadOlderMessages(
    accountId: string,
    workspaceId: string,
    channelId: string,
  ): Promise<MessagesViewEncoded>;
  /**
   * Sends `text` (Markdown, 1 to `messageMaxLength` characters, not only
   * spaces; see `messageText.ts`) to the channel on screen as a new
   * message: the main process queues it on this computer with an id of its
   * own, answers at once with what became of it (`queued`, or why not) and
   * the view, and sends it when the server can be reached. It is always a
   * new message, even with the text of one not sent: only
   * `retryUnsentMessage` sends that again. With `reply`, it is a reply in
   * the thread open in the panel (`channel.thread`), and nothing is queued
   * once that thread is no longer the one open (`not-on-screen`).
   * `draftId` is the draft it was written as, which ends with it.
   */
  sendMessage(
    accountId: string,
    workspaceId: string,
    channelId: string,
    text: string,
    reply: SendReplyRequest | undefined,
    draftId: string | null,
  ): Promise<MessageSendAnswerEncoded>;
  /**
   * Opens the thread of `parentMessageId` (a message of `channel.messages`
   * with neither `event` nor `reply`, or the `reply.parentMessageId` of a
   * reply) in the panel beside the main list: it becomes `channel.thread`,
   * in place of any other, shows what this computer holds of it at once,
   * and loads its newest replies.
   */
  openThread(
    accountId: string,
    workspaceId: string,
    channelId: string,
    parentMessageId: string,
  ): Promise<MessagesViewEncoded>;
  /** Closes the thread panel (`channel.thread` becomes `null`). */
  closeThread(
    accountId: string,
    workspaceId: string,
    channelId: string,
  ): Promise<MessagesViewEncoded>;
  /**
   * The window acted on `channel.reveal` numbered `id` (it showed the
   * channel's page, and brought the message into view if it named one):
   * the main process drops it, so it is acted on once.
   */
  revealHandled(
    accountId: string,
    workspaceId: string,
    channelId: string,
    id: number,
  ): Promise<MessagesViewEncoded>;
  /** Loads the replies before the first one loaded of the open thread; see `thread.olderStatus`. */
  loadOlderReplies(
    accountId: string,
    workspaceId: string,
    channelId: string,
    parentMessageId: string,
  ): Promise<MessagesViewEncoded>;
  /**
   * Try again: sends the not-sent message `clientMessageId` of `channel.unsent`,
   * or of `goneUnsent` where it says `canTryAgain`, again. It carries no
   * text, so it can only ever resend that message,
   * with the id that makes the server save it at most once. It does
   * nothing for a message that is not queued in that channel, or not
   * refused.
   */
  retryUnsentMessage(
    accountId: string,
    workspaceId: string,
    channelId: string,
    clientMessageId: string,
  ): Promise<MessagesViewEncoded>;
  /**
   * Retry all, on the notice that sending is paused
   * (`channel.sendingPaused`): sending goes on in the workspace of the
   * channel on screen, and every message waiting there is sent now. It
   * does nothing from a channel that is not on screen.
   */
  retryAllUnsent(
    accountId: string,
    workspaceId: string,
    channelId: string,
  ): Promise<MessagesViewEncoded>;
  /**
   * Delete: takes the not-sent message `clientMessageId` of
   * `channel.unsent` off this computer for good. It does nothing for a
   * message that is waiting or being sent.
   */
  deleteUnsentMessage(
    accountId: string,
    workspaceId: string,
    channelId: string,
    clientMessageId: string,
  ): Promise<MessagesViewEncoded>;
  /**
   * Delete in "Messages not sent": takes the account's messages
   * `clientMessageIds` (of `goneUnsent`) off this computer for
   * good. Any other message is left alone.
   */
  deleteGoneUnsent(
    accountId: string,
    clientMessageIds: ReadonlyArray<string>,
  ): Promise<MessagesViewEncoded>;
  /**
   * Edit: saves `text` (as for `sendMessage`) as the new text of the
   * person's saved message `messageId` (one with `canEdit`, in
   * `channel.messages` or the open thread). It answers at once with the
   * view, the edit in `channel.edits` as `saving`, and goes to the server
   * by itself; once saved, the edit leaves `channel.edits` and the message
   * shows the new text with `editedAt`, in one view. It is never kept for
   * later: with no connection it turns `failed` (see `MessageEditView`).
   * Saving again while one is `saving` replaces its text, which goes once
   * the first answers. It does nothing for a channel no longer on screen,
   * a message that is not the person's, or the text it already has.
   */
  editMessage(
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
    text: string,
  ): Promise<MessagesViewEncoded>;
  /** Try again: sends the `failed` edit of `messageId` (of `channel.edits`) again. */
  retryMessageEdit(
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ): Promise<MessagesViewEncoded>;
  /**
   * Cancel: drops the `failed` edit of `messageId`, leaving the message as
   * it is; for one `saving`, drops only a newer text waiting behind it.
   */
  cancelMessageEdit(
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ): Promise<MessagesViewEncoded>;
  /**
   * Delete: deletes the saved message `messageId` (one `deleteAsOf` offers
   * Delete on, in `channel.messages` or the open thread), after the window asked the
   * person to confirm. It answers at once with the view, the delete in
   * `channel.deletes` as `deleting` and the message still shown; once the
   * server has done it, the delete leaves `channel.deletes` in the view in
   * which the message leaves the lists (or shows `deleted`, while it has
   * replies). It is never kept for later: with no connection it turns
   * `failed` (see `MessageDeleteView`). It does nothing for a channel no
   * longer on screen, a message the person may not delete, or one already
   * being deleted.
   */
  deleteMessage(
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ): Promise<MessagesViewEncoded>;
  /** Try again: sends the `failed` delete of `messageId` (of `channel.deletes`) again. */
  retryMessageDelete(
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ): Promise<MessagesViewEncoded>;
  /** Cancel: drops the `failed` delete of `messageId`, leaving the message as it is. */
  cancelMessageDelete(
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ): Promise<MessagesViewEncoded>;
  /**
   * A press of a reaction: adds (`on`) or takes back the person's `emoji`
   * on the saved message `messageId` (a written message of
   * `channel.messages` or the open thread, not deleted). It answers at once
   * with the view showing the press in the message's `reactions`; the
   * server's answer then replaces the pill with the server's own, with no
   * flicker. A newer press of the same emoji while one is out shows at
   * once and goes after it. It is never kept for later: with no
   * connection it fails, and the pill is back as it was, with a failure in
   * `channel.reactionFailures`. `emoji` is a pill's emoji as shown, or,
   * from the picker and the bar, one RGI emoji in its canonical form
   * (`reactionEmojiOf` gives it, so "❤" is sent as "❤️"); the main process
   * checks only its shape, and the server refuses one its rule does not
   * take, which shows as the failure. It does nothing for a channel no longer on screen or a message that
   * takes no reaction. A press that sends an add also counts toward the
   * bar's quick reactions (`quickReactions`).
   */
  setReaction(
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
    emoji: string,
    on: boolean,
  ): Promise<MessagesViewEncoded>;
  /** Try again: presses again the failed reaction `emoji` on `messageId` (of `channel.reactionFailures`). */
  retryReaction(
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
    emoji: string,
  ): Promise<MessagesViewEncoded>;
  /** Dismiss: drops the failure of reaction `emoji` on `messageId`, leaving the pill as it is. */
  dismissReactionFailure(
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
    emoji: string,
  ): Promise<MessagesViewEncoded>;
  /**
   * The author's Remove preview (one link, the card's ×) or Remove
   * previews (every card, More): hides the previews of the links `urls`
   * (as the previews name them, at most three) of their message
   * `messageId` for everyone. It shows at once (the cards leave the
   * message's `linkPreviews`), goes to the server apart from this call,
   * one link after another, and a failure shows in
   * `channel.linkPreviewChanges`. It needs the server: never queued.
   * Nothing for a channel no longer on screen or a message whose previews
   * the person may not change (`mayChangeLinkPreviews`).
   */
  removeLinkPreviews(
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
    urls: ReadonlyArray<string>,
  ): Promise<MessagesViewEncoded>;
  /** The author's Show previews: brings back every preview they removed of `messageId`. As {@link removeLinkPreviews}. */
  showLinkPreviews(
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ): Promise<MessagesViewEncoded>;
  /** Try again: asks again the failed Remove preview or Show previews of `messageId`. */
  retryLinkPreviewChange(
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ): Promise<MessagesViewEncoded>;
  /** Dismiss: drops the failure of `messageId`'s Remove preview or Show previews. */
  dismissLinkPreviewFailure(
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ): Promise<MessagesViewEncoded>;
  /**
   * Opens a link from a message: a message or a doc of this server in the
   * app, anything else in the system browser, after the main process checks
   * it again with `safeLinkUrl`. The window never navigates itself.
   */
  openMessageLink(url: string): Promise<MessagesViewEncoded>;
  /** Calls `listener` with each place to show; returns a function that stops it. */
  onPlaceOpened(listener: (place: OpenedPlace) => void): () => void;
  /**
   * "Open in Slack" on `messageId` of the channel on screen: the main
   * process opens the Slack address it holds for that message, and only a
   * Slack one. The window never names the address.
   */
  openInSlack(
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ): Promise<MessagesViewEncoded>;
  /**
   * "Open in Slack" on the card of the Slack file at `position` (0 to 9)
   * of `messageId` of the channel on screen: the main process opens the
   * Slack address it holds for that file, and only a Slack one. The window
   * never names the address.
   */
  openSlackFile(
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
    position: number,
  ): Promise<MessagesViewEncoded>;
  /**
   * "Try again" on `messageId`, which the person wrote and which did not
   * reach Slack (`slackNotSent`): the server sends it again as them. The
   * line goes when the message's change comes back.
   */
  retrySlackSync(
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ): Promise<MessagesViewEncoded>;
  /** Calls `listener` with every new view; returns a function that stops it. */
  onMessagesChanged(listener: (view: MessagesViewEncoded) => void): () => void;

  /** The selected workspace's live connection, presence and typing. */
  getLive(): Promise<LiveViewEncoded>;
  /**
   * The window got focus: connections waiting before their next try try
   * now, and a session the server refused is tried again. Or, with
   * `network-returned`, the browser says the network came back: every
   * connection the outage may have broken tries again, but no refused
   * session.
   */
  refreshLive(reason: "focus" | "network-returned"): Promise<LiveViewEncoded>;
  /**
   * The person used the app (a click or a key press). The window sends it
   * at most every 30 seconds; the main process tells the rooms when the
   * person comes back or goes away. It answers nothing: a change arrives
   * through `onLiveChanged`.
   */
  reportLiveUse(): Promise<void>;
  /**
   * The person is typing in the channel on screen (`typing: true`, on
   * every change of the text box while it holds text), or stopped (the box
   * emptied, or the message was sent). With `parentMessageId`, in the text
   * box of that thread's panel, not the channel's: others see it in that
   * thread only. The main process decides how often the room hears it.
   * Nothing typed crosses here. It answers nothing: a change arrives
   * through `onLiveChanged`.
   */
  reportTyping(
    accountId: string,
    workspaceId: string,
    channelId: string,
    typing: boolean,
    parentMessageId?: string,
  ): Promise<void>;
  /** Calls `listener` with every new view; returns a function that stops it. */
  onLiveChanged(listener: (view: LiveViewEncoded) => void): () => void;

  /**
   * Which channels of each workspace in the rail are unread, and where the
   * "NEW" line goes in the channel on screen. The main process marks the
   * channel on screen read by itself while the window has focus; the
   * window never asks it to.
   */
  getUnread(): Promise<UnreadViewEncoded>;
  /**
   * What the window shows (`ShownPage`): the selected channel's page,
   * only its open thread (Home's Threads view), or another page of the
   * workspace (Members). The main process marks a channel read only while
   * its page is shown, and the open thread seen while it or the channel's
   * page is, with the window focused, which the main process learns from
   * Electron itself. Answers nothing.
   */
  reportShownPage(page: ShownPage): Promise<void>;
  /**
   * Sets the person's own notification setting for a channel or
   * conversation of the workspace on screen. It shows at once in the
   * view's `notifySettings`; a refusal puts it back and shows in the
   * channels view's notice.
   */
  setChannelNotify(
    accountId: string,
    workspaceId: string,
    channelId: string,
    setting: ChannelNotify,
  ): Promise<UnreadViewEncoded>;
  /**
   * "Mark unread" on message `messageId` of the channel on screen: its read
   * position moves to just before it, and it stays unread there until the
   * person leaves the channel or sends a message in it. The view follows
   * through `onUnreadChanged`. Answers nothing.
   */
  markUnread(
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ): Promise<void>;
  /** Calls `listener` with every new view; returns a function that stops it. */
  onUnreadChanged(listener: (view: UnreadViewEncoded) => void): () => void;
  /**
   * "Copy link" on message `messageId`: the main process puts the
   * message's link (`messagePermalinks.ts`) on the clipboard, so the window
   * never builds it. Answers whether it was copied.
   */
  copyMessageLink(workspaceId: string, channelId: string, messageId: string): Promise<boolean>;

  /** Every signed-in account's notification settings. */
  getNotificationSettings(): Promise<NotificationSettingsViewEncoded>;
  /**
   * Saves an account's notification settings, whole, on the server, for
   * every workspace of the account on all its computers. Shown at once
   * with `saving`; a failure puts back what the server holds, with the
   * account's notice. Nothing is saved before the account's settings were
   * loaded (`status`), nor while a save is out.
   */
  saveNotificationSettings(
    accountId: string,
    settings: SaveNotificationSettingsRequest,
  ): Promise<NotificationSettingsViewEncoded>;
  /** Try again: loads an account's notification settings again, after a load that failed. */
  reloadNotificationSettings(accountId: string): Promise<NotificationSettingsViewEncoded>;
  /** Calls `listener` with every new view; returns a function that stops it. */
  onNotificationSettingsChanged(
    listener: (view: NotificationSettingsViewEncoded) => void,
  ): () => void;

  /** Where updating is, the version running and the setting. */
  getUpdates(): Promise<UpdatesViewEncoded>;
  /**
   * Checks for updates now, and downloads what it finds when automatic
   * downloads are on; while an update is ready, asks the feed whether it
   * is still the newest. Does nothing while a check, a download or a
   * restart is under way. The view says how it ends.
   */
  checkForUpdates(): Promise<UpdatesViewEncoded>;
  /** Downloads the version available (automatic downloads off); does nothing when none is. */
  downloadUpdate(): Promise<UpdatesViewEncoded>;
  /** Turns "Download updates automatically" on or off, for this computer. */
  setAutomaticDownloads(on: boolean): Promise<UpdatesViewEncoded>;
  /**
   * Quits and installs the update that is ready; does nothing when none
   * is. The view says `restarting` meanwhile, and gives a notice if the
   * update could not be installed.
   */
  installUpdate(): Promise<UpdatesViewEncoded>;
  /** Calls `listener` with every new view; returns a function that stops it. */
  onUpdatesChanged(listener: (view: UpdatesViewEncoded) => void): () => void;

  /** The release notes up to the version announced, and whether to say "Updated to". */
  getReleaseNotes(): Promise<ReleaseNotesViewEncoded>;
  /**
   * Fetches the published release notes again, for a copy that updates
   * itself; does nothing for any other, or while a fetch is under way.
   */
  refreshReleaseNotes(): Promise<ReleaseNotesViewEncoded>;
  /** Hides "Updated to" for good, on this computer. */
  dismissUpdatedNotice(): Promise<ReleaseNotesViewEncoded>;
  /** Calls `listener` with every new view; returns a function that stops it. */
  onReleaseNotesChanged(listener: (view: ReleaseNotesViewEncoded) => void): () => void;

  /** The theme and the font chosen on this computer. */
  getAppearance(): Promise<AppearanceViewEncoded>;
  /** Chooses the theme for this computer, for every account. */
  setTheme(theme: ThemeChoice): Promise<AppearanceViewEncoded>;
  /** Chooses the window's font for this computer, for every account. */
  setFont(font: FontChoice): Promise<AppearanceViewEncoded>;
  /**
   * The font chosen when this window opened. A constant, not a call, so
   * the first paint has it; see `fontChoice.ts`.
   */
  readonly font: FontChoice;
  /** Calls `listener` with every new view; returns a function that stops it. */
  onAppearanceChanged(listener: (view: AppearanceViewEncoded) => void): () => void;

  /** Settings › General on macOS: the login item, as macOS reports it, and keeping Zeke running. */
  getMacOptions(): Promise<MacOptionsViewEncoded>;
  /** Asks macOS to open Zeke at login, or not; only the installed app on macOS can. */
  setOpenAtLogin(open: boolean): Promise<MacOptionsViewEncoded>;
  /** Whether closing the window hides it and keeps Zeke running, on macOS. */
  setKeepRunning(on: boolean): Promise<MacOptionsViewEncoded>;
  /** Whether a scene covers the window in Mission Control, on macOS. */
  setMissionControlScene(on: boolean): Promise<MacOptionsViewEncoded>;
  /** Calls `listener` with every new view; returns a function that stops it. */
  onMacOptionsChanged(listener: (view: MacOptionsViewEncoded) => void): () => void;

  /**
   * Settings › General's diagnostics switch, and where the window sends
   * its own analytics. `available` is `false` in a build without telemetry.
   */
  getTelemetry(): Promise<TelemetryViewEncoded>;
  /** Lets Zeke send pseudonymous usage and crash diagnostics from this computer, or not. */
  setTelemetryEnabled(on: boolean): Promise<TelemetryViewEncoded>;
  /** Asks for masked session replay, or no longer; nothing changes while diagnostics are off. */
  setSessionReplayEnabled(on: boolean): Promise<TelemetryViewEncoded>;
  /** Saves both choices again, after a view whose `notice` says they were not saved. */
  retryTelemetrySave(): Promise<TelemetryViewEncoded>;
  /** Calls `listener` with every new view; returns a function that stops it. */
  onTelemetryChanged(listener: (view: TelemetryViewEncoded) => void): () => void;

  /**
   * The selected workspace's custom emoji (Settings › Emoji, and `:name:`
   * in messages and reactions). Every action names the workspace on
   * screen, does nothing once another is, and needs the server: nothing
   * is queued. Images load through `customEmojiPictureUrl`, not IPC.
   */
  getCustomEmoji(): Promise<CustomEmojiViewEncoded>;
  /** Loads the selected workspace's emoji again. */
  refreshCustomEmoji(): Promise<CustomEmojiViewEncoded>;
  /**
   * Whether Settings › Emoji is on screen: while it is, the main process
   * reads the import from Slack too, and follows one that runs.
   */
  showCustomEmojiSettings(shown: boolean): Promise<CustomEmojiViewEncoded>;
  /**
   * Adds an emoji named `name` with the image in `file` (a file chosen,
   * dropped or pasted): the preload hands its path, or its bytes when no
   * file is behind it, and the main process reads and checks it.
   */
  addCustomEmoji(
    accountId: string,
    workspaceId: string,
    name: string,
    file: File,
  ): Promise<CustomEmojiViewEncoded>;
  /** Removes an emoji (the owner and admins any, a member their own). */
  removeCustomEmoji(
    accountId: string,
    workspaceId: string,
    emojiId: string,
  ): Promise<CustomEmojiViewEncoded>;
  /** Starts importing Slack's emoji (owners and admins), or answers the one running. */
  importSlackEmoji(accountId: string, workspaceId: string): Promise<CustomEmojiViewEncoded>;
  /** Forgets the failure an action left (`add`, `remove` or `import`), as the window closes it. */
  dismissCustomEmojiFailure(which: "add" | "remove" | "import"): Promise<CustomEmojiViewEncoded>;
  /** Calls `listener` with every new view; returns a function that stops it. */
  onCustomEmojiChanged(listener: (view: CustomEmojiViewEncoded) => void): () => void;

  /**
   * The selected workspace's file storage, for Settings › Messages'
   * "Storage" row (owners and admins: the server decides). It is read only
   * while the section is on screen.
   */
  getWorkspaceStorage(): Promise<WorkspaceStorageViewEncoded>;
  /** Reads it again, while the section is on screen (the window's focus). */
  refreshWorkspaceStorage(): Promise<WorkspaceStorageViewEncoded>;
  /** Whether Settings › Messages is on screen: the storage is read only then. */
  showWorkspaceStorage(shown: boolean): Promise<WorkspaceStorageViewEncoded>;
  /**
   * Opens a mail to Zeke in the system's mail app: the storage-full line's
   * "contact Zeke". The main process opens its one address; the window
   * names none.
   */
  contactZekeAboutStorage(): Promise<WorkspaceStorageViewEncoded>;
  /** Calls `listener` with every new view; returns a function that stops it. */
  onWorkspaceStorageChanged(listener: (view: WorkspaceStorageViewEncoded) => void): () => void;

  /**
   * Sets how long the workspace keeps its messages ("Keep messages"; owners
   * and admins: `canChangeMessageRetention`, the server decides). Answers
   * whether it was saved; a refusal or a failure also shows as the
   * workspaces' notice, whose sentence the answer carries.
   */
  setWorkspaceMessageRetention(
    accountId: string,
    workspaceId: string,
    keep: RetentionChoice,
  ): Promise<MessageRetentionSaveAnswerEncoded>;
  /**
   * Sets a channel's own choice of how long it keeps messages, or `null`
   * to follow the workspace (owners and admins). As
   * `setWorkspaceMessageRetention`, with the channels' notice.
   */
  setChannelMessageRetention(
    accountId: string,
    workspaceId: string,
    channelId: string,
    keep: RetentionChoice | null,
  ): Promise<MessageRetentionSaveAnswerEncoded>;
  /**
   * What `keep` would delete now in the workspace, or in the channel
   * `channelId` when it is given, for the confirmation of a shorter
   * choice; `EstimateUnknown` when it could not be read.
   */
  estimateMessageRetention(
    accountId: string,
    workspaceId: string,
    channelId: string | null,
    keep: RetentionChoice,
  ): Promise<MessageRetentionEstimateAnswerEncoded>;

  /** The message box's choices on this computer: the formatting row, and the emoji used last. */
  getComposerChoices(): Promise<ComposerChoicesViewEncoded>;
  /** Shows or hides the formatting row in every message box, on this computer. */
  setFormattingShown(shown: boolean): Promise<ComposerChoicesViewEncoded>;
  /** Puts `emoji` first among the emoji used last. */
  rememberEmoji(emoji: string): Promise<ComposerChoicesViewEncoded>;
  /** Calls `listener` with every new view; returns a function that stops it. */
  onComposerChoicesChanged(listener: (view: ComposerChoicesViewEncoded) => void): () => void;

  /**
   * Every message box's attachments (`AttachmentsView`): per draft, the
   * files in the tray with their status and progress, what the last add
   * left out, whether the account is offline for uploads, and a send
   * waiting for its files. A draft is named by its `DraftPlace`: the
   * channel's box, or a thread's reply box with `parentMessageId`.
   */
  getAttachments(): Promise<AttachmentsViewEncoded>;
  /**
   * Opens the system's file chooser (any file, several at once) for the
   * box of `draft`, and adds what the person chose: each starts uploading
   * at once. The window never names a path.
   */
  chooseFiles(draft: DraftPlace): Promise<AttachmentsViewEncoded>;
  /**
   * Adds files dropped or pasted on the box of `draft`, in order: the
   * `File` objects themselves, which the preload turns into paths (a file
   * on the disk) or bytes (a pasted image with no file behind it, read
   * only when within `pastedFileMaxSize`, 100 MiB). A folder is not added, and the
   * view's notice says so.
   */
  addDroppedFiles(draft: DraftPlace, files: ReadonlyArray<File>): Promise<AttachmentsViewEncoded>;
  /**
   * Whether a dropped or pasted `File` is a file on the disk: the preload
   * reads its path (`webUtils.getPathForFile`), which never reaches the
   * window. A paste of plain text with only pathless files is a paste of text
   * (`filesOfPaste` in `renderer/lib/pastedFiles.ts`).
   */
  fileHasPath(file: File): boolean;
  /**
   * Hands over the preview of the image attachment `attachmentId` (its
   * `wantsPreview`): a PNG, JPEG or WebP of at most 256 KB the window drew
   * from the image's own bytes, with the image's full width and height, or
   * `null` (and `null` sizes) when it cannot make one. Its upload waits for
   * this, a few seconds at most. For a video, the preview is its poster,
   * the sizes its frame's, and `durationMillis` its length, as the
   * window's player read them (`null` when it could not). For a PDF, the
   * preview is its first page, the sizes that page's as drawn, and `pages`
   * its number of pages, as the window's reader counted them.
   */
  setAttachmentPreview(
    draft: DraftPlace,
    attachmentId: string,
    preview: ArrayBuffer | null,
    width: number | null,
    height: number | null,
    durationMillis?: number | null,
    pages?: number | null,
  ): Promise<AttachmentsViewEncoded>;
  /**
   * The bytes of the image attachment `attachmentId` (at most 32 MB), for
   * the window to make its preview from when it has no `File` of its own
   * (a file from the chooser); for a video, a sound or a PDF, the whole
   * file (at most `mediaSourceMaxSize`, 256 MiB), for its player or reader;
   * `null` otherwise, a larger one included.
   */
  readAttachmentImage(draft: DraftPlace, attachmentId: string): Promise<Uint8Array | null>;
  /** Removes an attachment: its upload stops, and the server's copy goes. */
  removeAttachment(draft: DraftPlace, attachmentId: string): Promise<AttachmentsViewEncoded>;
  /** Try again on an attachment whose upload failed. */
  retryAttachment(draft: DraftPlace, attachmentId: string): Promise<AttachmentsViewEncoded>;
  /** Clears the draft's notice of what the last add left out. */
  dismissAttachmentNotice(draft: DraftPlace): Promise<AttachmentsViewEncoded>;
  /**
   * The window took how the draft's send `clientMessageId`, which waited
   * for its files, ended (`sendEnded`): the view stops carrying it.
   */
  clearAttachmentsSendEnded(
    draft: DraftPlace,
    clientMessageId: string,
  ): Promise<AttachmentsViewEncoded>;
  /**
   * Sends `text` (it may be empty) with the attachments of `attachmentIds`
   * (those the tray shows) to the box of `draft`; `alsoInChannel` is a
   * reply box's "Also send to". `queued` clears the box as a text-only
   * send does; `waiting-for-files` keeps the text in the box, which takes
   * no other send, until the draft's `sendEnded` with this id says how it
   * ended. `draftId` as for `sendMessage`.
   */
  sendWithAttachments(
    draft: DraftPlace,
    text: string,
    attachmentIds: ReadonlyArray<string>,
    alsoInChannel: boolean,
    draftId: string | null,
  ): Promise<AttachmentsSendAnswerEncoded>;
  /** Calls `listener` with every new view; returns a function that stops it. */
  onAttachmentsChanged(listener: (view: AttachmentsViewEncoded) => void): () => void;

  /**
   * What the main process knows of the files of saved messages
   * (`MessageFilesView`): files gone, pictures waiting for the connection
   * and the `attempt` to load them again, and this run's downloads. A
   * tile's picture is an `<img>` whose address is `messageFileUrl(place,
   * "preview")` (the large view's, `"image"`), from
   * `@zeke/shared/messageFileUrls`: no call.
   */
  getMessageFiles(): Promise<MessageFilesViewEncoded>;
  /**
   * Saves the file at `place` (a file of a message the window shows) to
   * the Downloads folder and shows it in Finder. Nothing while that file's
   * download is out; another copy once it is done; Try again once it
   * failed. The file is never opened.
   */
  downloadMessageFile(place: MessageFilePlaceView): Promise<MessageFilesViewEncoded>;
  /** Shows this run's download of the file in Finder again. */
  showDownloadedFile(accountId: string, fileId: string): Promise<MessageFilesViewEncoded>;
  /** Try again on a picture that waits for the connection: it loads again now. */
  retryMessageFile(accountId: string, fileId: string): Promise<MessageFilesViewEncoded>;
  /**
   * The window's player could not play the file (its `error`): the main
   * process marks it `unplayable` for the run only if it served the bytes
   * whole; a play the connection failed marks nothing.
   */
  mediaPlayFailed(accountId: string, fileId: string): Promise<MessageFilesViewEncoded>;
  /**
   * The bytes of the PDF at `place` (a file of a message the window shows
   * whose `media` is a PDF), for the window's reader: read whole into the
   * main process's memory with the account's token and handed over, never
   * written to the disk. The window keeps them only while its reader is
   * open.
   */
  readMessagePdf(place: MessageFilePlaceView): Promise<MessagePdfAnswer>;
  /**
   * The window's reader could not open the PDF it was handed (`locked`
   * with a password, or `broken`): the main process marks it `unopenable`
   * for the run, only if it handed over the bytes whole.
   */
  pdfOpenFailed(
    accountId: string,
    fileId: string,
    reason: PdfUnopenableReason,
  ): Promise<MessageFilesViewEncoded>;
  /**
   * Saves the Slack file left in Slack at `place` (one the window shows
   * with Download, named by its message and its position) to the
   * Downloads folder, streamed from Slack through the server, and shows it
   * in Finder. As `downloadMessageFile` otherwise: nothing while it is
   * out, another copy once done, Try again once it failed or Slack asked
   * to wait.
   */
  downloadSlackFile(place: SlackFilePlaceView): Promise<MessageFilesViewEncoded>;
  /** Shows this run's download of that Slack file in Finder again. */
  showDownloadedSlackFile(
    accountId: string,
    messageId: string,
    position: number,
  ): Promise<MessageFilesViewEncoded>;
  /** Calls `listener` with every new view; returns a function that stops it. */
  onMessageFilesChanged(listener: (view: MessageFilesViewEncoded) => void): () => void;

  /**
   * The window's title bar, fixed for the window's life: `inset` on macOS,
   * where the page leaves a strip for the traffic lights, `native`
   * elsewhere. A constant, not a call, so the first paint has it; see
   * `titleBar.ts`.
   */
  readonly titleBar: TitleBar;
  /**
   * The sidebar's width when the window opened, from 240 to 360: a
   * constant, not a call, so the first paint has it; see `sidebarWidth.ts`.
   */
  readonly sidebarWidth: number;
  /** Remembers the sidebar's width on this computer, once a drag or a key changed it. */
  setSidebarWidth(width: number): Promise<void>;
  /**
   * Opens a prefilled Help & support email to `founders@triadlabs.ai` in the
   * system mail app. The main process owns the recipient and build details;
   * `topicTitle`, if passed, only refines the subject line. Returns whether
   * the mail app opened.
   */
  contactSupport(topicTitle?: string): Promise<boolean>;
  /** Whether the window is full screen, where macOS hides the traffic lights. */
  isFullScreen(): Promise<boolean>;
  /** The window's zoom, which the View menu changes too; see `windowZoom.ts`. */
  getZoom(): Promise<ZoomView>;
  /** Moves the window's zoom one step, or back to the usual size. */
  changeZoom(step: ZoomStep): Promise<ZoomView>;
  /**
   * Copies the image under the point `x`, `y` of the page (CSS pixels from
   * its top left) to the clipboard, as Electron's Copy Image does: the
   * large view's Copy image, whose picture a canvas could not read. Says
   * whether the point was valid; nothing says an image was under it.
   */
  copyImageAt(x: number, y: number): Promise<boolean>;
  /** Calls `listener` whenever the window enters or leaves full screen; returns a function that stops it. */
  onFullScreenChanged(listener: (fullScreen: boolean) => void): () => void;
  /**
   * Calls `listener` whenever Mission Control opens or closes over the
   * window, on macOS with its setting on; returns a function that stops it.
   */
  onMissionControlChanged(listener: (open: boolean) => void): () => void;
  /**
   * Calls `listener` with the section name each time the menu's Settings…
   * asks the window to open Settings; returns a function that stops it.
   * The name is `unknown`: the window checks it is one of its sections.
   */
  onOpenSettings(listener: (section: unknown) => void): () => void;
}
