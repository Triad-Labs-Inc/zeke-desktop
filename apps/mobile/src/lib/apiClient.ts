import { desktopCodeExchangePath, signOutPath } from "@zeke/shared/desktopSignIn";
import {
  docImagePath,
  docImagesPath,
  docLinkPreviewPicturePath,
  docLinkPreviewsPath,
  docLinkPreviewsResolvePath,
  docLiveCheckPath,
  docPath,
  workspaceDocsPath,
} from "@zeke/shared/docUrls";
import type { DocKind } from "@zeke/shared/docRules";
import type { InboxFilter } from "@zeke/shared/inboxFilters";
import type { RetentionChoice } from "@zeke/shared/messageRetention";
import type { ChannelNotify } from "@zeke/shared/notifySettings";
import type { DocAgentRunDetailShown, DocAgentRunShown } from "@zeke/shared/docAgentRunsView";
import { type RefusalTag, refusalStatuses } from "@zeke/shared/refusalStatuses";
import type { SavedItemStatus } from "@zeke/shared/savedItemRules";
import type { SearchFileType, SearchSort, SearchTab } from "@zeke/shared/searchQuery";
import { readDocAgentRunDetail, readDocAgentRunList } from "./docAgentRunsWire.ts";
import { serverOriginProblem } from "@zeke/shared/serverOrigins";
import type { AnsweredBoardCard, BoardCardSource } from "@zeke/board-editor/cardAnswers";
import {
  type BoardCardState,
  type BoardCardStateKind,
  readBoardCards,
  readBoardCardState,
} from "./boardCardWire.ts";
import { readInviteCode } from "./deepLinks.ts";
import { withDocKindsOnDocRoutes } from "./docKindsRoutes.ts";
import type { SignInCodeContents } from "./signInCode.ts";
import {
  type AcceptedInvite,
  type AppBadge,
  type BoardCommentAnchor,
  type Channel,
  type ChannelFavoriteSaved,
  type ChannelList,
  type ChannelMemberList,
  type ChannelNotifySaved,
  type ChannelReadPosition,
  type ChannelSequences,
  type ChannelSlackPeopleList,
  type ChannelUnreadPosition,
  type ConversationCandidateList,
  type CreatedInvite,
  type CurrentUser,
  type Doc,
  type DocComment,
  type DocCommentAnchor,
  type DocCommentList,
  type DocCommentReply,
  type DocDeleted,
  type DocDetails,
  type DocFolder,
  type DocFolderDeleted,
  type DocImageUploaded,
  type DocLinkPreviewList,
  type DocLinkPreviewResolved,
  type DocList,
  type DocLiveChecked,
  type DocRole,
  type DocShareTarget,
  type DocVersionDetail,
  type DocVersionList,
  type EmailInvitesSent,
  type FilePieceStored,
  type FilePreviewStored,
  type FileUploadCompleted,
  type FileUploadRemoved,
  type FileUploadStarted,
  type FollowedThreadList,
  type FollowedThreadsCursor,
  type FoundConversation,
  type InboxCursor,
  type InboxMessageItemKind,
  type InboxItemRead,
  type InboxMarkedAllRead,
  type InboxPage,
  isRecord,
  type InviteList,
  type InvitePreview,
  type InviteResent,
  type GrantableRole,
  type Member,
  type MemberList,
  type MessageAnswer,
  type MessageChanges,
  type MessageDeleted,
  type MessagePage,
  type MessageSent,
  type NewSession,
  type NotificationSettings,
  readAnalyticsPreference,
  type OpenedConversation,
  type PinMessageResult,
  type PinnedMessagesList,
  readPinMessageResult,
  readPinnedMessagesList,
  readSavedItem,
  readSavedItemsDueCount,
  readSavedItemsList,
  type SavedItem,
  type SavedItemsDueCount,
  type SavedItemsList,
  type DraftPick,
  type MessageDraftAnswer,
  type MessageDraftsList,
  readMessageDraftAnswer,
  readMessageDraftsList,
  readServerNotificationSettings,
  readSpaceDeleted,
  readSpaceDetails,
  readSpaceDocList,
  readSpaceFolder,
  readSpaceFolderDeleted,
  readSpaceLeft,
  readSpaceList,
  type ServerNotificationSettings,
  type SpaceDeleted,
  type SpaceDetails,
  type SpaceDocList,
  type SpaceFolder,
  type SpaceFolderDeleted,
  type SpaceLeft,
  type SpaceList,
  type PublicChannelList,
  readAcceptedInvite,
  readAppBadge,
  readChannel,
  readChannelFavoriteSaved,
  readChannelList,
  readChannelMemberList,
  readChannelNotifySaved,
  readChannelReadPosition,
  readChannelSequences,
  readChannelSlackPeopleList,
  readChannelUnreadPosition,
  readConversationCandidateList,
  readCreatedInvite,
  readCurrentUser,
  readDoc,
  readDocComment,
  readDocCommentList,
  readDocCommentReply,
  readDocDeleted,
  readDocDetails,
  readDocFolder,
  readDocFolderDeleted,
  readDocImageUploaded,
  readDocLinkPreviewList,
  readDocLinkPreviewResolved,
  readDocList,
  readDocLiveChecked,
  readDocVersionDetail,
  readDocVersionList,
  readEmailInvitesSent,
  readFilePieceStored,
  readFilePreviewStored,
  readFileUploadCompleted,
  readFileUploadRemoved,
  readFileUploadStarted,
  readFollowedThreadList,
  readFoundConversation,
  readInboxItemRead,
  readInboxMarkedAllRead,
  readInboxPage,
  readInviteList,
  readInvitePreview,
  readInviteResent,
  readMember,
  readMemberList,
  readMessageAnswer,
  readMessageChanges,
  readMessageDeleted,
  readMessagePage,
  readMessageSent,
  readNewSession,
  readOpenedConversation,
  readPublicChannelList,
  readSearchResults,
  readSlackChannelLinked,
  readSlackChannelsPage,
  readSlackChannelUnlinked,
  readSlackConnectFinished,
  readSlackConnection,
  readSlackConnectStarted,
  readSlackDmLinkUpdated,
  readSlackLinkChoices,
  readSlackPeoplePage,
  readSlackSyncRetried,
  readTagOnly,
  readUnsentUploadsRemoved,
  readThreadFollowState,
  readThreadPage,
  readThreadReadPosition,
  readWorkspace,
  readWorkspaceList,
  readWorkspacePublicDocLinks,
  readWorkspaceStorage,
  type SearchCursor,
  type SearchResults,
  type SlackChannelLinked,
  type SlackChannelsPage,
  type SlackChannelUnlinked,
  type SlackConnectFinished,
  type SlackConnection,
  type SlackConnectStarted,
  type SlackDmLinkUpdated,
  type SlackLinkChoices,
  type SlackPeoplePerson,
  type SlackSyncRetried,
  type TagOnly,
  type ThreadFollowState,
  type ThreadPage,
  type ThreadReadPosition,
  type UnsentUploadsRemoved,
  type Workspace,
  type WorkspaceList,
  type WorkspacePublicDocLinks,
  type WorkspaceStorage,
} from "./wire.ts";

/**
 * The app's calls to its server, as plain promises that never reject: each
 * resolves with the value or with an {@link ApiFailure} that says what the
 * screen can do about it. It follows the desktop app's transport
 * (`apps/desktop/src/main/serverApi/transport.ts`):
 *
 * - every request says `origin: <scheme>:/`, which Better Auth checks
 *   against its trusted origins (`appTrustedOrigins`), and sends no cookies;
 * - every request that changes something says `content-type:
 *   application/json`, the server's CSRF rule, even with an empty body;
 * - a signed-in request carries `authorization: Bearer <token>`;
 * - only a 401 says the token is dead; a 400, 403, 404, 409 or 429 is our
 *   server's refusal only when its body carries the tag `refusalStatuses`
 *   pairs with that status, so a proxy's error page is never mistaken for
 *   one.
 *
 * Paths stay here, written once; later screens add their calls beside these.
 * Nothing here logs a token, a code or a body.
 */

/** `workspacePath` in `Workspaces.ts`: each id percent-encoded into its own segment. */
const workspacePath = (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}`;

const channelPath = (workspaceId: string, channelId: string) =>
  `${workspacePath(workspaceId)}/channels/${encodeURIComponent(channelId)}`;

/** `channelMessagesPath` in `Messages.ts`. */
const messagesPath = (workspaceId: string, channelId: string) =>
  `${channelPath(workspaceId, channelId)}/messages`;

const oneMessagePath = (workspaceId: string, channelId: string, messageId: string) =>
  `${messagesPath(workspaceId, channelId)}/${encodeURIComponent(messageId)}`;

/** `channelFilesPath` and `channelFilePath` in `MessageFiles.ts`. */
const channelFilesPath = (workspaceId: string, channelId: string) =>
  `${channelPath(workspaceId, channelId)}/files`;

const oneFilePath = (workspaceId: string, channelId: string, fileId: string) =>
  `${channelFilesPath(workspaceId, channelId)}/${encodeURIComponent(fileId)}`;

/**
 * `path` with the query `parameters` hold, in their order, leaving out the
 * ones that are `undefined`: `withQuery` in `Messages.ts`, whose paths the
 * server checks name by name.
 */
const withQuery = (
  path: string,
  parameters: ReadonlyArray<readonly [string, number | undefined]>,
) => {
  const query = new URLSearchParams();
  for (const [name, value] of parameters) {
    if (value !== undefined) {
      query.set(name, String(value));
    }
  }
  const text = query.toString();
  return text === "" ? path : `${path}?${text}`;
};

/** A page of a channel's messages by position: the newest, the one before a position, or every one after it. */
export type PositionPage =
  | { readonly limit?: number }
  | { readonly beforePosition: number; readonly limit?: number }
  | { readonly afterPosition: number; readonly limit?: number };

/** The server paths of `@zeke/shared` this file calls, from Effect-free modules or copied with their source named. */
export const apiPaths = {
  /** `currentUserPath` in `CurrentUser.ts`. */
  currentUser: "/api/me",
  /** `workspacesPath` in `Workspaces.ts`. */
  workspaces: "/api/workspaces",
  /** `invitePreviewPath` in `Invites.ts`. */
  invitePreview: "/api/invites/preview",
  /** `acceptInvitePath` in `Invites.ts`. */
  acceptInvite: "/api/invites/accept",
  codeExchange: desktopCodeExchangePath,
  signOut: signOutPath,
  /** `workspaceChannelsPath` in `Channels.ts`. */
  channels: (workspaceId: string) => `${workspacePath(workspaceId)}/channels`,
  /** `channelSequencesPath` in `Messages.ts`, without positions. */
  channelSequences: (workspaceId: string) => `${workspacePath(workspaceId)}/channel-sequences`,
  /** `channelFavoritePath` in `Channels.ts`. */
  channelFavorite: (workspaceId: string, channelId: string) =>
    `${channelPath(workspaceId, channelId)}/favorite`,
  /** `workspacePath` in `Workspaces.ts`: `PATCH` renames the workspace. */
  workspace: workspacePath,
  /** `workspaceLinkPreviewsPath` in `Workspaces.ts`. */
  workspaceLinkPreviews: (workspaceId: string) => `${workspacePath(workspaceId)}/link-previews`,
  /** `workspaceStoragePath` in `WorkspaceStorage.ts`. */
  workspaceStorage: (workspaceId: string) => `${workspacePath(workspaceId)}/storage`,
  /** `workspaceMessageRetentionPath` in `MessageRetentionRoutes.ts`. */
  workspaceMessageRetention: (workspaceId: string) =>
    `${workspacePath(workspaceId)}/message-retention`,
  /** `channelMessageRetentionPath` in `MessageRetentionRoutes.ts`. */
  channelMessageRetention: (workspaceId: string, channelId: string) =>
    `${channelPath(workspaceId, channelId)}/message-retention`,
  /** `workspaceMembersPath` in `WorkspaceMembers.ts`. */
  members: (workspaceId: string) => `${workspacePath(workspaceId)}/members`,
  /** `workspaceMemberPath` in `WorkspaceMembers.ts`: `PATCH` changes one, `DELETE` removes them. */
  member: (workspaceId: string, userId: string) =>
    `${workspacePath(workspaceId)}/members/${encodeURIComponent(userId)}`,
  /** `leaveWorkspacePath` in `WorkspaceMembers.ts`. */
  leaveWorkspace: (workspaceId: string) => `${workspacePath(workspaceId)}/leave`,
  /** `conversationCandidatesPath` in `Conversations.ts`. */
  conversationCandidates: (workspaceId: string) =>
    `${workspacePath(workspaceId)}/conversation-candidates`,
  /** `conversationsPath` in `Conversations.ts`. */
  conversations: (workspaceId: string) => `${workspacePath(workspaceId)}/conversations`,
  /** `findConversationPath` in `Conversations.ts`. */
  findConversation: (workspaceId: string) => `${workspacePath(workspaceId)}/conversations/find`,
  /** `hideConversationPath` in `Conversations.ts`. */
  hideConversation: (workspaceId: string, channelId: string) =>
    `${workspacePath(workspaceId)}/conversations/${encodeURIComponent(channelId)}/hide`,
  /** `liveSocketPath` in `Live.ts`. */
  liveSocket: (workspaceId: string) => `${workspacePath(workspaceId)}/live`,
  /** `liveCheckPath` in `Live.ts`. */
  liveCheck: (workspaceId: string) => `${workspacePath(workspaceId)}/live/check`,
  /** `channelPath` in `Channels.ts`: `PATCH` renames the channel. */
  channel: channelPath,
  /** `channelDescriptionPath` in `Channels.ts`. */
  channelDescription: (workspaceId: string, channelId: string) =>
    `${channelPath(workspaceId, channelId)}/description`,
  /** `channelArchivePath` in `Channels.ts`. */
  channelArchive: (workspaceId: string, channelId: string) =>
    `${channelPath(workspaceId, channelId)}/archive`,
  /** `leaveChannelPath` in `Channels.ts`. */
  leaveChannel: (workspaceId: string, channelId: string) =>
    `${channelPath(workspaceId, channelId)}/leave`,
  /** `channelMemberPath` in `Channels.ts`. */
  channelMember: (workspaceId: string, channelId: string, userId: string) =>
    `${channelPath(workspaceId, channelId)}/members/${encodeURIComponent(userId)}`,
  /** `workspaceInvitesPath` in `Invites.ts`. */
  invites: (workspaceId: string) => `${workspacePath(workspaceId)}/invites`,
  /** `workspaceInvitePath` in `Invites.ts`. */
  invite: (workspaceId: string, inviteId: string) =>
    `${workspacePath(workspaceId)}/invites/${encodeURIComponent(inviteId)}`,
  /** `workspaceEmailInvitesPath` in `Invites.ts`. */
  emailInvites: (workspaceId: string) => `${workspacePath(workspaceId)}/invites/email`,
  /** `workspaceInviteResendPath` in `Invites.ts`. */
  inviteResend: (workspaceId: string, inviteId: string) =>
    `${workspacePath(workspaceId)}/invites/${encodeURIComponent(inviteId)}/resend`,
  /** `workspaceInviteRegeneratePath` in `Invites.ts`. */
  inviteRegenerate: (workspaceId: string, inviteId: string) =>
    `${workspacePath(workspaceId)}/invites/${encodeURIComponent(inviteId)}/regenerate`,
  /** `workspaceSlackPath` in `Slack.ts`: `GET` answers the connection. */
  slack: (workspaceId: string) => `${workspacePath(workspaceId)}/slack`,
  /** `workspaceSlackConnectPath` in `Slack.ts`. */
  slackConnect: (workspaceId: string) => `${workspacePath(workspaceId)}/slack/connect`,
  /** `workspaceSlackAccountDisconnectPath` in `Slack.ts`. */
  slackAccountDisconnect: (workspaceId: string) =>
    `${workspacePath(workspaceId)}/slack/account/disconnect`,
  /** `workspaceSlackRefreshPath` in `Slack.ts`. */
  slackRefresh: (workspaceId: string) => `${workspacePath(workspaceId)}/slack/refresh`,
  /** `workspaceSlackChannelsPath` in `Slack.ts`, with `query` and `cursor` left out when empty. */
  slackChannels: (workspaceId: string, page: SlackChannelsQuery = {}) => {
    const query = new URLSearchParams();
    if (page.query !== undefined && page.query !== "") {
      query.set("query", page.query);
    }
    if (page.cursor !== undefined && page.cursor !== null) {
      query.set("cursor", page.cursor);
    }
    const text = query.toString();
    const path = `${workspacePath(workspaceId)}/slack/channels`;
    return text === "" ? path : `${path}?${text}`;
  },
  /** `workspaceSlackLinksPath` in `Slack.ts`. */
  slackLinks: (workspaceId: string) => `${workspacePath(workspaceId)}/slack/links`,
  /** `workspaceSlackLinkPath` in `Slack.ts`. */
  slackLink: (workspaceId: string, linkId: string) =>
    `${workspacePath(workspaceId)}/slack/links/${encodeURIComponent(linkId)}`,
  /** `workspaceSlackLinkChoicesPath` in `Slack.ts`. */
  slackLinkChoices: (workspaceId: string, slackChannelId: string) =>
    `${workspacePath(workspaceId)}/slack/link-choices?${new URLSearchParams({ slackChannelId }).toString()}`,
  /** `workspaceSlackDmsStartPath` in `Slack.ts`. */
  slackDmsStart: (workspaceId: string) => `${workspacePath(workspaceId)}/slack/dms/start`,
  /** `workspaceSlackDmsStopPath` in `Slack.ts`. */
  slackDmsStop: (workspaceId: string) => `${workspacePath(workspaceId)}/slack/dms/stop`,
  /** `workspaceSlackDmStopPath` in `Slack.ts`. */
  slackDmStop: (workspaceId: string, channelId: string) =>
    `${workspacePath(workspaceId)}/slack/dms/${encodeURIComponent(channelId)}/stop`,
  /** `workspaceSlackDmResumePath` in `Slack.ts`. */
  slackDmResume: (workspaceId: string, channelId: string) =>
    `${workspacePath(workspaceId)}/slack/dms/${encodeURIComponent(channelId)}/resume`,
  /** `slackConnectFinishPath` in `Slack.ts`. */
  slackConnectFinish: "/api/slack/connect/finish",
  /** `publicChannelsPath` in `Channels.ts`. */
  publicChannels: (workspaceId: string) => `${workspacePath(workspaceId)}/public-channels`,
  /** `channelPinsPath` in `Pins.ts`. */
  channelPins: (
    workspaceId: string,
    channelId: string,
    page: { readonly limit?: number; readonly cursor?: string } = {},
  ) => {
    const query = new URLSearchParams();
    if (page.limit !== undefined) {
      query.set("limit", String(page.limit));
    }
    if (page.cursor !== undefined) {
      query.set("cursor", page.cursor);
    }
    const text = query.toString();
    const path = `${channelPath(workspaceId, channelId)}/pins`;
    return text === "" ? path : `${path}?${text}`;
  },
  /** `messagePinPath` in `Pins.ts`. */
  messagePin: (workspaceId: string, channelId: string, messageId: string) =>
    `${oneMessagePath(workspaceId, channelId, messageId)}/pin`,
  /** `messageSavePath` in `SavedItems.ts`. */
  messageSave: (workspaceId: string, channelId: string, messageId: string) =>
    `${oneMessagePath(workspaceId, channelId, messageId)}/save`,
  /** `workspaceSavedItemsPath` in `SavedItems.ts`: defaults left out, as the server reads them. */
  savedItems: (workspaceId: string, page: SavedItemsPage = {}) => {
    const query = new URLSearchParams();
    if (page.status !== undefined && page.status !== "in_progress") {
      query.set("status", page.status);
    }
    if (page.remindersOnly === true) {
      query.set("remindersOnly", "1");
    }
    if (page.limit !== undefined) {
      query.set("limit", String(page.limit));
    }
    if (page.cursor !== undefined) {
      query.set("cursor", page.cursor);
    }
    const text = query.toString();
    const path = `${workspacePath(workspaceId)}/saved`;
    return text === "" ? path : `${path}?${text}`;
  },
  /** `savedItemsDueCountPath` in `SavedItems.ts`. */
  savedItemsDueCount: (workspaceId: string) => `${workspacePath(workspaceId)}/saved/due-count`,
  /** `savedItemPath` in `SavedItems.ts`. */
  savedItem: (workspaceId: string, savedItemId: string) =>
    `${workspacePath(workspaceId)}/saved/${encodeURIComponent(savedItemId)}`,
  /** `joinChannelPath` in `Channels.ts`. */
  joinChannel: (workspaceId: string, channelId: string) =>
    `${channelPath(workspaceId, channelId)}/join`,
  /** `channelMembersPath` in `Channels.ts`. */
  channelMembers: (workspaceId: string, channelId: string) =>
    `${channelPath(workspaceId, channelId)}/members`,
  /** `channelSlackPeoplePath` in `Channels.ts`. */
  channelSlackPeople: (workspaceId: string, channelId: string, query: string) =>
    `${channelPath(workspaceId, channelId)}/slack-people?query=${encodeURIComponent(query)}`,
  /** `messagesByPositionPath` in `Messages.ts`. */
  messagesByPosition: (workspaceId: string, channelId: string, page: PositionPage = {}) =>
    withQuery(messagesPath(workspaceId, channelId), [
      ["positions", 1],
      ["beforePosition", "beforePosition" in page ? page.beforePosition : undefined],
      ["afterPosition", "afterPosition" in page ? page.afterPosition : undefined],
      ["limit", page.limit],
    ]),
  /** `messagesChangedAfterPath` in `Messages.ts`, with `positions`. */
  messagesChangedAfter: (workspaceId: string, channelId: string, changedAfter: number) =>
    withQuery(messagesPath(workspaceId, channelId), [
      ["positions", 1],
      ["changedAfter", changedAfter],
    ]),
  /** `workspaceDraftsPath` in `MessageDrafts.ts`. */
  drafts: (workspaceId: string) => `${workspacePath(workspaceId)}/drafts`,
  /** `workspaceDraftPath` in `MessageDrafts.ts`. */
  draft: (workspaceId: string, draftId: string) =>
    `${workspacePath(workspaceId)}/drafts/${encodeURIComponent(draftId)}`,
  /** `channelDraftPath` in `MessageDrafts.ts`. */
  channelDraft: (workspaceId: string, channelId: string, draftId: string) =>
    `${channelPath(workspaceId, channelId)}/drafts/${encodeURIComponent(draftId)}`,
  /** `sendMessagePath` in `Messages.ts`, with `positions`. */
  sendMessage: (workspaceId: string, channelId: string) =>
    withQuery(messagesPath(workspaceId, channelId), [["positions", 1]]),
  /** `messagePath` in `Messages.ts`, with `positions`. */
  message: (workspaceId: string, channelId: string, messageId: string) =>
    withQuery(oneMessagePath(workspaceId, channelId, messageId), [["positions", 1]]),
  /** `messageReactionPath` in `Messages.ts`, with `positions`. */
  messageReaction: (workspaceId: string, channelId: string, messageId: string, emoji: string) =>
    withQuery(
      `${oneMessagePath(workspaceId, channelId, messageId)}/reactions/${encodeURIComponent(emoji)}`,
      [["positions", 1]],
    ),
  /** `messageSlackRetryPath` in `Messages.ts`. */
  messageSlackRetry: (workspaceId: string, channelId: string, messageId: string) =>
    `${oneMessagePath(workspaceId, channelId, messageId)}/slack-retry`,
  /** `threadRepliesPath` in `Messages.ts`, with `positions`. */
  threadReplies: (
    workspaceId: string,
    channelId: string,
    messageId: string,
    page: { readonly before?: number; readonly limit?: number } = {},
  ) =>
    withQuery(`${oneMessagePath(workspaceId, channelId, messageId)}/replies`, [
      ["positions", 1],
      ["before", page.before],
      ["limit", page.limit],
    ]),
  /** `threadReadPath` in `Messages.ts`. */
  threadRead: (workspaceId: string, channelId: string, messageId: string) =>
    `${oneMessagePath(workspaceId, channelId, messageId)}/thread-read`,
  /** `channelReadPath` in `Messages.ts`. */
  channelRead: (workspaceId: string, channelId: string) =>
    `${channelPath(workspaceId, channelId)}/read`,
  /** `channelUnreadPath` in `Messages.ts`. */
  channelUnread: (workspaceId: string, channelId: string) =>
    `${channelPath(workspaceId, channelId)}/unread`,
  /** `threadFollowPath` in `Threads.ts`. */
  threadFollow: (workspaceId: string, channelId: string, parentMessageId: string) =>
    `${channelPath(workspaceId, channelId)}/threads/${encodeURIComponent(parentMessageId)}/follow`,
  /** `workspaceThreadsPath` in `Threads.ts`. */
  workspaceThreads: (
    workspaceId: string,
    options: { readonly unreadsOnly?: boolean; readonly before?: FollowedThreadsCursor } = {},
  ) => {
    const query = new URLSearchParams();
    if (options.unreadsOnly === true) {
      query.set("unreadsOnly", "1");
    }
    if (options.before !== undefined) {
      query.set("beforeLastReplyAt", options.before.lastReplyAt);
      query.set("beforeParentId", options.before.parentMessageId);
    }
    const text = query.toString();
    const path = `${workspacePath(workspaceId)}/threads`;
    return text === "" ? path : `${path}?${text}`;
  },
  /** `workspaceInboxPath` in `Inbox.ts`. */
  inbox: (workspaceId: string, options: InboxQuery = {}) => {
    const query = new URLSearchParams();
    if (options.filter !== undefined && options.filter !== "all") {
      query.set("filter", options.filter);
    }
    if (options.unreadsOnly === true) {
      query.set("unreadsOnly", "1");
    }
    if (options.before !== undefined) {
      query.set("beforeActivityAt", options.before.activityAt);
      query.set("beforeItemKey", options.before.itemKey);
    }
    if (options.includeDocs === true) {
      query.set("includeDocs", "1");
    }
    if (options.includePublicDocLinks === true) {
      query.set("includePublicDocLinks", "1");
    }
    if (options.includeSavedReminders === true) {
      query.set("includeSavedReminders", "1");
    }
    const text = query.toString();
    const path = `${workspacePath(workspaceId)}/inbox`;
    return text === "" ? path : `${path}?${text}`;
  },
  /** `workspaceInboxReadPath` in `Inbox.ts`. */
  inboxRead: (workspaceId: string) => `${workspacePath(workspaceId)}/inbox/read`,
  /** `workspaceInboxMarkAllReadPath` in `Inbox.ts`. */
  inboxMarkAllRead: (
    workspaceId: string,
    options: Pick<
      InboxQuery,
      "includeDocs" | "includePublicDocLinks" | "includeSavedReminders"
    > = {},
  ) => {
    const query = new URLSearchParams();
    if (options.includeDocs === true) {
      query.set("includeDocs", "1");
    }
    if (options.includePublicDocLinks === true) {
      query.set("includePublicDocLinks", "1");
    }
    if (options.includeSavedReminders === true) {
      query.set("includeSavedReminders", "1");
    }
    const text = query.toString();
    const path = `${workspacePath(workspaceId)}/inbox/mark-all-read`;
    return text === "" ? path : `${path}?${text}`;
  },
  /** `channelNotifyPath` in `NotificationSettings.ts`. */
  channelNotify: (workspaceId: string, channelId: string) =>
    `${channelPath(workspaceId, channelId)}/notification-setting`,
  /** `notificationSettingsPath` in `NotificationSettings.ts`. */
  notificationSettings: "/api/me/notification-settings",
  /** `analyticsPreferencePath` in `AnalyticsPreference.ts`. */
  analyticsPreference: "/api/me/analytics-preference",
  /** `pushDevicesPath` in `PushDevices.ts`. */
  pushDevices: "/api/push/devices",
  /** `appBadgePath` in `PushDevices.ts`. */
  appBadge: "/api/push/badge",
  /** `channelFilesPath` in `MessageFiles.ts`: `POST` starts an upload. */
  channelFiles: channelFilesPath,
  /** `channelFilePath` in `MessageFiles.ts`: `GET` reads a file, `DELETE` removes an unsent upload. */
  channelFile: oneFilePath,
  /** `channelFilePath` with `fileMediaQuery`: a media kind answers its own `content-type`. */
  fileContent: (workspaceId: string, channelId: string, fileId: string) =>
    `${oneFilePath(workspaceId, channelId, fileId)}?media=1`,
  /** `filePiecePath` in `MessageFiles.ts`, pieces numbered from 1. */
  filePiece: (workspaceId: string, channelId: string, fileId: string, piece: number) =>
    `${oneFilePath(workspaceId, channelId, fileId)}/pieces/${String(piece)}`,
  /** `fileCompletePath` in `MessageFiles.ts`. */
  fileComplete: (workspaceId: string, channelId: string, fileId: string) =>
    `${oneFilePath(workspaceId, channelId, fileId)}/complete`,
  /** `filePreviewPath` in `MessageFiles.ts`. */
  filePreview: (workspaceId: string, channelId: string, fileId: string) =>
    `${oneFilePath(workspaceId, channelId, fileId)}/preview`,
  /** `unsentUploadsRemovePath` in `MessageFiles.ts`. */
  unsentUploadsRemove: "/api/me/unsent-uploads/remove",
  /** `workspaceSearchPath` in `Search.ts`: defaults left out, as the server reads them. */
  search: (workspaceId: string, options: WorkspaceSearchOptions = {}) => {
    const query = new URLSearchParams();
    if (options.q !== undefined && options.q !== "") {
      query.set("q", options.q);
    }
    if (options.tab !== undefined && options.tab !== "messages") {
      query.set("tab", options.tab);
    }
    if (options.channelId !== undefined) {
      query.set("channelId", options.channelId);
    }
    if (options.authorUserId !== undefined) {
      query.set("authorUserId", options.authorUserId);
    }
    if (options.hasFile === true) {
      query.set("hasFile", "1");
    }
    if (options.hasLink === true) {
      query.set("hasLink", "1");
    }
    if (options.pinned === true) {
      query.set("pinned", "1");
    }
    if (options.fileType !== undefined && options.fileType !== "all") {
      query.set("fileType", options.fileType);
    }
    if (options.sort !== undefined && options.sort !== "newest") {
      query.set("sort", options.sort);
    }
    if (options.limit !== undefined) {
      query.set("limit", String(options.limit));
    }
    if (options.cursor !== undefined) {
      query.set("afterKey", options.cursor.key);
      query.set("afterId", options.cursor.id);
      if (options.cursor.rank !== null) {
        query.set("afterRank", options.cursor.rank);
      }
    }
    const text = query.toString();
    const path = `${workspacePath(workspaceId)}/search`;
    return text === "" ? path : `${path}?${text}`;
  },
  /** `workspaceDocsPath` in `docUrls.ts`: `GET` lists docs and folders, `POST` creates a doc. */
  docs: workspaceDocsPath,
  /** `docPath` in `docUrls.ts`: `GET` reads, `PATCH` renames, `DELETE` deletes. */
  doc: docPath,
  /** `docFolderPlacePath` in `Docs.ts`. */
  docFolderPlace: (workspaceId: string, docId: string) => `${docPath(workspaceId, docId)}/folder`,
  /** `docSharePath` in `Docs.ts`. */
  docShare: (workspaceId: string, docId: string) => `${docPath(workspaceId, docId)}/share`,
  /** `docUnsharePath` in `Docs.ts`. */
  docUnshare: (workspaceId: string, docId: string) => `${docPath(workspaceId, docId)}/unshare`,
  /** `docMakePrivatePath` in `Docs.ts`. */
  docMakePrivate: (workspaceId: string, docId: string) =>
    `${docPath(workspaceId, docId)}/make-private`,
  /** `docPublicLinkPath` in `Docs.ts`. */
  docPublicLink: (workspaceId: string, docId: string) =>
    `${docPath(workspaceId, docId)}/public-link`,
  /** `workspaceDocFoldersPath` in `Docs.ts`. */
  docFolders: (workspaceId: string) => `${workspacePath(workspaceId)}/doc-folders`,
  /** `docFolderPath` in `Docs.ts`: `PATCH` renames, `DELETE` deletes (its docs stay). */
  docFolder: (workspaceId: string, folderId: string) =>
    `${workspacePath(workspaceId)}/doc-folders/${encodeURIComponent(folderId)}`,
  /** `docLiveCheckPath` in `docUrls.ts`. */
  docLiveCheck: docLiveCheckPath,
  /** `workspaceSpacesPath` in `Spaces.ts`: `GET` lists the person's Spaces, `POST` creates one. */
  spaces: (workspaceId: string) => `${workspacePath(workspaceId)}/spaces`,
  /** `spacePath` in `Spaces.ts`: `GET` reads, `PATCH` renames or describes, `DELETE` deletes. */
  space: (workspaceId: string, spaceId: string) =>
    `${workspacePath(workspaceId)}/spaces/${encodeURIComponent(spaceId)}`,
  /** `spaceDocsPath` in `Spaces.ts`: `GET` lists its documents, `POST` creates one in it. */
  spaceDocs: (workspaceId: string, spaceId: string) =>
    `${workspacePath(workspaceId)}/spaces/${encodeURIComponent(spaceId)}/docs`,
  /** `spaceMembersPath` in `Spaces.ts`: `POST` adds a member or changes their role. */
  spaceMembers: (workspaceId: string, spaceId: string) =>
    `${workspacePath(workspaceId)}/spaces/${encodeURIComponent(spaceId)}/members`,
  /** `spaceMemberPath` in `Spaces.ts`: `DELETE` removes another member. */
  spaceMember: (workspaceId: string, spaceId: string, userId: string) =>
    `${workspacePath(workspaceId)}/spaces/${encodeURIComponent(spaceId)}/members/${encodeURIComponent(userId)}`,
  /** `spaceLeavePath` in `Spaces.ts`. */
  spaceLeave: (workspaceId: string, spaceId: string) =>
    `${workspacePath(workspaceId)}/spaces/${encodeURIComponent(spaceId)}/leave`,
  /** `spaceFoldersPath` in `Spaces.ts`: `POST` creates a folder in the Space. */
  spaceFolders: (workspaceId: string, spaceId: string) =>
    `${workspacePath(workspaceId)}/spaces/${encodeURIComponent(spaceId)}/folders`,
  /** `spaceFolderPath` in `Spaces.ts`: `PATCH` renames, `DELETE` deletes (its documents stay). */
  spaceFolder: (workspaceId: string, spaceId: string, folderId: string) =>
    `${workspacePath(workspaceId)}/spaces/${encodeURIComponent(spaceId)}/folders/${encodeURIComponent(folderId)}`,
  /** `docSpaceFolderPath` in `Spaces.ts`: `PUT` puts a Space's document in one of its folders. */
  docSpaceFolder: (workspaceId: string, docId: string) =>
    `${docPath(workspaceId, docId)}/space-folder`,
  /** `docSpacePlacePath` in `Spaces.ts`: `PUT` moves a doc into a Space. */
  docSpacePlace: (workspaceId: string, docId: string) => `${docPath(workspaceId, docId)}/space`,
  /** `whiteboardCardsPath` in `WhiteboardCards.ts`. */
  whiteboardCards: (workspaceId: string) => `${workspacePath(workspaceId)}/whiteboard-cards`,
  /** `whiteboardCardStatePath` in `WhiteboardCards.ts`. */
  whiteboardCardState: (workspaceId: string, kind: BoardCardStateKind, docId: string) =>
    `${workspacePath(workspaceId)}/whiteboard-cards/${kind}/${encodeURIComponent(docId)}`,
  /** `docCommentsPath` in `DocComments.ts`: `GET` lists, `POST` creates. */
  docComments: (workspaceId: string, docId: string) => `${docPath(workspaceId, docId)}/comments`,
  /** `docCommentRepliesPath` in `DocComments.ts`. */
  docCommentReplies: (workspaceId: string, docId: string, commentId: string) =>
    `${docPath(workspaceId, docId)}/comments/${encodeURIComponent(commentId)}/replies`,
  /** `docCommentResolvePath` in `DocComments.ts`. */
  docCommentResolve: (workspaceId: string, docId: string, commentId: string) =>
    `${docPath(workspaceId, docId)}/comments/${encodeURIComponent(commentId)}/resolve`,
  /** `docAgentRunsPath` in `DocAgentRuns.ts`. */
  docAgentRuns: (workspaceId: string, docId: string) => `${docPath(workspaceId, docId)}/agent-runs`,
  /** `docAgentRunPath` in `DocAgentRuns.ts`. */
  docAgentRun: (workspaceId: string, docId: string, runId: string) =>
    `${docPath(workspaceId, docId)}/agent-runs/${encodeURIComponent(runId)}`,
  /** `docAgentRunUndoPath` in `DocAgentRuns.ts`. */
  docAgentRunUndo: (workspaceId: string, docId: string, runId: string) =>
    `${docPath(workspaceId, docId)}/agent-runs/${encodeURIComponent(runId)}/undo`,
  /** `docVersionsPath` in `DocVersions.ts`. */
  docVersions: (workspaceId: string, docId: string) => `${docPath(workspaceId, docId)}/versions`,
  /** `docVersionPath` in `DocVersions.ts`. */
  docVersion: (workspaceId: string, docId: string, versionId: string) =>
    `${docPath(workspaceId, docId)}/versions/${encodeURIComponent(versionId)}`,
  /** `docVersionCopyPath` in `DocVersions.ts`. */
  docVersionCopy: (workspaceId: string, docId: string, versionId: string) =>
    `${docPath(workspaceId, docId)}/versions/${encodeURIComponent(versionId)}/copy`,
  /** `workspacePublicDocLinksPath` in `Workspaces.ts`. */
  workspacePublicDocLinks: (workspaceId: string) =>
    `${workspacePath(workspaceId)}/public-doc-links`,
  /** `workspacePublicDocLinkPath` in `Workspaces.ts`. */
  workspacePublicDocLink: (workspaceId: string, docId: string) =>
    `${workspacePath(workspaceId)}/public-doc-links/${encodeURIComponent(docId)}`,
  /**
   * `workspaceSlackPeoplePath` in `Slack.ts`, as the doc share picker asks
   * it: the Members tab, everyone, matching `query`.
   */
  docShareSlackPeople: (workspaceId: string, query: string) =>
    `${workspacePath(workspaceId)}/slack/people?${new URLSearchParams({
      query,
      tab: "members",
      filter: "all",
    }).toString()}`,
} as const;

/** What `GET …/saved` is asked (`workspaceSavedItemsPath` in `SavedItems.ts`). */
export interface SavedItemsPage {
  readonly status?: SavedItemStatus;
  readonly remindersOnly?: boolean;
  readonly limit?: number;
  readonly cursor?: string;
}

/** A change to one saved item (`UpdateSavedItemRequest`): a status, a reminder (`null` clears it), or both. */
export interface SavedItemChange {
  readonly status?: SavedItemStatus;
  readonly remindAt?: string | null;
}

/**
 * What `GET …/search` is asked (`WorkspaceSearchOptions` in `Search.ts`):
 * free text in `q` only, `in:` and `from:` already resolved to ids.
 */
export interface WorkspaceSearchOptions {
  readonly q?: string | undefined;
  readonly tab?: SearchTab | undefined;
  readonly channelId?: string | undefined;
  readonly authorUserId?: string | undefined;
  readonly hasFile?: boolean | undefined;
  readonly hasLink?: boolean | undefined;
  /** `is:pinned`: only pinned messages (Messages only). */
  readonly pinned?: boolean | undefined;
  readonly fileType?: SearchFileType | undefined;
  readonly sort?: SearchSort | undefined;
  readonly limit?: number | undefined;
  /** The `nextCursor` of the page before, unchanged, with the same search. */
  readonly cursor?: SearchCursor | undefined;
}

/** The body of `POST …/files` (`StartFileUploadRequest`): `width` and `height` go together. */
export interface StartFileUpload {
  /** The name as `cleanFileName` leaves it. */
  readonly name: string;
  readonly size: number;
  readonly width?: number;
  readonly height?: number;
  readonly installationId: string;
}

/** A file read as the phone's downloader makes it: never a token in `url`. */
export interface FileReadRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

/** A page of the Inbox: one kind or all, unread only or not, after the page before. */
export interface InboxQuery {
  readonly filter?: InboxFilter;
  readonly unreadsOnly?: boolean;
  /** Doc comment items in the page and its unread count; `listInbox` always asks. */
  readonly includeDocs?: boolean;
  /** Doc public link items in the page and its unread count; `listInbox` always asks. */
  readonly includePublicDocLinks?: boolean;
  /** Saved reminder items in the page and its unread count; `listInbox` asks first with them. */
  readonly includeSavedReminders?: boolean;
  readonly before?: InboxCursor;
}

/**
 * An item to mark read: an item about a message by its channel and
 * message (`lastReplySequence` is the last reply of a thread the person
 * saw, `remindedAt` when the reminder they saw fired), a doc comment by its doc and comment, or a doc public link by its
 * doc.
 */
export type InboxReadTarget =
  | {
      readonly kind: InboxMessageItemKind;
      readonly channelId: string;
      readonly messageId: string;
      readonly lastReplySequence?: number;
      readonly remindedAt?: string;
    }
  | { readonly kind: "doc_comment"; readonly docId: string; readonly commentId: string }
  | { readonly kind: "doc_public_link"; readonly docId: string };

/** The whole account settings `PUT` takes; fields of a newer server pass through untouched. */
export interface NotificationSettingsSave {
  readonly notifyAbout: NotificationSettings["notifyAbout"];
  readonly showMessage: boolean;
  readonly playSound: boolean;
  readonly notifyReactions?: boolean;
  readonly pausedUntil?: string | null;
  readonly [field: string]: unknown;
}

/** This phone's push device, as `RegisterPushDeviceRequest` takes it. */
export interface PushDevice {
  readonly platform: "ios" | "android";
  /** The raw APNs hex token or case-sensitive FCM registration token. */
  readonly token: string;
  readonly environment: "production" | "sandbox";
  readonly bundleId: string;
}

/**
 * `liveSocketUrl` in `Live.ts`: the workspace's WebSocket address on the
 * same host, `wss:` for `https:` and `ws:` for `http:`. Written on the
 * text, since React Native's `URL` cannot change a protocol; the origin is
 * one `serverOriginProblem` accepted, so it has no path.
 */
export const liveSocketUrl = (serverOrigin: string, workspaceId: string) =>
  `${serverOrigin.replace(/^http/, "ws")}${apiPaths.liveSocket(workspaceId)}`;

/** A page of the Slack channels Zeke read: part of a name, and the last page's `nextCursor`. */
export interface SlackChannelsQuery {
  readonly query?: string;
  readonly cursor?: string | null;
}

/**
 * `StartSlackConnectRequest` in `Slack.ts`. `desktopBuild` names which app
 * the server's page opens at the end (`mobile` or `mobile-development`);
 * `dms` also asks Slack for the person's own DM scopes.
 */
export interface StartSlackConnect {
  readonly purpose: "workspace" | "own";
  readonly desktopBuild: "mobile" | "mobile-development";
  readonly dms?: boolean;
}

/** `SlackLinkTarget` in `Slack.ts`: a new Zeke channel named after it, or one that exists. */
export type SlackLinkTarget =
  { readonly kind: "new" } | { readonly kind: "existing"; readonly channelId: string };

/** `CreateChannelRequest` in `Channels.ts`; a blank description is left out. */
export interface NewChannel {
  readonly name: string;
  readonly visibility: "public" | "private";
  readonly description?: string;
}

/**
 * `CreateInviteRequest` and `SendEmailInvitesRequest` in `Invites.ts`:
 * `guestAccessEndsAt` (ISO 8601, in the future) only for a guest.
 */
export interface InviteChoice {
  readonly role: GrantableRole;
  readonly guestAccessEndsAt?: string;
}

export type ApiFailure =
  /** The token is unknown, expired or signed out: sign in again. */
  | { readonly kind: "unauthorized" }
  /** No answer: no network, the request timed out, or it was cut off. */
  | { readonly kind: "offline"; readonly reason: "network" | "timeout" }
  /** The server, or a proxy before it, could not answer now (5xx, a stray 429, an unexpected status). */
  | { readonly kind: "server"; readonly status: number }
  /** Our server refused, with the tag of its error (`refusalStatuses`). */
  | {
      readonly kind: "refused";
      readonly tag: RefusalTag;
      readonly status: number;
      /** The server's own sentence, kept only for `WorkspaceActionNotAllowed`. */
      readonly message?: string;
    }
  /** The sign-in code was used already or expired (404), or its verifier did not match (400). */
  | { readonly kind: "code_rejected"; readonly reason: "spent-or-expired" | "mismatch" }
  /** A 200 whose body is not what the route answers. */
  | { readonly kind: "invalid_response" };

export type ApiResult<A> =
  { readonly ok: true; readonly value: A } | { readonly ok: false; readonly error: ApiFailure };

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export interface ApiClientOptions {
  /** The server's origin, as `serverOriginProblem` accepts it. */
  readonly serverOrigin: string;
  /** This build's link scheme, one of `mobileLinkScheme`; the `origin` header is `<scheme>:/`. */
  readonly scheme: string;
  /** Every JSON call. */
  readonly fetch: Fetch;
  /**
   * Every call whose body or answer is raw bytes: a file's piece, a doc
   * image's upload, a doc image or a preview's picture read. The phone
   * passes one that hands bytes to and from the OS as they are; `fetch`
   * when not given.
   */
  readonly fetchBytes?: Fetch;
  /** How long one attempt may take. */
  readonly timeoutMs?: number;
  /** How many more times a `GET` is tried after a network failure or a 502, 503 or 504. */
  readonly getRetries?: number;
  /** Waits before a retry; tests pass one that does not wait. */
  readonly sleep?: (ms: number) => Promise<void>;
}

const defaultTimeoutMs = 15_000;
const defaultGetRetries = 2;
const retryDelaysMs = [400, 1600];

const realSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

const ok = <A>(value: A): ApiResult<A> => ({ ok: true, value });
const fail = <A>(error: ApiFailure): ApiResult<A> => ({ ok: false, error });

const refusalStatusSet = new Set<number>(Object.values(refusalStatuses));

const isRefusalTag = (value: unknown): value is RefusalTag =>
  typeof value === "string" && Object.hasOwn(refusalStatuses, value);

/**
 * The failure a non-200 answer of our server's routes stands for. Only
 * the tags in `refusals`, the ones the route can answer, count.
 */
const failureFor = (
  status: number,
  body: unknown,
  refusals: ReadonlyArray<RefusalTag>,
): ApiFailure => {
  if (status === 401) {
    return { kind: "unauthorized" };
  }
  const tag = isRecord(body) ? body["_tag"] : undefined;
  if (isRefusalTag(tag) && refusals.includes(tag) && refusalStatuses[tag] === status) {
    const message = isRecord(body) ? body["message"] : undefined;
    return tag === "WorkspaceActionNotAllowed" && typeof message === "string"
      ? { kind: "refused", tag, status, message }
      : { kind: "refused", tag, status };
  }
  return { kind: "server", status };
};

/** The refusals every route under `/api/workspaces` can answer. */
const workspaceRefusals: ReadonlyArray<RefusalTag> = [
  "WorkspaceActionNotAllowed",
  "InvalidWorkspaceRequest",
];

/**
 * The refusals of a route about one workspace itself (its name, settings,
 * storage, or leaving it): also a workspace the person is no longer in.
 */
const workspaceSettingsRefusals: ReadonlyArray<RefusalTag> = [
  ...workspaceRefusals,
  "WorkspaceNotFound",
];

/** A change to one member: also a person no longer in the workspace. */
const memberWriteRefusals: ReadonlyArray<RefusalTag> = [
  ...workspaceSettingsRefusals,
  "MemberNotFound",
];

/**
 * The refusals of a route about one workspace's channels, people or live
 * room: also a workspace the person is no longer in, a channel they can no
 * longer see, and a person no longer in the workspace.
 */
const workspaceItemRefusals: ReadonlyArray<RefusalTag> = [
  ...workspaceRefusals,
  "WorkspaceNotFound",
  "ChannelNotFound",
  "MemberNotFound",
];

/**
 * The refusals of a route about a channel's messages: also a message gone,
 * a reply to what cannot have a thread, an archived channel, a one-to-one
 * whose other person left, the Slack rules of a synced channel, and the
 * reaction limits.
 */
const messageRefusals: ReadonlyArray<RefusalTag> = [
  ...workspaceItemRefusals,
  "MessageNotFound",
  "ReplyNotAllowed",
  "ChannelArchived",
  "ConversationPersonGone",
  "SlackAccountNeeded",
  "SlackTextTooLong",
  "TooManyReactions",
  "ReactingTooFast",
];

/**
 * The refusals of a file route (`fileRoutes.ts`): the channel's, a file the
 * person may not act on, an upload at the wrong step, the upload limits,
 * a program, and a full storage pool.
 */
const fileRefusals: ReadonlyArray<RefusalTag> = [
  ...workspaceItemRefusals,
  "ChannelArchived",
  "ConversationPersonGone",
  "FileNotFound",
  "FileNotReady",
  "TooManyUploads",
  "TooManyOpenUploads",
  "TooManyFileWrites",
  "FileTypeBlocked",
  "StoragePoolFull",
];

/** A pin or an unpin: a message's refusals, the channel's pin limit, and an entry that is no message. */
const pinRefusals: ReadonlyArray<RefusalTag> = [
  ...messageRefusals,
  "PinLimitReached",
  "MessageNotPinnable",
];

/** A save or an unsave of a message: the channel's refusals, and a message gone. */
const messageSaveRefusals: ReadonlyArray<RefusalTag> = [
  ...workspaceItemRefusals,
  "MessageNotFound",
];

/** A save of a draft: the channel's refusals, and the most drafts one person keeps. */
const draftSaveRefusals: ReadonlyArray<RefusalTag> = [
  ...workspaceItemRefusals,
  "MessageDraftLimitReached",
];

/** A change to one saved item: the workspace's refusals, and an item not the person's any more. */
const savedItemRefusals: ReadonlyArray<RefusalTag> = [
  ...workspaceSettingsRefusals,
  "SavedItemNotFound",
];

/** A send names its files: one gone or not complete is refused too. */
const sendRefusals: ReadonlyArray<RefusalTag> = [
  ...messageRefusals,
  "FileNotFound",
  "FileNotReady",
];

/** A channel write: also a name another channel has, and an archived channel. */
const channelWriteRefusals: ReadonlyArray<RefusalTag> = [
  ...workspaceItemRefusals,
  "ChannelNameTaken",
  "ChannelArchived",
];

/** The invite routes of a workspace: also a link no longer live, and the email invite limits. */
const workspaceInviteRefusals: ReadonlyArray<RefusalTag> = [
  ...workspaceRefusals,
  "WorkspaceNotFound",
  "InviteNotFound",
  "EmailInvitesDisabled",
  "TooManyEmailInvites",
  "EmailInviteSendFailed",
];

/**
 * The Slack routes of a workspace (`slackRoutes.ts`): also Slack not set
 * up or not connected, too many connections waiting, the DM sync rules,
 * and the link rules.
 */
const slackRefusals: ReadonlyArray<RefusalTag> = [
  ...workspaceItemRefusals,
  "SlackNotSetUp",
  "SlackNotConnected",
  "SlackAccountNeeded",
  "SlackTooManyAttempts",
  "SlackDmSyncDisabled",
  "SlackDmScopesMissing",
  "SlackDmSyncRemoving",
  "SlackChannelNotFound",
  "SlackLinkTaken",
  "SlackLinkNotPrivate",
  "SlackLinkNotPublic",
  "SlackLinkNotFound",
];

/** Finishing a connection with its code (`POST slackConnectFinishPath`). */
const slackFinishRefusals: ReadonlyArray<RefusalTag> = [
  "InvalidWorkspaceRequest",
  "WorkspaceActionNotAllowed",
  "SlackNotSetUp",
  "SlackConnectNotFound",
  "SlackTeamTaken",
  "SlackAlreadyConnected",
  "SlackNotConnected",
  "SlackOtherTeam",
];

/** What a doc route can refuse (`docsApi.ts` in the desktop app): also a doc gone or not the person's. */
const docRefusals: ReadonlyArray<RefusalTag> = [
  ...workspaceRefusals,
  "WorkspaceNotFound",
  "DocNotFound",
  "DocActionNotAllowed",
];

/** A route of one comment: also a comment gone. */
const docCommentRefusals: ReadonlyArray<RefusalTag> = [...docRefusals, "DocCommentNotFound"];

/** A route of what one agent's run changed: also a run no longer kept. */
const docAgentRunRefusals: ReadonlyArray<RefusalTag> = [...docRefusals, "DocAgentRunNotFound"];

/** A route of one kept version: also a version gone. */
const docVersionRefusals: ReadonlyArray<RefusalTag> = [...docRefusals, "DocVersionNotFound"];

/** A doc image route: also an image not the doc's, and a full storage pool. */
const docImageRefusals: ReadonlyArray<RefusalTag> = [
  ...docRefusals,
  "DocImageNotFound",
  "StoragePoolFull",
];

/** A doc link preview route: also a page the doc does not list. */
const docLinkPreviewRefusals: ReadonlyArray<RefusalTag> = [
  ...docRefusals,
  "DocLinkPreviewNotFound",
];

/** How long an image upload may take: up to 25 MiB on a phone's connection. */
const docImageUploadTimeoutMs = 3 * 60_000;

/** How long reading an image's bytes may take. */
const docImageReadTimeoutMs = 2 * 60_000;
/** For a deck or workbook of a few megabytes. */
const boardCardStateTimeoutMs = 60_000;

/** A folder route: a workspace or a folder not the person's. */
const docFolderRefusals: ReadonlyArray<RefusalTag> = [
  ...workspaceRefusals,
  "WorkspaceNotFound",
  "DocFolderNotFound",
];

/**
 * A Space route: also a Space gone or not the person's, a role that does
 * not allow the action, the last editor leaving, and someone who cannot be
 * added.
 */
const spaceRefusals: ReadonlyArray<RefusalTag> = [
  ...workspaceRefusals,
  "WorkspaceNotFound",
  "SpaceNotFound",
  "SpaceActionNotAllowed",
  "SpaceLastEditor",
  "SpaceMemberNotAddable",
];

/** A route that moves a doc into a Space or makes one there: the doc's refusals too. */
const spaceDocRefusals: ReadonlyArray<RefusalTag> = [
  ...spaceRefusals,
  "DocNotFound",
  "DocActionNotAllowed",
  "SpaceFolderNotFound",
];

/** A route of one of a Space's folders. */
const spaceFolderRefusals: ReadonlyArray<RefusalTag> = [...spaceRefusals, "SpaceFolderNotFound"];

/** How long a piece may take: up to 8 MiB on a phone's connection. */
const pieceTimeoutMs = 5 * 60_000;

/** How long completing an upload or storing a preview may take: the server joins the pieces first. */
const fileStepTimeoutMs = 60_000;

/** What an invite route can refuse: a dead code, or a body the server could not read. */
const inviteRefusals: ReadonlyArray<RefusalTag> = ["InviteNotFound", "InvalidWorkspaceRequest"];

const inviteNotFound: ApiFailure = {
  kind: "refused",
  tag: "InviteNotFound",
  status: refusalStatuses.InviteNotFound,
};

/**
 * Asks for saved reminders too, and again without them when the server
 * refuses the request: one from before they came to the Inbox refuses any
 * query name it does not know, and did nothing with the first.
 */
const askingForSavedReminders = async <A>(
  ask: (includeSavedReminders: boolean) => Promise<ApiResult<A>>,
): Promise<ApiResult<A>> => {
  const result = await ask(true);
  return !result.ok &&
    result.error.kind === "refused" &&
    result.error.tag === "InvalidWorkspaceRequest"
    ? ask(false)
    : result;
};

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

/** A failure worth one more try of a `GET`: no answer, or a 502, 503 or 504. */
const isTransient = (result: ApiResult<Answer>) =>
  !result.ok ||
  result.value.status === 502 ||
  result.value.status === 503 ||
  result.value.status === 504;

interface RequestSpec {
  readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly path: string;
  readonly token?: string;
  /**
   * JSON text, or a file's raw bytes (sent as `application/octet-stream`);
   * a `POST` without one still says `content-type: application/json`.
   */
  readonly body?: string | Uint8Array<ArrayBuffer>;
  /** How long this attempt may take, when not the client's own timeout. */
  readonly timeoutMs?: number;
  /** Cancels the request from outside, beside the client's own timeout. */
  readonly signal?: AbortSignal;
}

export const createApiClient = (options: ApiClientOptions) => {
  const problem = serverOriginProblem("The server address", options.serverOrigin);
  if (problem !== undefined) {
    throw new Error(problem);
  }
  const origin = `${options.scheme}:/`;
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
  const getRetries = options.getRetries ?? defaultGetRetries;
  const sleep = options.sleep ?? realSleep;

  const fetchBytes = options.fetchBytes ?? options.fetch;

  /** The headers every call sends: what it accepts, our origin, and the token if any. */
  const headersFor = (accept: string, token: string | undefined): Record<string, string> => ({
    accept,
    origin,
    ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
  });

  /**
   * Runs one request with a signal that both the timeout and the caller's
   * `signal` abort; a request that throws (no network, aborted) reads as
   * offline, and as a timeout when the timeout ended it.
   */
  const withDeadline = async <A>(
    spec: Pick<RequestSpec, "timeoutMs" | "signal">,
    run: (signal: AbortSignal, abort: () => void) => Promise<ApiResult<A>>,
  ): Promise<ApiResult<A>> => {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, spec.timeoutMs ?? timeoutMs);
    const abortFromCaller = () => controller.abort();
    if (spec.signal?.aborted === true) {
      controller.abort();
    } else {
      spec.signal?.addEventListener("abort", abortFromCaller, { once: true });
    }
    try {
      return await run(controller.signal, () => controller.abort());
    } catch {
      return fail({ kind: "offline", reason: timedOut ? "timeout" : "network" });
    } finally {
      clearTimeout(timer);
      spec.signal?.removeEventListener("abort", abortFromCaller);
    }
  };

  /** One attempt; resolves with the status and, for a 200 or a refusal status, the JSON body. */
  const attempt = (spec: RequestSpec): Promise<ApiResult<Answer>> => {
    const headers = headersFor("application/json", spec.token);
    const sendsBytes = spec.body instanceof Uint8Array;
    if (spec.method !== "GET") {
      // Raw bytes need `application/octet-stream`, the file routes' CSRF rule.
      headers["content-type"] = sendsBytes ? "application/octet-stream" : "application/json";
    }
    return withDeadline(spec, async (signal) => {
      const response = await (sendsBytes ? fetchBytes : options.fetch)(
        `${options.serverOrigin}${withDocKindsOnDocRoutes(spec.path)}`,
        {
          method: spec.method,
          headers,
          ...(spec.body === undefined ? {} : { body: spec.body }),
          credentials: "omit",
          // A redirect could carry the bearer token somewhere else.
          redirect: "error",
          signal,
        },
      );
      const readBody = response.status === 200 || refusalStatusSet.has(response.status);
      // A body that is not JSON reads as no body.
      const body: unknown = readBody ? await response.json().catch(() => undefined) : undefined;
      return ok({ status: response.status, body });
    });
  };

  /** Sends `spec`; a `GET` is tried again after a transient failure, a write never is. */
  const send = async (spec: RequestSpec): Promise<ApiResult<Answer>> => {
    let result = await attempt(spec);
    const retries = spec.method === "GET" ? getRetries : 0;
    for (
      let retry = 0;
      retry < retries && isTransient(result) && spec.signal?.aborted !== true;
      retry += 1
    ) {
      await sleep(retryDelaysMs[retry] ?? retryDelaysMs[retryDelaysMs.length - 1] ?? 0);
      result = await attempt(spec);
    }
    return result;
  };

  /** Sends to one of our server's routes and reads a 200 with `read`. */
  const call = async <A>(
    spec: RequestSpec,
    refusals: ReadonlyArray<RefusalTag>,
    read: (body: unknown) => A | undefined,
  ): Promise<ApiResult<A>> => {
    const result = await send(spec);
    if (!result.ok) {
      return result;
    }
    const { status, body } = result.value;
    if (status !== 200) {
      return fail(failureFor(status, body, refusals));
    }
    const value = read(body);
    return value === undefined ? fail({ kind: "invalid_response" }) : ok(value);
  };

  /**
   * Reads a route's bytes with a `GET` (an image), once, never past
   * `maxBytes`: a `content-length` over it is refused before the body is
   * read, and a body over it after. A failure is never retried here; the
   * caller asks again when it needs to.
   */
  const readBytes = (
    spec: Omit<RequestSpec, "method" | "body">,
    refusals: ReadonlyArray<RefusalTag>,
    maxBytes: number,
  ): Promise<ApiResult<Uint8Array>> =>
    withDeadline(spec, async (signal, abort) => {
      const response = await fetchBytes(
        `${options.serverOrigin}${withDocKindsOnDocRoutes(spec.path)}`,
        {
          method: "GET",
          headers: headersFor("*/*", spec.token),
          credentials: "omit",
          redirect: "error",
          signal,
        },
      );
      if (response.status !== 200) {
        const body: unknown = refusalStatusSet.has(response.status)
          ? await response.json().catch(() => undefined)
          : undefined;
        return fail(failureFor(response.status, body, refusals));
      }
      const said = Number(response.headers.get("content-length") ?? "");
      if (Number.isFinite(said) && said > maxBytes) {
        abort();
        return fail({ kind: "invalid_response" });
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      return bytes.length === 0 || bytes.length > maxBytes
        ? fail({ kind: "invalid_response" })
        : ok(bytes);
    });

  /**
   * Sends `{ code }` to an invite route, as the desktop app does: a code
   * the server would refuse as a bad request is not sent at all, and both
   * that and the server's `InvalidWorkspaceRequest` read as `InviteNotFound`,
   * so every dead code looks the same.
   */
  const callWithInviteCode = async <A>(
    path: string,
    code: string,
    token: string | undefined,
    read: (body: unknown) => A | undefined,
  ): Promise<ApiResult<A>> => {
    const trimmed = readInviteCode(code);
    if (trimmed === undefined) {
      return fail(inviteNotFound);
    }
    const result = await call(
      {
        method: "POST",
        path,
        ...(token === undefined ? {} : { token }),
        body: JSON.stringify({ code: trimmed }),
      },
      inviteRefusals,
      read,
    );
    return !result.ok &&
      result.error.kind === "refused" &&
      result.error.tag === "InvalidWorkspaceRequest"
      ? fail(inviteNotFound)
      : result;
  };

  return {
    serverOrigin: options.serverOrigin,

    /**
     * Exchanges the sign-in page's code and the verifier only this app knows
     * for a session of its own, with the exact body Better Auth's Electron
     * plugin reads.
     */
    exchangeSignInCode: async (
      code: SignInCodeContents,
      codeVerifier: string,
    ): Promise<ApiResult<NewSession>> => {
      const result = await send({
        method: "POST",
        path: apiPaths.codeExchange,
        body: JSON.stringify({
          token: code.identifier,
          state: code.state,
          code_verifier: codeVerifier,
        }),
      });
      if (!result.ok) {
        return result;
      }
      const { status, body } = result.value;
      if (status === 404) {
        return fail({ kind: "code_rejected", reason: "spent-or-expired" });
      }
      if (status === 400) {
        return fail({ kind: "code_rejected", reason: "mismatch" });
      }
      if (status !== 200) {
        return fail({ kind: "server", status });
      }
      const session = readNewSession(body);
      return session === undefined ? fail({ kind: "invalid_response" }) : ok(session);
    },

    getCurrentUser: (token: string): Promise<ApiResult<CurrentUser>> =>
      call({ method: "GET", path: apiPaths.currentUser, token }, [], readCurrentUser),

    /**
     * Ends the session on the server. A 401 means it had ended already,
     * which is what was wanted. The app forgets the token whatever this
     * answers.
     */
    signOut: async (token: string): Promise<ApiResult<void>> => {
      const result = await send({ method: "POST", path: apiPaths.signOut, token, body: "{}" });
      if (!result.ok) {
        return result;
      }
      const { status } = result.value;
      return status === 200 || status === 401 ? ok(undefined) : fail({ kind: "server", status });
    },

    listWorkspaces: (token: string): Promise<ApiResult<WorkspaceList>> =>
      call(
        { method: "GET", path: apiPaths.workspaces, token },
        workspaceRefusals,
        readWorkspaceList,
      ),

    createWorkspace: (token: string, name: string): Promise<ApiResult<Workspace>> =>
      call(
        { method: "POST", path: apiPaths.workspaces, token, body: JSON.stringify({ name }) },
        workspaceRefusals,
        readWorkspace,
      ),

    /** What an invite is for. Needs no sign-in, so a 401 is just an unexpected answer. */
    previewInvite: async (code: string): Promise<ApiResult<InvitePreview>> => {
      const result = await callWithInviteCode(
        apiPaths.invitePreview,
        code,
        undefined,
        readInvitePreview,
      );
      return !result.ok && result.error.kind === "unauthorized"
        ? fail({ kind: "server", status: 401 })
        : result;
    },

    /**
     * Joins the invite's workspace. A member of it gets `alreadyMember:
     * true`, even for a link that is no longer valid, so accepting again
     * after a lost answer is harmless.
     */
    acceptInvite: (token: string, code: string): Promise<ApiResult<AcceptedInvite>> =>
      callWithInviteCode(apiPaths.acceptInvite, code, token, readAcceptedInvite),

    /** Renames the workspace (the owner alone); answers it with its new name. */
    renameWorkspace: (
      token: string,
      workspaceId: string,
      name: string,
    ): Promise<ApiResult<Workspace>> =>
      call(
        {
          method: "PATCH",
          path: apiPaths.workspace(workspaceId),
          token,
          body: JSON.stringify({ name }),
        },
        workspaceSettingsRefusals,
        readWorkspace,
      ),

    /** Turns "Show link previews" on or off for everyone (owners and admins); answers the workspace. */
    setWorkspaceLinkPreviews: (
      token: string,
      workspaceId: string,
      on: boolean,
    ): Promise<ApiResult<Workspace>> =>
      call(
        {
          method: "PUT",
          path: apiPaths.workspaceLinkPreviews(workspaceId),
          token,
          body: JSON.stringify({ on }),
        },
        workspaceSettingsRefusals,
        readWorkspace,
      ),

    /** How much of the workspace's file storage its files hold (owners and admins). */
    getWorkspaceStorage: (
      token: string,
      workspaceId: string,
      request: { readonly signal?: AbortSignal } = {},
    ): Promise<ApiResult<WorkspaceStorage>> =>
      call(
        {
          method: "GET",
          path: apiPaths.workspaceStorage(workspaceId),
          token,
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        },
        workspaceSettingsRefusals,
        readWorkspaceStorage,
      ),

    /** Sets how long the workspace keeps messages (owners and admins); answers the workspace. */
    setWorkspaceRetention: (
      token: string,
      workspaceId: string,
      keep: RetentionChoice,
    ): Promise<ApiResult<Workspace>> =>
      call(
        {
          method: "PUT",
          path: apiPaths.workspaceMessageRetention(workspaceId),
          token,
          body: JSON.stringify({ keep }),
        },
        workspaceSettingsRefusals,
        readWorkspace,
      ),

    /** Sets a channel's own "Keep messages", or `null` to follow the workspace; answers the channel. */
    setChannelRetention: (
      token: string,
      workspaceId: string,
      channelId: string,
      keep: RetentionChoice | null,
    ): Promise<ApiResult<Channel>> =>
      call(
        {
          method: "PUT",
          path: apiPaths.channelMessageRetention(workspaceId, channelId),
          token,
          body: JSON.stringify({ keep }),
        },
        workspaceItemRefusals,
        readChannel,
      ),

    /** Gives someone another role; answers them as changed. A guest who changes role loses their end date. */
    changeMemberRole: (
      token: string,
      workspaceId: string,
      userId: string,
      role: GrantableRole,
    ): Promise<ApiResult<Member>> =>
      call(
        {
          method: "PATCH",
          path: apiPaths.member(workspaceId, userId),
          token,
          body: JSON.stringify({ role }),
        },
        memberWriteRefusals,
        readMember,
      ),

    /** Sets a guest's end date (ISO 8601, in the future), or clears it with `null`. */
    setGuestAccessEndsAt: (
      token: string,
      workspaceId: string,
      userId: string,
      accessEndsAt: string | null,
    ): Promise<ApiResult<Member>> =>
      call(
        {
          method: "PATCH",
          path: apiPaths.member(workspaceId, userId),
          token,
          body: JSON.stringify({ accessEndsAt }),
        },
        memberWriteRefusals,
        readMember,
      ),

    /** Removes someone from the workspace; answers its people without them. */
    removeMember: (
      token: string,
      workspaceId: string,
      userId: string,
    ): Promise<ApiResult<MemberList>> =>
      call(
        { method: "DELETE", path: apiPaths.member(workspaceId, userId), token },
        memberWriteRefusals,
        readMemberList,
      ),

    /** The signed-in person leaves the workspace (never its owner); answers their workspaces without it. */
    leaveWorkspace: (token: string, workspaceId: string): Promise<ApiResult<WorkspaceList>> =>
      call(
        { method: "POST", path: apiPaths.leaveWorkspace(workspaceId), token },
        workspaceSettingsRefusals,
        readWorkspaceList,
      ),

    /** The person's channels and the conversations of their lists. */
    listChannels: (token: string, workspaceId: string): Promise<ApiResult<ChannelList>> =>
      call(
        { method: "GET", path: apiPaths.channels(workspaceId), token },
        workspaceItemRefusals,
        readChannelList,
      ),

    /** Each channel's latest sequence and the person's read state: the one place unread counts come from. */
    listChannelSequences: (
      token: string,
      workspaceId: string,
    ): Promise<ApiResult<ChannelSequences>> =>
      call(
        { method: "GET", path: apiPaths.channelSequences(workspaceId), token },
        workspaceItemRefusals,
        readChannelSequences,
      ),

    listMembers: (token: string, workspaceId: string): Promise<ApiResult<MemberList>> =>
      call(
        { method: "GET", path: apiPaths.members(workspaceId), token },
        workspaceItemRefusals,
        readMemberList,
      ),

    listConversationCandidates: (
      token: string,
      workspaceId: string,
    ): Promise<ApiResult<ConversationCandidateList>> =>
      call(
        { method: "GET", path: apiPaths.conversationCandidates(workspaceId), token },
        workspaceItemRefusals,
        readConversationCandidateList,
      ),

    /** The conversation of the person and `userIds` (the others only), without starting one. */
    findConversation: (
      token: string,
      workspaceId: string,
      userIds: ReadonlyArray<string>,
    ): Promise<ApiResult<FoundConversation>> =>
      call(
        {
          method: "POST",
          path: apiPaths.findConversation(workspaceId),
          token,
          body: JSON.stringify({ userIds }),
        },
        workspaceItemRefusals,
        readFoundConversation,
      ),

    /** Starts the conversation of the person and `userIds`, or opens the one they have. */
    startConversation: (
      token: string,
      workspaceId: string,
      userIds: ReadonlyArray<string>,
    ): Promise<ApiResult<OpenedConversation>> =>
      call(
        {
          method: "POST",
          path: apiPaths.conversations(workspaceId),
          token,
          body: JSON.stringify({ userIds }),
        },
        workspaceItemRefusals,
        readOpenedConversation,
      ),

    /** Hides a conversation from Home until its next message. */
    hideConversation: (
      token: string,
      workspaceId: string,
      channelId: string,
    ): Promise<ApiResult<TagOnly<"ConversationHidden">>> =>
      call(
        { method: "POST", path: apiPaths.hideConversation(workspaceId, channelId), token },
        workspaceItemRefusals,
        readTagOnly("ConversationHidden"),
      ),

    setChannelFavorite: (
      token: string,
      workspaceId: string,
      channelId: string,
      favorite: boolean,
    ): Promise<ApiResult<ChannelFavoriteSaved>> =>
      call(
        {
          method: "PUT",
          path: apiPaths.channelFavorite(workspaceId, channelId),
          token,
          body: JSON.stringify({ favorite }),
        },
        workspaceItemRefusals,
        readChannelFavoriteSaved,
      ),

    /** Every public channel, whether the person is in it or not: how a channel they only view is found. */
    listPublicChannels: (
      token: string,
      workspaceId: string,
      request: { readonly signal?: AbortSignal } = {},
    ): Promise<ApiResult<PublicChannelList>> =>
      call(
        {
          method: "GET",
          path: apiPaths.publicChannels(workspaceId),
          token,
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        },
        workspaceItemRefusals,
        readPublicChannelList,
      ),

    /** A page of the channel's pins, newest pin first. */
    listChannelPins: (
      token: string,
      workspaceId: string,
      channelId: string,
      page: { readonly limit?: number; readonly cursor?: string } = {},
      request: { readonly signal?: AbortSignal } = {},
    ): Promise<ApiResult<PinnedMessagesList>> =>
      call(
        {
          method: "GET",
          path: apiPaths.channelPins(workspaceId, channelId, page),
          token,
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        },
        workspaceItemRefusals,
        readPinnedMessagesList,
      ),

    /** Pins the message (`true`) or unpins it; nothing changes when it already is (or is not). */
    setMessagePinned: (
      token: string,
      workspaceId: string,
      channelId: string,
      messageId: string,
      pinned: boolean,
    ): Promise<ApiResult<PinMessageResult>> =>
      call(
        {
          method: pinned ? "PUT" : "DELETE",
          path: apiPaths.messagePin(workspaceId, channelId, messageId),
          token,
        },
        pinRefusals,
        readPinMessageResult,
      ),

    /** Saves the message for later (again: back in progress), with a reminder or none. */
    saveMessage: (
      token: string,
      workspaceId: string,
      channelId: string,
      messageId: string,
      remindAt: string | null,
    ): Promise<ApiResult<SavedItem>> =>
      call(
        {
          method: "PUT",
          path: apiPaths.messageSave(workspaceId, channelId, messageId),
          token,
          body: JSON.stringify(remindAt === null ? {} : { remindAt }),
        },
        messageSaveRefusals,
        readSavedItem,
      ),

    /** Unsaves the message; answers the due count after it. */
    unsaveMessage: (
      token: string,
      workspaceId: string,
      channelId: string,
      messageId: string,
    ): Promise<ApiResult<SavedItemsDueCount>> =>
      call(
        { method: "DELETE", path: apiPaths.messageSave(workspaceId, channelId, messageId), token },
        messageSaveRefusals,
        readSavedItemsDueCount,
      ),

    /** A page of the person's saved items of one status. */
    listSavedItems: (
      token: string,
      workspaceId: string,
      page: SavedItemsPage = {},
      request: { readonly signal?: AbortSignal } = {},
    ): Promise<ApiResult<SavedItemsList>> =>
      call(
        {
          method: "GET",
          path: apiPaths.savedItems(workspaceId, page),
          token,
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        },
        workspaceSettingsRefusals,
        readSavedItemsList,
      ),

    /** How many saved items in progress are due, for the More badge. */
    savedItemsDueCount: (
      token: string,
      workspaceId: string,
    ): Promise<ApiResult<SavedItemsDueCount>> =>
      call(
        { method: "GET", path: apiPaths.savedItemsDueCount(workspaceId), token },
        workspaceSettingsRefusals,
        readSavedItemsDueCount,
      ),

    /** Changes one saved item's status, its reminder, or both; answers the item. */
    updateSavedItem: (
      token: string,
      workspaceId: string,
      savedItemId: string,
      change: SavedItemChange,
    ): Promise<ApiResult<SavedItem>> =>
      call(
        {
          method: "PATCH",
          path: apiPaths.savedItem(workspaceId, savedItemId),
          token,
          body: JSON.stringify(change),
        },
        savedItemRefusals,
        readSavedItem,
      ),

    /** Removes one saved item; answers the due count after it. */
    deleteSavedItem: (
      token: string,
      workspaceId: string,
      savedItemId: string,
    ): Promise<ApiResult<SavedItemsDueCount>> =>
      call(
        { method: "DELETE", path: apiPaths.savedItem(workspaceId, savedItemId), token },
        savedItemRefusals,
        readSavedItemsDueCount,
      ),

    /** Every draft the person can still send in the workspace. */
    listDrafts: (token: string, workspaceId: string): Promise<ApiResult<MessageDraftsList>> =>
      call(
        { method: "GET", path: apiPaths.drafts(workspaceId), token },
        workspaceSettingsRefusals,
        readMessageDraftsList,
      ),

    /** Saves a draft of a box, in place of what the box had: it is kept, or over already. */
    saveDraft: (
      token: string,
      workspaceId: string,
      draft: {
        readonly id: string;
        readonly channelId: string;
        readonly parentMessageId: string | null;
        readonly text: string;
        readonly picked: ReadonlyArray<DraftPick>;
      },
    ): Promise<ApiResult<MessageDraftAnswer>> =>
      call(
        {
          method: "PUT",
          path: apiPaths.channelDraft(workspaceId, draft.channelId, draft.id),
          token,
          body: JSON.stringify({
            text: draft.text,
            ...(draft.parentMessageId === null ? {} : { parentMessageId: draft.parentMessageId }),
            ...(draft.picked.length === 0 ? {} : { picked: draft.picked }),
          }),
        },
        draftSaveRefusals,
        readMessageDraftAnswer,
      ),

    /** Ends a draft for good, also one the server never had. */
    deleteDraft: (
      token: string,
      workspaceId: string,
      draftId: string,
    ): Promise<ApiResult<MessageDraftAnswer>> =>
      call(
        { method: "DELETE", path: apiPaths.draft(workspaceId, draftId), token },
        workspaceSettingsRefusals,
        readMessageDraftAnswer,
      ),

    /** Joins a public channel; answers the person's channels after the change. */
    joinChannel: (
      token: string,
      workspaceId: string,
      channelId: string,
    ): Promise<ApiResult<ChannelList>> =>
      call(
        { method: "POST", path: apiPaths.joinChannel(workspaceId, channelId), token },
        workspaceItemRefusals,
        readChannelList,
      ),

    /** Creates a channel; answers it, the person in it as its creator. Not for guests. */
    createChannel: (
      token: string,
      workspaceId: string,
      channel: NewChannel,
    ): Promise<ApiResult<Channel>> =>
      call(
        {
          method: "POST",
          path: apiPaths.channels(workspaceId),
          token,
          body: JSON.stringify(channel),
        },
        channelWriteRefusals,
        readChannel,
      ),

    renameChannel: (
      token: string,
      workspaceId: string,
      channelId: string,
      name: string,
    ): Promise<ApiResult<Channel>> =>
      call(
        {
          method: "PATCH",
          path: apiPaths.channel(workspaceId, channelId),
          token,
          body: JSON.stringify({ name }),
        },
        channelWriteRefusals,
        readChannel,
      ),

    /** Sets what a channel is for; `null` (or blank) for nothing. */
    setChannelDescription: (
      token: string,
      workspaceId: string,
      channelId: string,
      description: string | null,
    ): Promise<ApiResult<Channel>> =>
      call(
        {
          method: "PUT",
          path: apiPaths.channelDescription(workspaceId, channelId),
          token,
          body: JSON.stringify({ description }),
        },
        channelWriteRefusals,
        readChannel,
      ),

    setChannelArchived: (
      token: string,
      workspaceId: string,
      channelId: string,
      archived: boolean,
    ): Promise<ApiResult<Channel>> =>
      call(
        {
          method: "PUT",
          path: apiPaths.channelArchive(workspaceId, channelId),
          token,
          body: JSON.stringify({ archived }),
        },
        channelWriteRefusals,
        readChannel,
      ),

    /** Leaves a channel; answers the person's channels after the change. */
    leaveChannel: (
      token: string,
      workspaceId: string,
      channelId: string,
    ): Promise<ApiResult<ChannelList>> =>
      call(
        { method: "POST", path: apiPaths.leaveChannel(workspaceId, channelId), token },
        workspaceItemRefusals,
        readChannelList,
      ),

    /** Adds a member of the workspace to a channel; answers its people after the change. */
    addChannelMember: (
      token: string,
      workspaceId: string,
      channelId: string,
      userId: string,
    ): Promise<ApiResult<ChannelMemberList>> =>
      call(
        {
          method: "POST",
          path: apiPaths.channelMembers(workspaceId, channelId),
          token,
          body: JSON.stringify({ userId }),
        },
        channelWriteRefusals,
        readChannelMemberList,
      ),

    /** Removes someone from a channel; answers its people after the change. */
    removeChannelMember: (
      token: string,
      workspaceId: string,
      channelId: string,
      userId: string,
    ): Promise<ApiResult<ChannelMemberList>> =>
      call(
        { method: "DELETE", path: apiPaths.channelMember(workspaceId, channelId, userId), token },
        channelWriteRefusals,
        readChannelMemberList,
      ),

    /** The live invite links and email invites, and whether this server sends email. */
    listInvites: (token: string, workspaceId: string): Promise<ApiResult<InviteList>> =>
      call(
        { method: "GET", path: apiPaths.invites(workspaceId), token },
        workspaceInviteRefusals,
        readInviteList,
      ),

    /** Makes an invite link; its whole `link` is in this answer only. */
    createInvite: (
      token: string,
      workspaceId: string,
      choice: InviteChoice,
    ): Promise<ApiResult<CreatedInvite>> =>
      call(
        {
          method: "POST",
          path: apiPaths.invites(workspaceId),
          token,
          body: JSON.stringify(choice),
        },
        workspaceInviteRefusals,
        readCreatedInvite,
      ),

    /** Sends single-use invites to 1 to `maxEmailInvitesPerBatch` addresses. */
    sendEmailInvites: (
      token: string,
      workspaceId: string,
      emails: ReadonlyArray<string>,
      choice: InviteChoice,
    ): Promise<ApiResult<EmailInvitesSent>> =>
      call(
        {
          method: "POST",
          path: apiPaths.emailInvites(workspaceId),
          token,
          body: JSON.stringify({ emails, ...choice }),
        },
        workspaceInviteRefusals,
        readEmailInvitesSent,
      ),

    /** Sends a live email invite again as a fresh link; the old one stops working. */
    resendInvite: (
      token: string,
      workspaceId: string,
      inviteId: string,
    ): Promise<ApiResult<InviteResent>> =>
      call(
        { method: "POST", path: apiPaths.inviteResend(workspaceId, inviteId), token },
        workspaceInviteRefusals,
        readInviteResent,
      ),

    /** Swaps a live copyable link for a fresh one like it, in one write. */
    regenerateInvite: (
      token: string,
      workspaceId: string,
      inviteId: string,
    ): Promise<ApiResult<CreatedInvite>> =>
      call(
        { method: "POST", path: apiPaths.inviteRegenerate(workspaceId, inviteId), token },
        workspaceInviteRefusals,
        readCreatedInvite,
      ),

    /** Stops an invite working; answers the live invites without it. */
    revokeInvite: (
      token: string,
      workspaceId: string,
      inviteId: string,
    ): Promise<ApiResult<InviteList>> =>
      call(
        { method: "DELETE", path: apiPaths.invite(workspaceId, inviteId), token },
        workspaceInviteRefusals,
        readInviteList,
      ),

    /** A channel's people, and the Slack-only people its messages may mention. */
    listChannelMembers: (
      token: string,
      workspaceId: string,
      channelId: string,
    ): Promise<ApiResult<ChannelMemberList>> =>
      call(
        { method: "GET", path: apiPaths.channelMembers(workspaceId, channelId), token },
        workspaceItemRefusals,
        readChannelMemberList,
      ),

    /** The Slack-only people of a synced channel whose names match `query`. */
    searchChannelSlackPeople: (
      token: string,
      workspaceId: string,
      channelId: string,
      query: string,
    ): Promise<ApiResult<ChannelSlackPeopleList>> =>
      call(
        { method: "GET", path: apiPaths.channelSlackPeople(workspaceId, channelId, query), token },
        workspaceItemRefusals,
        readChannelSlackPeopleList,
      ),

    /** A page of a channel's messages by position (`PositionPage`). */
    listMessages: (
      token: string,
      workspaceId: string,
      channelId: string,
      page: PositionPage = {},
    ): Promise<ApiResult<MessagePage>> =>
      call(
        { method: "GET", path: apiPaths.messagesByPosition(workspaceId, channelId, page), token },
        messageRefusals,
        readMessagePage,
      ),

    /** The channel's messages changed after change `changedAfter`, deleted ones included. */
    listMessageChanges: (
      token: string,
      workspaceId: string,
      channelId: string,
      changedAfter: number,
    ): Promise<ApiResult<MessageChanges>> =>
      call(
        {
          method: "GET",
          path: apiPaths.messagesChangedAfter(workspaceId, channelId, changedAfter),
          token,
        },
        messageRefusals,
        readMessageChanges,
      ),

    /**
     * Sends a message, or a reply with `parentMessageId`. The same
     * `clientMessageId` again answers the message already saved, so a retry
     * after a lost answer never posts twice.
     */
    sendMessage: (
      token: string,
      workspaceId: string,
      channelId: string,
      message: {
        readonly clientMessageId: string;
        readonly text: string;
        readonly parentMessageId: string | null;
        readonly alsoInChannel: boolean;
        /** Completed uploads to attach, in order; with one, `text` may be empty. */
        readonly fileIds?: ReadonlyArray<string>;
        /** The draft it was written as: over once the message is saved. */
        readonly draftId?: string | null;
      },
    ): Promise<ApiResult<MessageSent>> =>
      call(
        {
          method: "POST",
          path: apiPaths.sendMessage(workspaceId, channelId),
          token,
          body: JSON.stringify({
            clientMessageId: message.clientMessageId,
            text: message.text,
            ...(message.parentMessageId === null
              ? {}
              : { parentMessageId: message.parentMessageId }),
            ...(message.parentMessageId !== null && message.alsoInChannel
              ? { alsoInChannel: true }
              : {}),
            ...(message.fileIds === undefined || message.fileIds.length === 0
              ? {}
              : { fileIds: message.fileIds }),
            ...(message.draftId === undefined || message.draftId === null
              ? {}
              : { draftId: message.draftId }),
          }),
        },
        sendRefusals,
        readMessageSent,
      ),

    /** Replaces a message's text; `editId` is the same only when the same edit is tried again. */
    editMessage: (
      token: string,
      workspaceId: string,
      channelId: string,
      messageId: string,
      edit: { readonly text: string; readonly editId: string },
    ): Promise<ApiResult<MessageAnswer<"MessageEdited">>> =>
      call(
        {
          method: "PATCH",
          path: apiPaths.message(workspaceId, channelId, messageId),
          token,
          body: JSON.stringify(edit),
        },
        messageRefusals,
        readMessageAnswer("MessageEdited"),
      ),

    deleteMessage: (
      token: string,
      workspaceId: string,
      channelId: string,
      messageId: string,
    ): Promise<ApiResult<MessageDeleted>> =>
      call(
        { method: "DELETE", path: apiPaths.message(workspaceId, channelId, messageId), token },
        messageRefusals,
        readMessageDeleted,
      ),

    /** Adds (`true`) or takes back the person's reaction `emoji`; both are idempotent. */
    setReaction: (
      token: string,
      workspaceId: string,
      channelId: string,
      messageId: string,
      emoji: string,
      reacted: boolean,
    ): Promise<ApiResult<MessageAnswer<"MessageReactionChanged">>> =>
      call(
        {
          method: reacted ? "PUT" : "DELETE",
          path: apiPaths.messageReaction(workspaceId, channelId, messageId, emoji),
          token,
        },
        messageRefusals,
        readMessageAnswer("MessageReactionChanged"),
      ),

    /** Try again for what the person wrote about a message that did not reach Slack. */
    retrySlack: (
      token: string,
      workspaceId: string,
      channelId: string,
      messageId: string,
    ): Promise<ApiResult<SlackSyncRetried>> =>
      call(
        {
          method: "POST",
          path: apiPaths.messageSlackRetry(workspaceId, channelId, messageId),
          token,
        },
        messageRefusals,
        readSlackSyncRetried,
      ),

    /** A thread's parent and a page of its replies: the newest, or those before sequence `before`. */
    listReplies: (
      token: string,
      workspaceId: string,
      channelId: string,
      messageId: string,
      page: { readonly before?: number } = {},
    ): Promise<ApiResult<ThreadPage>> =>
      call(
        {
          method: "GET",
          path: apiPaths.threadReplies(workspaceId, channelId, messageId, page),
          token,
        },
        messageRefusals,
        readThreadPage,
      ),

    markThreadRead: (
      token: string,
      workspaceId: string,
      channelId: string,
      messageId: string,
      sequence: number,
    ): Promise<ApiResult<ThreadReadPosition>> =>
      call(
        {
          method: "POST",
          path: apiPaths.threadRead(workspaceId, channelId, messageId),
          token,
          body: JSON.stringify({ sequence }),
        },
        messageRefusals,
        readThreadReadPosition,
      ),

    setThreadFollow: (
      token: string,
      workspaceId: string,
      channelId: string,
      parentMessageId: string,
      following: boolean,
    ): Promise<ApiResult<ThreadFollowState>> =>
      call(
        {
          method: "PUT",
          path: apiPaths.threadFollow(workspaceId, channelId, parentMessageId),
          token,
          body: JSON.stringify({ following }),
        },
        messageRefusals,
        readThreadFollowState,
      ),

    /** The threads the person follows, newest last reply first. */
    listThreads: (
      token: string,
      workspaceId: string,
      page: { readonly unreadsOnly?: boolean; readonly before?: FollowedThreadsCursor } = {},
    ): Promise<ApiResult<FollowedThreadList>> =>
      call(
        { method: "GET", path: apiPaths.workspaceThreads(workspaceId, page), token },
        workspaceItemRefusals,
        readFollowedThreadList,
      ),

    markChannelRead: (
      token: string,
      workspaceId: string,
      channelId: string,
      sequence: number,
    ): Promise<ApiResult<ChannelReadPosition>> =>
      call(
        {
          method: "POST",
          path: apiPaths.channelRead(workspaceId, channelId),
          token,
          body: JSON.stringify({ sequence }),
        },
        messageRefusals,
        readChannelReadPosition,
      ),

    /** Moves the read position to just before `messageId`; `markId` comes back in the answer. */
    markChannelUnread: (
      token: string,
      workspaceId: string,
      channelId: string,
      mark: { readonly messageId: string; readonly markId: string },
    ): Promise<ApiResult<ChannelUnreadPosition>> =>
      call(
        {
          method: "POST",
          path: apiPaths.channelUnread(workspaceId, channelId),
          token,
          body: JSON.stringify(mark),
        },
        messageRefusals,
        readChannelUnreadPosition,
      ),

    /** A page of the person's Inbox in the workspace, newest activity first. */
    listInbox: (
      token: string,
      workspaceId: string,
      query: InboxQuery = {},
    ): Promise<ApiResult<InboxPage>> =>
      askingForSavedReminders((includeSavedReminders) =>
        call(
          {
            method: "GET",
            // This build reads doc comment and doc public link items, so it asks for them.
            path: apiPaths.inbox(workspaceId, {
              ...query,
              includeDocs: true,
              includePublicDocLinks: true,
              includeSavedReminders,
            }),
            token,
          },
          workspaceItemRefusals,
          readInboxPage,
        ),
      ),

    /** One Inbox item read; answers the Inbox's unread count after it. */
    markInboxItemRead: (
      token: string,
      workspaceId: string,
      item: InboxReadTarget,
    ): Promise<ApiResult<InboxItemRead>> =>
      call(
        {
          method: "POST",
          path: apiPaths.inboxRead(workspaceId),
          token,
          body: JSON.stringify(
            item.kind === "doc_comment"
              ? {
                  kind: item.kind,
                  docId: item.docId,
                  commentId: item.commentId,
                  includePublicDocLinks: true,
                  includeSavedReminders: true,
                }
              : item.kind === "doc_public_link"
                ? {
                    kind: item.kind,
                    docId: item.docId,
                    includeDocs: true,
                    includeSavedReminders: true,
                  }
                : {
                    kind: item.kind,
                    channelId: item.channelId,
                    messageId: item.messageId,
                    ...(item.lastReplySequence === undefined
                      ? {}
                      : { lastReplySequence: item.lastReplySequence }),
                    ...(item.remindedAt === undefined ? {} : { remindedAt: item.remindedAt }),
                    includeDocs: true,
                    includePublicDocLinks: true,
                    includeSavedReminders: true,
                  },
          ),
        },
        messageRefusals,
        readInboxItemRead,
      ),

    /** Every Inbox item read now. */
    markAllInboxRead: (
      token: string,
      workspaceId: string,
    ): Promise<ApiResult<InboxMarkedAllRead>> =>
      askingForSavedReminders((includeSavedReminders) =>
        call(
          {
            method: "POST",
            path: apiPaths.inboxMarkAllRead(workspaceId, {
              includeDocs: true,
              includePublicDocLinks: true,
              includeSavedReminders,
            }),
            token,
          },
          workspaceItemRefusals,
          readInboxMarkedAllRead,
        ),
      ),

    /** The person's own notification setting for one channel or conversation. */
    setChannelNotify: (
      token: string,
      workspaceId: string,
      channelId: string,
      setting: ChannelNotify,
    ): Promise<ApiResult<ChannelNotifySaved>> =>
      call(
        {
          method: "PUT",
          path: apiPaths.channelNotify(workspaceId, channelId),
          token,
          body: JSON.stringify({ setting }),
        },
        workspaceItemRefusals,
        readChannelNotifySaved,
      ),

    /** The account's notification settings, for every workspace and device. */
    getNotificationSettings: (token: string): Promise<ApiResult<ServerNotificationSettings>> =>
      call(
        { method: "GET", path: apiPaths.notificationSettings, token },
        workspaceRefusals,
        readServerNotificationSettings,
      ),

    /** Saves the account's notification settings whole; answers what was saved. */
    saveNotificationSettings: (
      token: string,
      settings: NotificationSettingsSave,
    ): Promise<ApiResult<ServerNotificationSettings>> =>
      call(
        {
          method: "PUT",
          path: apiPaths.notificationSettings,
          token,
          body: JSON.stringify(settings),
        },
        workspaceRefusals,
        readServerNotificationSettings,
      ),

    /** Whether the account allows product analytics, on every device and on the server. */
    getAnalyticsPreference: (token: string): Promise<ApiResult<boolean>> =>
      call(
        { method: "GET", path: apiPaths.analyticsPreference, token },
        workspaceRefusals,
        readAnalyticsPreference,
      ),

    /** Saves it; answers what was saved. */
    saveAnalyticsPreference: (token: string, enabled: boolean): Promise<ApiResult<boolean>> =>
      call(
        {
          method: "PUT",
          path: apiPaths.analyticsPreference,
          token,
          body: JSON.stringify({ enabled }),
        },
        workspaceRefusals,
        readAnalyticsPreference,
      ),

    /**
     * Registers this phone's APNs token for the signed-in person. `signal`
     * cancels it when the account changes before it is answered.
     */
    registerPushDevice: (
      token: string,
      device: PushDevice,
      request: { readonly signal?: AbortSignal } = {},
    ): Promise<ApiResult<TagOnly<"PushDeviceRegistered">>> =>
      call(
        {
          method: "POST",
          path: apiPaths.pushDevices,
          token,
          body: JSON.stringify(device),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        },
        workspaceRefusals,
        readTagOnly("PushDeviceRegistered"),
      ),

    /**
     * The person's app badge now, the number every push carries: unread
     * direct messages and mentions over all their workspaces.
     */
    getAppBadge: (token: string): Promise<ApiResult<AppBadge>> =>
      call({ method: "GET", path: apiPaths.appBadge, token }, workspaceRefusals, readAppBadge),

    /** Stops pushes to this phone for the person whose session `token` is. */
    unregisterPushDevice: (
      token: string,
      device: Omit<PushDevice, "bundleId">,
    ): Promise<ApiResult<TagOnly<"PushDeviceUnregistered">>> =>
      call(
        {
          method: "DELETE",
          path: apiPaths.pushDevices,
          token,
          body: JSON.stringify({
            platform: device.platform,
            token: device.token,
            environment: device.environment,
          }),
        },
        workspaceRefusals,
        readTagOnly("PushDeviceUnregistered"),
      ),

    /**
     * A page of one tab of the workspace's search results. `signal` cancels
     * it when a newer search, a tab or filter change, or a switch of
     * workspace or account makes its answer useless.
     */
    searchWorkspace: (
      token: string,
      workspaceId: string,
      search: WorkspaceSearchOptions = {},
      request: { readonly signal?: AbortSignal } = {},
    ): Promise<ApiResult<SearchResults>> =>
      call(
        {
          method: "GET",
          path: apiPaths.search(workspaceId, search),
          token,
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        },
        workspaceItemRefusals,
        readSearchResults,
      ),

    /**
     * Starts the upload of a file to a channel (step 1 of `MessageFiles.ts`):
     * the answer gives its id, the size of a piece and how many to send.
     * `installationId` lets the removal of unsent uploads find it later.
     */
    startFileUpload: (
      token: string,
      workspaceId: string,
      channelId: string,
      request: StartFileUpload,
    ): Promise<ApiResult<FileUploadStarted>> =>
      call(
        {
          method: "POST",
          path: apiPaths.channelFiles(workspaceId, channelId),
          token,
          body: JSON.stringify({
            name: request.name,
            size: request.size,
            ...(request.width === undefined || request.height === undefined
              ? {}
              : { width: request.width, height: request.height }),
            installationId: request.installationId,
          }),
        },
        fileRefusals,
        readFileUploadStarted,
      ),

    /**
     * Stores piece `piece` (from 1) of an upload, its raw bytes as the body.
     * A piece sent again replaces the one before; `signal` cancels it.
     */
    putFilePiece: (
      token: string,
      workspaceId: string,
      channelId: string,
      fileId: string,
      piece: number,
      bytes: Uint8Array<ArrayBuffer>,
      signal?: AbortSignal,
    ): Promise<ApiResult<FilePieceStored>> =>
      call(
        {
          method: "PUT",
          path: apiPaths.filePiece(workspaceId, channelId, fileId, piece),
          token,
          body: bytes,
          timeoutMs: pieceTimeoutMs,
          ...(signal === undefined ? {} : { signal }),
        },
        fileRefusals,
        readFilePieceStored,
      ),

    /** Stores the app's own small preview of an image, after piece 1 and before completing. */
    putFilePreview: (
      token: string,
      workspaceId: string,
      channelId: string,
      fileId: string,
      bytes: Uint8Array<ArrayBuffer>,
      signal?: AbortSignal,
    ): Promise<ApiResult<FilePreviewStored>> =>
      call(
        {
          method: "PUT",
          path: apiPaths.filePreview(workspaceId, channelId, fileId),
          token,
          body: bytes,
          timeoutMs: fileStepTimeoutMs,
          ...(signal === undefined ? {} : { signal }),
        },
        fileRefusals,
        readFilePreviewStored,
      ),

    /** Completes an upload whose pieces are all stored: the file is then ready to send. */
    completeFileUpload: (
      token: string,
      workspaceId: string,
      channelId: string,
      fileId: string,
      signal?: AbortSignal,
    ): Promise<ApiResult<FileUploadCompleted>> =>
      call(
        {
          method: "POST",
          path: apiPaths.fileComplete(workspaceId, channelId, fileId),
          token,
          timeoutMs: fileStepTimeoutMs,
          ...(signal === undefined ? {} : { signal }),
        },
        fileRefusals,
        readFileUploadCompleted,
      ),

    /** Removes the person's own upload not sent, giving back its open-upload slot. */
    deleteUnsentUpload: (
      token: string,
      workspaceId: string,
      channelId: string,
      fileId: string,
    ): Promise<ApiResult<FileUploadRemoved>> =>
      call(
        { method: "DELETE", path: apiPaths.channelFile(workspaceId, channelId, fileId), token },
        fileRefusals,
        readFileUploadRemoved,
      ),

    /**
     * Removes every unsent upload this installation started for the person,
     * in every workspace, except `keep` (at most `maxKeptUploads`): what a
     * crash or a force-quit left behind.
     */
    removeUnsentUploads: (
      token: string,
      installationId: string,
      keep: ReadonlyArray<string>,
    ): Promise<ApiResult<UnsentUploadsRemoved>> =>
      call(
        {
          method: "POST",
          path: apiPaths.unsentUploadsRemove,
          token,
          body: JSON.stringify({ installationId, keep }),
        },
        ["InvalidWorkspaceRequest"],
        readUnsentUploadsRemoved,
      ),

    /**
     * The request that reads a file's bytes (`part: "file"`) or its preview,
     * for the phone's downloader: the session goes in a header, never in the
     * address, with the same `origin` every call sends.
     */
    fileReadRequest: (
      token: string,
      workspaceId: string,
      channelId: string,
      fileId: string,
      part: "file" | "preview",
    ): FileReadRequest => ({
      url: `${options.serverOrigin}${
        part === "file"
          ? apiPaths.fileContent(workspaceId, channelId, fileId)
          : apiPaths.filePreview(workspaceId, channelId, fileId)
      }`,
      headers: { origin, authorization: `Bearer ${token}` },
    }),

    /** The workspace's Slack connection as this member sees it. Never a token. */
    getSlackConnection: (token: string, workspaceId: string): Promise<ApiResult<SlackConnection>> =>
      call(
        { method: "GET", path: apiPaths.slack(workspaceId), token },
        slackRefusals,
        readSlackConnection,
      ),

    /** Starts a connection: Slack's authorize address to open, and the attempt's id. */
    startSlackConnect: (
      token: string,
      workspaceId: string,
      request: StartSlackConnect,
    ): Promise<ApiResult<SlackConnectStarted>> =>
      call(
        {
          method: "POST",
          path: apiPaths.slackConnect(workspaceId),
          token,
          body: JSON.stringify({
            purpose: request.purpose,
            desktopBuild: request.desktopBuild,
            ...(request.dms === true ? { dms: true } : {}),
          }),
        },
        slackRefusals,
        readSlackConnectStarted,
      ),

    /**
     * Finishes a connection with the one-time code Slack's page handed back.
     * Only the person who started may finish; for anyone else the code is
     * "not found". The answer names the workspace it connected.
     */
    finishSlackConnect: (token: string, code: string): Promise<ApiResult<SlackConnectFinished>> =>
      call(
        {
          method: "POST",
          path: apiPaths.slackConnectFinish,
          token,
          body: JSON.stringify({ code }),
        },
        slackFinishRefusals,
        readSlackConnectFinished,
      ),

    /** Disconnects the person's own Slack account here; answers the connection. */
    disconnectSlackAccount: (
      token: string,
      workspaceId: string,
      choice: { readonly removeCopies?: boolean } = {},
    ): Promise<ApiResult<SlackConnection>> =>
      call(
        {
          method: "POST",
          path: apiPaths.slackAccountDisconnect(workspaceId),
          token,
          body: JSON.stringify(choice.removeCopies === true ? { removeCopies: true } : {}),
        },
        slackRefusals,
        readSlackConnection,
      ),

    /** Reads the people and channels from Slack again (owners and admins); answers the connection. */
    refreshSlack: (token: string, workspaceId: string): Promise<ApiResult<SlackConnection>> =>
      call(
        { method: "POST", path: apiPaths.slackRefresh(workspaceId), token },
        slackRefusals,
        readSlackConnection,
      ),

    /** One page of the Slack channels Zeke read, by name, with their links (everyone but guests). */
    listSlackChannels: (
      token: string,
      workspaceId: string,
      page: SlackChannelsQuery = {},
      signal?: AbortSignal,
    ): Promise<ApiResult<SlackChannelsPage>> =>
      call(
        {
          method: "GET",
          path: apiPaths.slackChannels(workspaceId, page),
          token,
          ...(signal === undefined ? {} : { signal }),
        },
        slackRefusals,
        readSlackChannelsPage,
      ),

    /** The Zeke channels an owner or admin may link the Slack channel `slackChannelId` to. */
    listSlackLinkChoices: (
      token: string,
      workspaceId: string,
      slackChannelId: string,
    ): Promise<ApiResult<SlackLinkChoices>> =>
      call(
        { method: "GET", path: apiPaths.slackLinkChoices(workspaceId, slackChannelId), token },
        slackRefusals,
        readSlackLinkChoices,
      ),

    /** Links a Slack channel (Zeke's own `id` for it) to a new or an existing channel. */
    linkSlackChannel: (
      token: string,
      workspaceId: string,
      slackChannelId: string,
      target: SlackLinkTarget,
    ): Promise<ApiResult<SlackChannelLinked>> =>
      call(
        {
          method: "POST",
          path: apiPaths.slackLinks(workspaceId),
          token,
          body: JSON.stringify({
            slackChannelId,
            target:
              target.kind === "new"
                ? { kind: "new" }
                : { kind: "existing", channelId: target.channelId },
          }),
        },
        slackRefusals,
        readSlackChannelLinked,
      ),

    /** Turns one link off; the channel and its messages stay. */
    unlinkSlackChannel: (
      token: string,
      workspaceId: string,
      linkId: string,
    ): Promise<ApiResult<SlackChannelUnlinked>> =>
      call(
        { method: "DELETE", path: apiPaths.slackLink(workspaceId, linkId), token },
        slackRefusals,
        readSlackChannelUnlinked,
      ),

    /** Turns DM sync on for the signed-in person alone, with their own Slack account. */
    startSlackDmSync: (token: string, workspaceId: string): Promise<ApiResult<SlackConnection>> =>
      call(
        { method: "POST", path: apiPaths.slackDmsStart(workspaceId), token },
        slackRefusals,
        readSlackConnection,
      ),

    /** Turns DM sync off for the signed-in person alone, keeping or removing the copies. */
    stopSlackDmSync: (
      token: string,
      workspaceId: string,
      removeCopies: boolean,
    ): Promise<ApiResult<SlackConnection>> =>
      call(
        {
          method: "POST",
          path: apiPaths.slackDmsStop(workspaceId),
          token,
          body: JSON.stringify({ removeCopies }),
        },
        slackRefusals,
        readSlackConnection,
      ),

    /** Stops Slack sync on a single DM conversation for the signed-in person. */
    stopChannelSlackDmSync: (
      token: string,
      workspaceId: string,
      channelId: string,
    ): Promise<ApiResult<SlackDmLinkUpdated>> =>
      call(
        {
          method: "POST",
          path: apiPaths.slackDmStop(workspaceId, channelId),
          token,
        },
        slackRefusals,
        readSlackDmLinkUpdated,
      ),

    /** Resumes Slack sync on a single DM conversation for the signed-in person. */
    resumeChannelSlackDmSync: (
      token: string,
      workspaceId: string,
      channelId: string,
    ): Promise<ApiResult<SlackDmLinkUpdated>> =>
      call(
        {
          method: "POST",
          path: apiPaths.slackDmResume(workspaceId, channelId),
          token,
        },
        slackRefusals,
        readSlackDmLinkUpdated,
      ),

    /** The regular check that keeps a live connection (`liveCheckPath`). */
    checkLive: (token: string, workspaceId: string): Promise<ApiResult<TagOnly<"LiveChecked">>> =>
      call(
        { method: "POST", path: apiPaths.liveCheck(workspaceId), token },
        workspaceItemRefusals,
        readTagOnly("LiveChecked"),
      ),

    /** The person's docs, most recently changed first, and their own folders. */
    listDocs: (token: string, workspaceId: string): Promise<ApiResult<DocList>> =>
      call(
        { method: "GET", path: apiPaths.docs(workspaceId), token },
        workspaceSettingsRefusals,
        readDocList,
      ),

    /**
     * A new Private doc of the person's own, in one of their folders with
     * `folderId`; a deck or workbook with `kind` (a prose doc when left out).
     */
    createDoc: (
      token: string,
      workspaceId: string,
      request: {
        readonly title?: string;
        readonly folderId?: string | null;
        readonly kind?: DocKind;
      } = {},
    ): Promise<ApiResult<Doc>> =>
      call(
        { method: "POST", path: apiPaths.docs(workspaceId), token, body: JSON.stringify(request) },
        docFolderRefusals,
        readDoc,
      ),

    renameDoc: (
      token: string,
      workspaceId: string,
      docId: string,
      title: string,
    ): Promise<ApiResult<Doc>> =>
      call(
        {
          method: "PATCH",
          path: apiPaths.doc(workspaceId, docId),
          token,
          body: JSON.stringify({ title }),
        },
        docRefusals,
        readDoc,
      ),

    /** Moves the doc into one of its owner's folders, or out (`null`). */
    moveDoc: (
      token: string,
      workspaceId: string,
      docId: string,
      folderId: string | null,
    ): Promise<ApiResult<Doc>> =>
      call(
        {
          method: "PUT",
          path: apiPaths.docFolderPlace(workspaceId, docId),
          token,
          body: JSON.stringify({ folderId }),
        },
        [...docRefusals, "DocFolderNotFound"],
        readDoc,
      ),

    /** The Spaces the person is in, by name (`GET workspaceSpacesPath`). */
    listSpaces: (token: string, workspaceId: string): Promise<ApiResult<SpaceList>> =>
      call(
        { method: "GET", path: apiPaths.spaces(workspaceId), token },
        spaceRefusals,
        readSpaceList,
      ),

    /** A new Space the person makes and edits, with its first members, if any, in the same write. */
    createSpace: (
      token: string,
      workspaceId: string,
      request: {
        readonly name: string;
        readonly description?: string | null;
        readonly members?: { readonly userIds: ReadonlyArray<string>; readonly role: DocRole };
      },
    ): Promise<ApiResult<SpaceDetails>> =>
      call(
        {
          method: "POST",
          path: apiPaths.spaces(workspaceId),
          token,
          body: JSON.stringify(request),
        },
        spaceRefusals,
        readSpaceDetails,
      ),

    /** One Space with its members. */
    getSpace: (
      token: string,
      workspaceId: string,
      spaceId: string,
    ): Promise<ApiResult<SpaceDetails>> =>
      call(
        { method: "GET", path: apiPaths.space(workspaceId, spaceId), token },
        spaceRefusals,
        readSpaceDetails,
      ),

    /** Renames or describes a Space (editors); a field left out stays, a blank description clears it. */
    updateSpace: (
      token: string,
      workspaceId: string,
      spaceId: string,
      request: { readonly name?: string; readonly description?: string | null },
    ): Promise<ApiResult<SpaceDetails>> =>
      call(
        {
          method: "PATCH",
          path: apiPaths.space(workspaceId, spaceId),
          token,
          body: JSON.stringify(request),
        },
        spaceRefusals,
        readSpaceDetails,
      ),

    /** Deletes a Space; its documents become Private to their owners. */
    deleteSpace: (
      token: string,
      workspaceId: string,
      spaceId: string,
    ): Promise<ApiResult<SpaceDeleted>> =>
      call(
        { method: "DELETE", path: apiPaths.space(workspaceId, spaceId), token },
        spaceRefusals,
        readSpaceDeleted,
      ),

    /** A Space's documents, most recently changed first. */
    listSpaceDocs: (
      token: string,
      workspaceId: string,
      spaceId: string,
    ): Promise<ApiResult<SpaceDocList>> =>
      call(
        { method: "GET", path: apiPaths.spaceDocs(workspaceId, spaceId), token },
        spaceRefusals,
        readSpaceDocList,
      ),

    /** A new document in a Space (editors): a prose doc, a deck or a workbook. */
    createSpaceDoc: (
      token: string,
      workspaceId: string,
      spaceId: string,
      request: {
        readonly title?: string;
        readonly folderId?: string | null;
        readonly kind?: DocKind;
      } = {},
    ): Promise<ApiResult<Doc>> =>
      call(
        {
          method: "POST",
          path: apiPaths.spaceDocs(workspaceId, spaceId),
          token,
          body: JSON.stringify(request),
        },
        spaceDocRefusals,
        readDoc,
      ),

    /** Adds a member to a Space, or changes their role (editors). Answers the Space with its members. */
    setSpaceMember: (
      token: string,
      workspaceId: string,
      spaceId: string,
      member: { readonly userId: string; readonly role: DocRole },
    ): Promise<ApiResult<SpaceDetails>> =>
      call(
        {
          method: "POST",
          path: apiPaths.spaceMembers(workspaceId, spaceId),
          token,
          body: JSON.stringify(member),
        },
        spaceRefusals,
        readSpaceDetails,
      ),

    /** Removes another member from a Space (editors). Answers the Space with its members. */
    removeSpaceMember: (
      token: string,
      workspaceId: string,
      spaceId: string,
      userId: string,
    ): Promise<ApiResult<SpaceDetails>> =>
      call(
        { method: "DELETE", path: apiPaths.spaceMember(workspaceId, spaceId, userId), token },
        spaceRefusals,
        readSpaceDetails,
      ),

    /** Leaves a Space; refused for its last editor. */
    leaveSpace: (
      token: string,
      workspaceId: string,
      spaceId: string,
    ): Promise<ApiResult<SpaceLeft>> =>
      call(
        { method: "POST", path: apiPaths.spaceLeave(workspaceId, spaceId), token, body: "{}" },
        spaceRefusals,
        readSpaceLeft,
      ),

    /** Moves a doc of the person's own into a Space where they can edit. Answers its details. */
    moveDocToSpace: (
      token: string,
      workspaceId: string,
      docId: string,
      spaceId: string,
    ): Promise<ApiResult<DocDetails>> =>
      call(
        {
          method: "PUT",
          path: apiPaths.docSpacePlace(workspaceId, docId),
          token,
          body: JSON.stringify({ spaceId }),
        },
        spaceDocRefusals,
        readDocDetails,
      ),

    /**
     * Puts a document of the Space `spaceId` in one of its folders, or out of
     * any (`null`), on top (editors); `DocPlaceChanged` once it is in another.
     */
    setDocSpaceFolder: (
      token: string,
      workspaceId: string,
      docId: string,
      folderId: string | null,
      spaceId: string,
    ): Promise<ApiResult<Doc>> =>
      call(
        {
          method: "PUT",
          path: apiPaths.docSpaceFolder(workspaceId, docId),
          token,
          body: JSON.stringify({ folderId, spaceId }),
        },
        [...spaceDocRefusals, "DocPlaceChanged"],
        readDoc,
      ),

    /** A new folder in a Space (editors), for everyone in it. */
    createSpaceFolder: (
      token: string,
      workspaceId: string,
      spaceId: string,
      name: string,
    ): Promise<ApiResult<SpaceFolder>> =>
      call(
        {
          method: "POST",
          path: apiPaths.spaceFolders(workspaceId, spaceId),
          token,
          body: JSON.stringify({ name }),
        },
        spaceRefusals,
        readSpaceFolder,
      ),

    renameSpaceFolder: (
      token: string,
      workspaceId: string,
      spaceId: string,
      folderId: string,
      name: string,
    ): Promise<ApiResult<SpaceFolder>> =>
      call(
        {
          method: "PATCH",
          path: apiPaths.spaceFolder(workspaceId, spaceId, folderId),
          token,
          body: JSON.stringify({ name }),
        },
        spaceFolderRefusals,
        readSpaceFolder,
      ),

    /** Deletes a Space's folder (editors); its documents move to the Space's top. */
    deleteSpaceFolder: (
      token: string,
      workspaceId: string,
      spaceId: string,
      folderId: string,
    ): Promise<ApiResult<SpaceFolderDeleted>> =>
      call(
        { method: "DELETE", path: apiPaths.spaceFolder(workspaceId, spaceId, folderId), token },
        spaceFolderRefusals,
        readSpaceFolderDeleted,
      ),

    /** Deletes the doc for everyone who has it. */
    deleteDoc: (
      token: string,
      workspaceId: string,
      docId: string,
    ): Promise<ApiResult<DocDeleted>> =>
      call(
        { method: "DELETE", path: apiPaths.doc(workspaceId, docId), token },
        docRefusals,
        readDocDeleted,
      ),

    createDocFolder: (
      token: string,
      workspaceId: string,
      name: string,
    ): Promise<ApiResult<DocFolder>> =>
      call(
        {
          method: "POST",
          path: apiPaths.docFolders(workspaceId),
          token,
          body: JSON.stringify({ name }),
        },
        workspaceSettingsRefusals,
        readDocFolder,
      ),

    renameDocFolder: (
      token: string,
      workspaceId: string,
      folderId: string,
      name: string,
    ): Promise<ApiResult<DocFolder>> =>
      call(
        {
          method: "PATCH",
          path: apiPaths.docFolder(workspaceId, folderId),
          token,
          body: JSON.stringify({ name }),
        },
        docFolderRefusals,
        readDocFolder,
      ),

    /** Deletes one of the person's folders; its docs move to the top level. */
    deleteDocFolder: (
      token: string,
      workspaceId: string,
      folderId: string,
    ): Promise<ApiResult<DocFolderDeleted>> =>
      call(
        { method: "DELETE", path: apiPaths.docFolder(workspaceId, folderId), token },
        docFolderRefusals,
        readDocFolderDeleted,
      ),

    /** One doc with its owner and access list. */
    getDocDetails: (
      token: string,
      workspaceId: string,
      docId: string,
    ): Promise<ApiResult<DocDetails>> =>
      call(
        { method: "GET", path: apiPaths.doc(workspaceId, docId), token },
        docRefusals,
        readDocDetails,
      ),

    /**
     * What a whiteboard's cards show the token's person, one for each of
     * `sources` in order; at most `boardCardsMaxTargets`.
     */
    whiteboardCards: (
      token: string,
      workspaceId: string,
      sources: ReadonlyArray<BoardCardSource>,
      signal?: AbortSignal,
    ): Promise<ApiResult<ReadonlyArray<AnsweredBoardCard>>> =>
      call(
        {
          method: "POST",
          path: apiPaths.whiteboardCards(workspaceId),
          token,
          body: JSON.stringify({ targets: sources }),
          ...(signal === undefined ? {} : { signal }),
        },
        docRefusals,
        readBoardCards(sources),
      ),

    /** The deck, speaker notes included, or workbook a card is drawn from. */
    whiteboardCardState: (
      token: string,
      workspaceId: string,
      kind: BoardCardStateKind,
      docId: string,
      signal?: AbortSignal,
    ): Promise<ApiResult<BoardCardState>> =>
      call(
        {
          method: "GET",
          path: apiPaths.whiteboardCardState(workspaceId, kind, docId),
          token,
          timeoutMs: boardCardStateTimeoutMs,
          ...(signal === undefined ? {} : { signal }),
        },
        docRefusals,
        readBoardCardState,
      ),

    /** Adds an entry to the doc's access list, or changes its role; its owner only. */
    shareDoc: (
      token: string,
      workspaceId: string,
      docId: string,
      target: DocShareTarget,
      role: DocRole,
    ): Promise<ApiResult<DocDetails>> =>
      call(
        {
          method: "POST",
          path: apiPaths.docShare(workspaceId, docId),
          token,
          body: JSON.stringify({ target, role }),
        },
        docRefusals,
        readDocDetails,
      ),

    /** Removes an entry from the doc's access list; its owner only. */
    unshareDoc: (
      token: string,
      workspaceId: string,
      docId: string,
      target: DocShareTarget,
    ): Promise<ApiResult<DocDetails>> =>
      call(
        {
          method: "POST",
          path: apiPaths.docUnshare(workspaceId, docId),
          token,
          body: JSON.stringify({ target }),
        },
        docRefusals,
        readDocDetails,
      ),

    /** Removes every entry, so the doc is Private again; its owner only. */
    makeDocPrivate: (
      token: string,
      workspaceId: string,
      docId: string,
    ): Promise<ApiResult<DocDetails>> =>
      call(
        { method: "POST", path: apiPaths.docMakePrivate(workspaceId, docId), token },
        docRefusals,
        readDocDetails,
      ),

    /** Turns the doc's public link on (a new address each time) or off; its owner and editors. */
    setDocPublicLink: (
      token: string,
      workspaceId: string,
      docId: string,
      enabled: boolean,
    ): Promise<ApiResult<DocDetails>> =>
      call(
        {
          method: "POST",
          path: apiPaths.docPublicLink(workspaceId, docId),
          token,
          body: JSON.stringify({ enabled }),
        },
        [...docRefusals, "PublicDocLinksDisabled"],
        readDocDetails,
      ),

    /**
     * The people only on Slack the share picker shows as not pickable:
     * matched to no member, of this company, and not an app. A guest, a
     * workspace without Slack, or any failure shows no one.
     */
    searchDocShareSlackPeople: async (
      token: string,
      workspaceId: string,
      query: string,
    ): Promise<ReadonlyArray<Pick<SlackPeoplePerson, "id" | "name">>> => {
      const page = await call(
        { method: "GET", path: apiPaths.docShareSlackPeople(workspaceId, query), token },
        slackRefusals,
        readSlackPeoplePage,
      );
      if (!page.ok) {
        return [];
      }
      return page.value.people.flatMap((person) =>
        person.match === null && !person.external && person.kind === "person"
          ? [{ id: person.id, name: person.name }]
          : [],
      );
    },

    /**
     * Reads the person's access to the doc again and hands it to the doc's
     * room; an open doc calls it regularly (`docLiveCheckPath`).
     */
    checkDocLive: (
      token: string,
      workspaceId: string,
      docId: string,
    ): Promise<ApiResult<DocLiveChecked>> =>
      call(
        { method: "POST", path: apiPaths.docLiveCheck(workspaceId, docId), token },
        docRefusals,
        readDocLiveChecked,
      ),

    /** The doc's comments, open and resolved; a viewer is refused. */
    listDocComments: (
      token: string,
      workspaceId: string,
      docId: string,
    ): Promise<ApiResult<DocCommentList>> =>
      call(
        { method: "GET", path: apiPaths.docComments(workspaceId, docId), token },
        docRefusals,
        readDocCommentList,
      ),

    /**
     * A new comment: on the text `anchor` names, on the block
     * `targetBlockId` names (an image), or on the doc as a whole with neither.
     */
    createDocComment: (
      token: string,
      workspaceId: string,
      docId: string,
      comment: {
        readonly body: string;
        readonly quote: string;
        readonly anchor?: DocCommentAnchor | BoardCommentAnchor | null;
        /** The block (an image) the comment stands on as a whole; never with an `anchor`. */
        readonly targetBlockId?: string | null;
        readonly mentionedUserIds?: ReadonlyArray<string>;
      },
    ): Promise<ApiResult<DocComment>> =>
      call(
        {
          method: "POST",
          path: apiPaths.docComments(workspaceId, docId),
          token,
          body: JSON.stringify(comment),
        },
        docRefusals,
        readDocComment,
      ),

    replyToDocComment: (
      token: string,
      workspaceId: string,
      docId: string,
      commentId: string,
      reply: { readonly body: string; readonly mentionedUserIds?: ReadonlyArray<string> },
    ): Promise<ApiResult<DocCommentReply>> =>
      call(
        {
          method: "POST",
          path: apiPaths.docCommentReplies(workspaceId, docId, commentId),
          token,
          body: JSON.stringify(reply),
        },
        docCommentRefusals,
        readDocCommentReply,
      ),

    /** Resolves the comment, or reopens it (`false`). */
    setDocCommentResolved: (
      token: string,
      workspaceId: string,
      docId: string,
      commentId: string,
      resolved: boolean,
    ): Promise<ApiResult<DocComment>> =>
      call(
        {
          method: "POST",
          path: apiPaths.docCommentResolve(workspaceId, docId, commentId),
          token,
          body: JSON.stringify({ resolved }),
        },
        docCommentRefusals,
        readDocComment,
      ),

    /** What agents changed in a Space's doc, turn by turn, the latest first. */
    listDocAgentRuns: (
      token: string,
      workspaceId: string,
      docId: string,
    ): Promise<ApiResult<{ readonly runs: ReadonlyArray<DocAgentRunShown> }>> =>
      call(
        { method: "GET", path: apiPaths.docAgentRuns(workspaceId, docId), token },
        docRefusals,
        readDocAgentRunList,
      ),

    /** One of them with where its changes are, and for the doc's editors what was there before. */
    getDocAgentRun: (
      token: string,
      workspaceId: string,
      docId: string,
      runId: string,
    ): Promise<ApiResult<DocAgentRunDetailShown>> =>
      call(
        { method: "GET", path: apiPaths.docAgentRun(workspaceId, docId, runId), token },
        docAgentRunRefusals,
        readDocAgentRunDetail,
      ),

    /** Takes back what nobody edited since; the same answer when it was undone before. */
    undoDocAgentRun: (
      token: string,
      workspaceId: string,
      docId: string,
      runId: string,
    ): Promise<ApiResult<DocAgentRunDetailShown>> =>
      call(
        {
          method: "POST",
          path: apiPaths.docAgentRunUndo(workspaceId, docId, runId),
          token,
          body: "{}",
        },
        [...docAgentRunRefusals, "DocAgentChangeTooLarge"],
        readDocAgentRunDetail,
      ),

    /** The doc's kept versions, newest first; editors only. */
    listDocVersions: (
      token: string,
      workspaceId: string,
      docId: string,
    ): Promise<ApiResult<DocVersionList>> =>
      call(
        { method: "GET", path: apiPaths.docVersions(workspaceId, docId), token },
        docRefusals,
        readDocVersionList,
      ),

    /** One kept version with its Yjs state; editors only. */
    getDocVersion: (
      token: string,
      workspaceId: string,
      docId: string,
      versionId: string,
    ): Promise<ApiResult<DocVersionDetail>> =>
      call(
        { method: "GET", path: apiPaths.docVersion(workspaceId, docId, versionId), token },
        docVersionRefusals,
        readDocVersionDetail,
      ),

    /** Opens a kept version as a new Private doc of the person's own; editors only. */
    copyDocVersion: (
      token: string,
      workspaceId: string,
      docId: string,
      versionId: string,
    ): Promise<ApiResult<Doc>> =>
      call(
        {
          method: "POST",
          path: apiPaths.docVersionCopy(workspaceId, docId, versionId),
          token,
          body: "{}",
        },
        docVersionRefusals,
        readDoc,
      ),

    /**
     * Adds an image to the doc, its raw bytes as the body; editors only.
     * The server reads its kind and sides from the bytes.
     */
    uploadDocImage: (
      token: string,
      workspaceId: string,
      docId: string,
      bytes: Uint8Array<ArrayBuffer>,
    ): Promise<ApiResult<DocImageUploaded>> =>
      call(
        {
          method: "POST",
          path: docImagesPath(workspaceId, docId),
          token,
          body: bytes,
          timeoutMs: docImageUploadTimeoutMs,
        },
        docImageRefusals,
        readDocImageUploaded,
      ),

    /** One image's bytes, at most `maxBytes`; anyone who may open the doc. */
    readDocImage: (
      token: string,
      workspaceId: string,
      docId: string,
      imageId: string,
      maxBytes: number,
      signal?: AbortSignal,
    ): Promise<ApiResult<Uint8Array>> =>
      readBytes(
        {
          path: docImagePath(workspaceId, docId, imageId),
          token,
          timeoutMs: docImageReadTimeoutMs,
          ...(signal === undefined ? {} : { signal }),
        },
        docImageRefusals,
        maxBytes,
      ),

    /** Every page the doc's previews may name; anyone who may open it, viewers too. */
    listDocLinkPreviews: (
      token: string,
      workspaceId: string,
      docId: string,
    ): Promise<ApiResult<DocLinkPreviewList>> =>
      call(
        { method: "GET", path: docLinkPreviewsPath(workspaceId, docId), token },
        docRefusals,
        readDocLinkPreviewList,
      ),

    /** Has the server read a pasted link's page and list it on the doc; editors only. */
    resolveDocLinkPreview: (
      token: string,
      workspaceId: string,
      docId: string,
      url: string,
    ): Promise<ApiResult<DocLinkPreviewResolved>> =>
      call(
        {
          method: "POST",
          path: docLinkPreviewsResolvePath(workspaceId, docId),
          token,
          body: JSON.stringify({ url }),
        },
        docLinkPreviewRefusals,
        readDocLinkPreviewResolved,
      ),

    /** A listed page's image or its site's icon, at most `maxBytes`; anyone who may open the doc. */
    readDocLinkPreviewPicture: (
      token: string,
      workspaceId: string,
      docId: string,
      pageId: string,
      picture: "image" | "icon",
      maxBytes: number,
    ): Promise<ApiResult<Uint8Array>> =>
      readBytes(
        { path: docLinkPreviewPicturePath(workspaceId, docId, pageId, picture), token },
        docLinkPreviewRefusals,
        maxBytes,
      ),

    /** Whether the workspace allows public links, and every doc with one on; owners and admins. */
    listWorkspacePublicDocLinks: (
      token: string,
      workspaceId: string,
    ): Promise<ApiResult<WorkspacePublicDocLinks>> =>
      call(
        { method: "GET", path: apiPaths.workspacePublicDocLinks(workspaceId), token },
        workspaceSettingsRefusals,
        readWorkspacePublicDocLinks,
      ),

    /** Allows public links in the workspace, or turns every one off at once; owners and admins. */
    setWorkspacePublicDocLinks: (
      token: string,
      workspaceId: string,
      enabled: boolean,
    ): Promise<ApiResult<WorkspacePublicDocLinks>> =>
      call(
        {
          method: "PATCH",
          path: apiPaths.workspacePublicDocLinks(workspaceId),
          token,
          body: JSON.stringify({ enabled }),
        },
        workspaceSettingsRefusals,
        readWorkspacePublicDocLinks,
      ),

    /** Turns one doc's public link off, whether or not the owner or admin has the doc. */
    revokeWorkspacePublicDocLink: (
      token: string,
      workspaceId: string,
      docId: string,
    ): Promise<ApiResult<WorkspacePublicDocLinks>> =>
      call(
        { method: "DELETE", path: apiPaths.workspacePublicDocLink(workspaceId, docId), token },
        [...workspaceSettingsRefusals, "PublicDocLinkNotFound"],
        readWorkspacePublicDocLinks,
      ),
  };
};

export type ApiClient = ReturnType<typeof createApiClient>;
