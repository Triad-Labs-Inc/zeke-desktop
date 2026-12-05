import {
  DocumentRequest,
  DocumentAnswer,
  AcceptedInvite,
  acceptInvitePath,
  AccountId,
  AddChannelMemberRequest,
  AddConversationPeopleRequest,
  ChangeMemberRequest,
  Channel,
  ChannelList,
  ChannelMemberList,
  channelMemberPath,
  channelDocumentsPath,
  channelMembersPath,
  ChannelNameTaken,
  ChannelNotFound,
  channelPath,
  ConversationCandidateList,
  ConversationHidden,
  conversationCandidatesPath,
  type ConversationHistory,
  conversationPeoplePath,
  ConversationPersonGone,
  conversationsPath,
  CreateChannelRequest,
  CreatedInvite,
  CreateInviteRequest,
  CurrentUser,
  currentUserPath,
  desktopCodeExchangePath,
  EditMessageRequest,
  type EmailInvitesDisabled,
  type EmailInviteSendFailed,
  EmailInvitesSent,
  fileCompletePath,
  fileContentTypes,
  fileMediaQuery,
  FileNotFound,
  FileNotReady,
  FileTypeBlocked,
  type StoragePoolFull,
  SlackFileTryLater,
  type DownloadingTooFast,
  type SlackFileUnreachable,
  FilePieceStored,
  filePiecePath,
  FilePreviewStored,
  filePreviewPath,
  FileUploadCompleted,
  FileUploadRemoved,
  FileUploadStarted,
  channelFilePath,
  channelFilesPath,
  findConversationPath,
  FoundConversation,
  type GrantableRole,
  hideConversationPath,
  InvalidWorkspaceRequest,
  InviteCodeRequest,
  InviteList,
  InviteNotFound,
  InvitePreview,
  InviteResent,
  invitePreviewPath,
  joinChannelPath,
  leaveChannelPath,
  leaveWorkspacePath,
  LiveChecked,
  liveCheckPath,
  Member,
  MemberList,
  MemberNotFound,
  MessageChanges,
  MessageDeleted,
  MessageReactionChanged,
  messageReactionPath,
  MessageLinkPreviewsChanged,
  linkPreviewPicturePath,
  removeLinkPreviewPath,
  showLinkPreviewsPath,
  messageSlackRetryPath,
  SlackAccountNeeded,
  SlackSyncRetried,
  SlackTextTooLong,
  type ReactingTooFast,
  type TooManyReactions,
  MessageEdited,
  MessageNotFound,
  messagePath,
  messagesChangedAfterPath,
  MessagePage,
  messagesAfterPath,
  messagesByPositionPath,
  sendMessagePath,
  ChannelReadPosition,
  channelReadPath,
  channelNotifyPath,
  ChannelNotifySaved,
  NotificationSettings,
  notificationSettingsPath,
  SaveNotificationSettingsRequest,
  SetChannelNotifyRequest,
  type ChannelNotify,
  ChannelSequences,
  channelSequencesPath,
  MarkChannelReadRequest,
  MarkThreadReadRequest,
  MessageSent,
  NotSignedIn,
  OpenedConversation,
  PublicChannelList,
  publicChannelsPath,
  type RefusalTag,
  refusalStatuses,
  ReplyNotAllowed,
  RemoveUnsentUploadsRequest,
  RenameChannelRequest,
  SendEmailInvitesRequest,
  SendMessageRequest,
  signOutPath,
  StartConversationRequest,
  StartFileUploadRequest,
  ThreadPage,
  threadReadPath,
  ThreadReadPosition,
  threadRepliesPath,
  type TooManyEmailInvites,
  TooManyFileWrites,
  TooManyOpenUploads,
  TooManyUploads,
  UnsentUploadsRemoved,
  unsentUploadsRemovePath,
  Workspace,
  WorkspaceActionNotAllowed,
  workspaceChannelsPath,
  workspaceEmailInvitesPath,
  workspaceInvitePath,
  workspaceInviteResendPath,
  workspaceInvitesPath,
  WorkspaceList,
  workspaceMemberPath,
  workspaceMembersPath,
  WorkspaceNotFound,
  workspacePath,
  workspaceLinkPreviewsPath,
  workspacesPath,
  SlackAlreadyConnected,
  SlackChannelLinked,
  type SlackChannelNotFound,
  SlackChannelsPage,
  SlackChannelUnlinked,
  SlackLinkBotAdded,
  SlackLinkChoices,
  SlackConnection,
  SlackReadsChecked,
  SlackConnectFinished,
  slackConnectFinishPath,
  type SlackConnectNotFound,
  type SlackConnectPurpose,
  SlackConnectStarted,
  type SlackDmScopesMissing,
  type SlackDmSyncDisabled,
  type SlackDmSyncRemoving,
  type SlackLinkNotFound,
  type SlackLinkNotPrivate,
  type SlackLinkNotPublic,
  type SlackLinkWidensAccess,
  type SlackAutoSyncKept,
  type SlackAutoSyncNotFound,
  SlackAutoSyncAction,
  SlackAutoSyncDone,
  SlackAutoSyncList,
  workspaceSlackAutoSyncPath,
  workspaceSlackAutoSyncChannelPath,
  type SlackLinkTaken,
  type SlackLinkTarget,
  type SlackMatchTaken,
  type SlackNotConnected,
  type SlackNotSetUp,
  type SlackOtherTeam,
  SlackPeoplePage,
  type SlackPeopleShow,
  type SlackPersonNotFound,
  SlackPersonMatched,
  type SlackTeamTaken,
  type SlackTooManyAttempts,
  MatchSlackPersonRequest,
  StartSlackConnectRequest,
  workspaceSlackAccountDisconnectPath,
  workspaceSlackAccountReadsPath,
  workspaceSlackChannelsPath,
  workspaceSlackConnectPath,
  workspaceSlackDisconnectPath,
  workspaceSlackDmsPath,
  workspaceSlackDmsStartPath,
  workspaceSlackDmsStopPath,
  workspaceSlackLinkChoicesPath,
  workspaceSlackLinkPath,
  workspaceSlackLinkBotPath,
  workspaceSlackLinksPath,
  workspaceSlackPath,
  workspaceSlackPeoplePath,
  workspaceSlackPersonMatchPath,
  workspaceSlackPersonPicturePath,
  workspaceSlackRefreshPath,
  CustomEmojiAdded,
  type CustomEmojiImageRefused,
  type CustomEmojiLimitReached,
  CustomEmojiList,
  type CustomEmojiNameTaken,
  type CustomEmojiNotFound,
  CustomEmojiRemoved,
  customEmojiImagePath,
  SlackEmojiImport,
  type SlackEmojiScopeMissing,
  type SlackEmojiTryLater,
  workspaceEmojiAddPath,
  WorkspaceStorage,
  workspaceStoragePath,
  channelMessageRetentionEstimatePath,
  channelMessageRetentionPath,
  MessageRetentionEstimate,
  workspaceMessageRetentionEstimatePath,
  workspaceMessageRetentionPath,
  workspaceEmojiImportPath,
  workspaceEmojiItemPath,
  workspaceEmojiPath,
} from "@zeke/shared";
import type { LinkPreviewPicture } from "@zeke/shared/linkPreviewRules";
import type { RetentionChoice } from "@zeke/shared/messageRetention";
import { Context, type DateTime, type Duration, Effect, Layer, Schema } from "effect";
import { messageSlackFileDownloadPath } from "@zeke/shared/slackFiles";
import {
  fileKinds,
  type FileKind,
  type MediaKind,
  mediaContentTypes,
  mediaKinds,
} from "@zeke/shared/messageFileRules";
import type { SignInCodeContents } from "./accounts/signInCode.ts";
import {
  type PositionedPage,
  positionedPageOf,
  type PositionedThreadPage,
  positionedThreadPageOf,
} from "./cache/messageRuns.ts";
import {
  cannotReply,
  invalidRequest,
  isRefusalStatus,
  nameTaken,
  fileNotReady,
  noSuchChannel,
  noSuchFile,
  slackFileTryLater,
  slackFileUnreachable,
  noSuchInvite,
  emailInvitesDisabled,
  tooManyEmailInvites,
  emailInviteSendFailed,
  noSuchMember,
  noSuchMessage,
  noSuchWorkspace,
  notAllowedOrInvalid,
  personGone,
  reactingTooFast,
  slackAccountNeeded,
  slackTextTooLong,
  refusalTagOf,
  slackAlreadyConnected,
  slackChannelNotFound,
  slackConnectNotFound,
  slackLinkNotFound,
  slackLinkNotPrivate,
  slackLinkNotPublic,
  slackLinkWidensAccess,
  slackAutoSyncKept,
  slackAutoSyncNotFound,
  slackDmScopesMissing,
  slackDmSyncDisabled,
  slackDmSyncRemoving,
  slackLinkTaken,
  slackMatchTaken,
  slackNotConnected,
  slackNotSetUp,
  slackOtherTeam,
  slackPersonNotFound,
  slackTeamTaken,
  slackTooManyAttempts,
  tooManyFileWrites,
  tooManyOpenUploads,
  fileTypeBlocked,
  storagePoolFull,
  tooManyReactions,
  tooManyUploads,
  withRetryAfter,
  downloadingTooFast,
  withSentence,
  customEmojiImageRefused,
  customEmojiLimitReached,
  customEmojiNameTaken,
  customEmojiNotFound,
  slackEmojiScopeMissing,
  slackEmojiTryLater,
  withEmojiDetails,
} from "./serverRefusals.ts";

/**
 * The server calls the main process makes for accounts, their workspaces,
 * the members, invite links, channels and messages of a workspace, the
 * live connection's check, and joining with an invite.
 * Each carries at most one account's session token, as
 * `Authorization: Bearer`, and no cookies, so several accounts never share
 * anything.
 *
 * It takes `fetch` as a parameter: the app passes the global one, and tests
 * pass a fake server. Error values hold no token, code or response body, so
 * they are safe to log. Nothing here logs, and a request body is never put
 * in an error either: a message's text must never reach a log line.
 */

/** The server did not give a usable answer. The account keeps its token. */
export class ServerUnreachable extends Schema.TaggedError<
  ServerUnreachable,
  { readonly brand: unique symbol }
>()("ServerUnreachable", {
  reason: Schema.Literals(["no-server", "network", "timeout", "unavailable", "unexpected-answer"]),
}) {}

/**
 * The server has no such route: a 404 that carries none of our server's
 * tags. Only a call whose route came later says so (`readFromSlack`), so
 * the app can stop asking a server from before it; anywhere else such an
 * answer is an unexpected one.
 */
export class RouteMissing extends Schema.TaggedError<
  RouteMissing,
  { readonly brand: unique symbol }
>()("RouteMissing", {}) {}

/**
 * The server refused the sign-in code. `spent-or-expired` (404): the code
 * was used already or is older than five minutes. `mismatch` (400): its
 * state or the PKCE verifier did not match.
 */
export class SignInCodeRejected extends Schema.TaggedError<
  SignInCodeRejected,
  { readonly brand: unique symbol }
>()("SignInCodeRejected", { reason: Schema.Literals(["spent-or-expired", "mismatch"]) }) {}

/** A new session of the app's own, from exchanging a sign-in code. */
export interface NewSession {
  readonly token: string;
  readonly user: { readonly id: string; readonly name: string; readonly email: string };
}

/**
 * Better Auth's answer from the code exchange. Better Auth writes it, not
 * our server code, so there is no shared Schema to import; unknown fields
 * are ignored.
 */
const NewSessionAnswer = Schema.Struct({
  token: Schema.String.check(Schema.isMinLength(1)),
  // The id the accounts file keeps; one it would refuse later is refused now.
  user: Schema.Struct({ id: AccountId, name: Schema.String, email: Schema.String }),
});

const decodeNewSession = Schema.decodeUnknownEffect(NewSessionAnswer);
const decodeCurrentUser = Schema.decodeUnknownEffect(CurrentUser);
const decodeWorkspaceList = Schema.decodeUnknownEffect(WorkspaceList);
const decodeWorkspace = Schema.decodeUnknownEffect(Workspace);
const decodeMember = Schema.decodeUnknownEffect(Member);
const decodeMemberList = Schema.decodeUnknownEffect(MemberList);
const decodeInviteList = Schema.decodeUnknownEffect(InviteList);
const decodeCreatedInvite = Schema.decodeUnknownEffect(CreatedInvite);
const decodeEmailInvitesSent = Schema.decodeUnknownEffect(EmailInvitesSent);
const decodeInviteResent = Schema.decodeUnknownEffect(InviteResent);
const decodeInvitePreview = Schema.decodeUnknownEffect(InvitePreview);
const decodeAcceptedInvite = Schema.decodeUnknownEffect(AcceptedInvite);
const encodeChangeMember = Schema.encodeEffect(ChangeMemberRequest);
const encodeCreateInvite = Schema.encodeEffect(CreateInviteRequest);
const encodeSendEmailInvites = Schema.encodeEffect(SendEmailInvitesRequest);
const encodeInviteCode = Schema.encodeEffect(InviteCodeRequest);
const decodeChannel = Schema.decodeUnknownEffect(Channel);
const decodeChannelList = Schema.decodeUnknownEffect(ChannelList);
const decodePublicChannelList = Schema.decodeUnknownEffect(PublicChannelList);
const encodeDocumentRequest = Schema.encodeEffect(DocumentRequest);
const decodeDocumentAnswer = Schema.decodeUnknownEffect(DocumentAnswer);
const decodeChannelMemberList = Schema.decodeUnknownEffect(ChannelMemberList);
const encodeCreateChannel = Schema.encodeEffect(CreateChannelRequest);
const encodeRenameChannel = Schema.encodeEffect(RenameChannelRequest);
const encodeAddChannelMember = Schema.encodeEffect(AddChannelMemberRequest);
const decodeMessagePage = Schema.decodeUnknownEffect(MessagePage);
const decodeThreadPage = Schema.decodeUnknownEffect(ThreadPage);

/** A page by position, or a failure for an older server's page (`positionedPageOf`). */
const decodePositionedPage = (body: unknown) =>
  decodeMessagePage(body).pipe(
    Effect.flatMap((page) => Effect.fromNullishOr(positionedPageOf(page))),
  );

/** A thread's page by position, or a failure for an older server's (`positionedThreadPageOf`). */
const decodePositionedThreadPage = (body: unknown) =>
  decodeThreadPage(body).pipe(
    Effect.flatMap((page) => Effect.fromNullishOr(positionedThreadPageOf(page))),
  );
const decodeChannelSequences = Schema.decodeUnknownEffect(ChannelSequences);
const decodeChannelReadPosition = Schema.decodeUnknownEffect(ChannelReadPosition);
const encodeMarkChannelRead = Schema.encodeEffect(MarkChannelReadRequest);
const decodeThreadReadPosition = Schema.decodeUnknownEffect(ThreadReadPosition);
const encodeMarkThreadRead = Schema.encodeEffect(MarkThreadReadRequest);
const decodeNotificationSettings = Schema.decodeUnknownEffect(NotificationSettings);
const encodeSaveNotificationSettings = Schema.encodeEffect(SaveNotificationSettingsRequest);
const decodeChannelNotifySaved = Schema.decodeUnknownEffect(ChannelNotifySaved);
const encodeSetChannelNotify = Schema.encodeEffect(SetChannelNotifyRequest);
const decodeMessageSent = Schema.decodeUnknownEffect(MessageSent);
const decodeMessageEdited = Schema.decodeUnknownEffect(MessageEdited);
const decodeMessageDeleted = Schema.decodeUnknownEffect(MessageDeleted);
const decodeMessageReactionChanged = Schema.decodeUnknownEffect(MessageReactionChanged);
const decodeMessageLinkPreviewsChanged = Schema.decodeUnknownEffect(MessageLinkPreviewsChanged);
const decodeSlackSyncRetried = Schema.decodeUnknownEffect(SlackSyncRetried);
const encodeEditMessage = Schema.encodeEffect(EditMessageRequest);
const decodeMessageChanges = Schema.decodeUnknownEffect(MessageChanges);
const encodeSendMessage = Schema.encodeEffect(SendMessageRequest);
const decodeLiveChecked = Schema.decodeUnknownEffect(LiveChecked);
const decodeCandidates = Schema.decodeUnknownEffect(ConversationCandidateList);
const decodeFoundConversation = Schema.decodeUnknownEffect(FoundConversation);
const decodeOpenedConversation = Schema.decodeUnknownEffect(OpenedConversation);
const decodeConversationHidden = Schema.decodeUnknownEffect(ConversationHidden);
const encodeStartConversation = Schema.encodeEffect(StartConversationRequest);
const encodeAddConversationPeople = Schema.encodeEffect(AddConversationPeopleRequest);
const encodeStartFileUpload = Schema.encodeEffect(StartFileUploadRequest);
const decodeFileUploadStarted = Schema.decodeUnknownEffect(FileUploadStarted);
const decodeFilePieceStored = Schema.decodeUnknownEffect(FilePieceStored);
const decodeFilePreviewStored = Schema.decodeUnknownEffect(FilePreviewStored);
const decodeFileUploadCompleted = Schema.decodeUnknownEffect(FileUploadCompleted);
const decodeFileUploadRemoved = Schema.decodeUnknownEffect(FileUploadRemoved);
const encodeRemoveUnsentUploads = Schema.encodeEffect(RemoveUnsentUploadsRequest);
const decodeUnsentUploadsRemoved = Schema.decodeUnknownEffect(UnsentUploadsRemoved);
const decodeSlackConnection = Schema.decodeUnknownEffect(SlackConnection);
const decodeSlackReadsChecked = Schema.decodeUnknownEffect(SlackReadsChecked);
const decodeCustomEmojiList = Schema.decodeUnknownEffect(CustomEmojiList);
const decodeWorkspaceStorage = Schema.decodeUnknownEffect(WorkspaceStorage);
const decodeRetentionEstimate = Schema.decodeUnknownEffect(MessageRetentionEstimate);
const decodeCustomEmojiAdded = Schema.decodeUnknownEffect(CustomEmojiAdded);
const decodeCustomEmojiRemoved = Schema.decodeUnknownEffect(CustomEmojiRemoved);
const decodeSlackEmojiImport = Schema.decodeUnknownEffect(SlackEmojiImport);
const decodeSlackConnectStarted = Schema.decodeUnknownEffect(SlackConnectStarted);
const decodeSlackConnectFinished = Schema.decodeUnknownEffect(SlackConnectFinished);
const encodeStartSlackConnect = Schema.encodeEffect(StartSlackConnectRequest);
const encodeMatchSlackPerson = Schema.encodeEffect(MatchSlackPersonRequest);
const decodeSlackPeoplePage = Schema.decodeUnknownEffect(SlackPeoplePage);
const decodeSlackPersonMatched = Schema.decodeUnknownEffect(SlackPersonMatched);
const decodeSlackChannelsPage = Schema.decodeUnknownEffect(SlackChannelsPage);
const decodeSlackChannelLinked = Schema.decodeUnknownEffect(SlackChannelLinked);
const decodeSlackChannelUnlinked = Schema.decodeUnknownEffect(SlackChannelUnlinked);
const decodeSlackLinkBotAdded = Schema.decodeUnknownEffect(SlackLinkBotAdded);
const decodeSlackLinkChoices = Schema.decodeUnknownEffect(SlackLinkChoices);
const decodeSlackAutoSyncList = Schema.decodeUnknownEffect(SlackAutoSyncList);
const decodeSlackAutoSyncDone = Schema.decodeUnknownEffect(SlackAutoSyncDone);
const encodeSlackAutoSyncAction = Schema.encodeEffect(SlackAutoSyncAction);

/** Every way a workspace call can fail. None of them holds a token or a body. */
export type WorkspaceCallFailure =
  | NotSignedIn
  | WorkspaceNotFound
  | WorkspaceActionNotAllowed
  | InvalidWorkspaceRequest
  | ServerUnreachable;

/**
 * The app could not turn a request into its JSON body, so nothing was
 * sent. The request Schemas take only values the app made itself, so this
 * is a bug in the app, never something the person did.
 */
export class RequestNotEncoded extends Schema.TaggedError<
  RequestNotEncoded,
  { readonly brand: unique symbol }
>()("RequestNotEncoded", {}) {}

/**
 * Every way a call on a workspace's members or invite links can fail: a
 * workspace call's failures, the person or link not being there, and a
 * request the app could not encode.
 */
export type MembersCallFailure =
  | WorkspaceCallFailure
  | MemberNotFound
  | InviteNotFound
  | EmailInvitesDisabled
  | TooManyEmailInvites
  | EmailInviteSendFailed
  | SlackPersonNotFound
  | RequestNotEncoded;

/**
 * Every way a Slack call can fail: a workspace call's failures, Slack not
 * set up on the server, a finish code that does not work, a Slack
 * workspace connected elsewhere or this one connected to another, too many
 * attempts waiting to finish, and a request the app could not encode.
 */
export type SlackCallFailure =
  | WorkspaceCallFailure
  | SlackNotSetUp
  | SlackConnectNotFound
  | SlackTeamTaken
  | SlackAlreadyConnected
  | SlackTooManyAttempts
  | SlackNotConnected
  | SlackOtherTeam
  | SlackPersonNotFound
  | SlackMatchTaken
  | SlackChannelNotFound
  | SlackLinkTaken
  | SlackLinkNotPrivate
  | SlackLinkNotPublic
  | SlackLinkWidensAccess
  | SlackLinkNotFound
  | SlackAutoSyncNotFound
  | SlackAutoSyncKept
  | SlackAccountNeeded
  | SlackDmSyncDisabled
  | SlackDmScopesMissing
  | SlackDmSyncRemoving
  | ChannelNotFound
  | ChannelNameTaken
  | MemberNotFound
  | RequestNotEncoded;

/**
 * Every way a call on a workspace's channels can fail: a workspace call's
 * failures, the channel or the person not being there, a name that another
 * channel has, and a request the app could not encode.
 */
export type ChannelsCallFailure =
  WorkspaceCallFailure | ChannelNotFound | MemberNotFound | ChannelNameTaken | RequestNotEncoded;

/**
 * Every way a send can fail: a channel call's failures, a message in a
 * one-to-one whose other person left, which only a send answers, and a
 * reply whose parent is not a message of the channel.
 */
export type SendMessageFailure =
  | ChannelsCallFailure
  | ConversationPersonGone
  | MessageNotFound
  | ReplyNotAllowed
  | FileNotFound
  | FileNotReady
  | SlackAccountNeeded
  | SlackTextTooLong;

/**
 * Every way a call of a file's upload can fail: a channel call's failures
 * (a 403 `WorkspaceActionNotAllowed` for someone only viewing a public
 * channel), a file that is not the person's upload here (`FileNotFound`),
 * one at another step (`FileNotReady`), too many uploads started in a
 * minute (`TooManyUploads`, 429), too many open (`TooManyOpenUploads`,
 * 409), and an upload's pieces or preview stored too many times
 * (`TooManyFileWrites`, 409), and a program or an installer refused by
 * its name at the start or its bytes at piece 1 (`FileTypeBlocked`, 400),
 * and a start the workspace's file storage cannot take
 * (`StoragePoolFull`, 409).
 */
export type FileCallFailure =
  | ChannelsCallFailure
  | FileNotFound
  | FileNotReady
  | TooManyUploads
  | TooManyOpenUploads
  | TooManyFileWrites
  | FileTypeBlocked
  | StoragePoolFull;

/**
 * Every way reading a file of a message can fail: a workspace call's
 * failures, the channel not being there for the person, and the one
 * `FileNotFound` for any file they may not read (a deleted message's, a
 * removed one, an unknown id).
 */
export type FileReadFailure = WorkspaceCallFailure | ChannelNotFound | FileNotFound;

/**
 * Every way reading a Slack file left in Slack can fail: a file read's
 * failures, nobody connected to Slack able to reach it
 * (`SlackFileUnreachable`), Slack asking to wait (`SlackFileTryLater`),
 * and the person's own limits (`DownloadingTooFast`).
 */
export type SlackFileReadFailure =
  FileReadFailure | SlackFileUnreachable | SlackFileTryLater | DownloadingTooFast;

/**
 * Every way a call on a workspace's custom emoji can fail: a workspace
 * call's failures, the emoji not being there, a name taken, the limit
 * reached, an image refused, and for the import from Slack the person's
 * own account unable to read Slack's emoji, Slack asking to wait, or Slack
 * not set up or connected.
 */
export type CustomEmojiCallFailure =
  | WorkspaceCallFailure
  | CustomEmojiNotFound
  | CustomEmojiNameTaken
  | CustomEmojiLimitReached
  | CustomEmojiImageRefused
  | SlackEmojiScopeMissing
  | SlackEmojiTryLater
  | SlackNotSetUp
  | SlackNotConnected;

/** Every way reading a custom emoji's image can fail. */
export type CustomEmojiImageReadFailure = WorkspaceCallFailure | CustomEmojiNotFound;

/** Every way reading a Slack person's picture can fail. */
export type SlackPictureReadFailure = WorkspaceCallFailure | SlackPersonNotFound;

/**
 * A file's bytes as the server started to answer them, not yet read: the
 * kind its `content-type` names (only one of the four image types, else
 * `null` for `application/octet-stream`; any other answer is refused as
 * unexpected), its length, and the body to read once. `cancel` stops the
 * request; a reader that stops early calls it.
 *
 * The request asks for the bytes as they are (`accept-encoding:
 * identity`), but a proxy on the way may still compress them or drop the
 * `content-length`: `size` is then `undefined` (no exact length, or an
 * encoded body, whose length is not the file's), and the reader checks the
 * bytes it gets against what it knows (the file's size from its message,
 * or the most a preview may hold).
 */
export interface FileBody {
  readonly kind: FileKind | null;
  /** The media kind its `content-type` says (`mediaContentTypes`); `null` for any other. */
  readonly media: MediaKind | null;
  readonly size: number | undefined;
  /**
   * For a range asked for and answered (206): which bytes the body holds,
   * and the file's whole size, from the answer's `content-range`; `size`
   * is then the range's length. `undefined` for a whole file (200).
   */
  readonly range?: { readonly start: number; readonly end: number; readonly total: number };
  readonly body: ReadableStream<Uint8Array>;
  readonly cancel: () => void;
}

/**
 * Every way an edit can fail: a channel call's failures (a 403
 * `WorkspaceActionNotAllowed` for someone else's message, a history line,
 * or an author no longer in the channel), a one-to-one whose other person
 * left, and a message that is not a message of the channel.
 */
export type EditMessageFailure =
  | ChannelsCallFailure
  | ConversationPersonGone
  | MessageNotFound
  | SlackAccountNeeded
  | SlackTextTooLong;

/**
 * Every way deleting a message can fail: a channel call's failures, and a
 * message that is not a message of the channel (any more: one already
 * deleted answers the same).
 */
export type DeleteMessageFailure = ChannelsCallFailure | MessageNotFound | SlackAccountNeeded;

/**
 * Every way adding or taking back a reaction can fail: a channel call's
 * failures (a 403 `WorkspaceActionNotAllowed` for someone who may not post
 * there, or a history line), a one-to-one whose other person left, a
 * message that is not a message of the channel (any more), and a new emoji
 * past the message's most, and too many reaction requests in a short while.
 */
export type SetReactionFailure =
  | ChannelsCallFailure
  | ConversationPersonGone
  | MessageNotFound
  | TooManyReactions
  | ReactingTooFast
  | SlackAccountNeeded;

/**
 * Every way the author's Remove preview or Show previews can fail: a
 * channel call's failures (a 403 `WorkspaceActionNotAllowed` with one of
 * `linkPreviewRefusals` for a message not theirs, from Slack, or not
 * text), and a message that is not a message of the channel (any more).
 */
export type LinkPreviewChangeFailure = ChannelsCallFailure | MessageNotFound;

/**
 * Every way reading a preview's picture can fail: a file read's failures,
 * `FileNotFound` meaning no picture to give (none, one the server could
 * not fetch or serve, the workspace's switch off, the reader's limit).
 */
export type LinkPreviewPictureFailure = FileReadFailure;

/**
 * Every way reading a thread can fail: a channel call's failures, and a
 * parent that is not a message of the channel with a thread there.
 */
export type ThreadCallFailure = ChannelsCallFailure | MessageNotFound;

/**
 * Every way a call on the account's own settings can fail: no workspace is
 * named, so only sign-in, a refused body, the server, and a request the
 * app could not encode.
 */
export type AccountSettingsCallFailure =
  NotSignedIn | InvalidWorkspaceRequest | ServerUnreachable | RequestNotEncoded;

/** Every way previewing an invite code can fail. It needs no sign-in. */
export type InvitePreviewFailure = InviteNotFound | ServerUnreachable;

/** Every way accepting an invite can fail. */
export type AcceptInviteFailure = NotSignedIn | InviteNotFound | ServerUnreachable;

/** A new invite link: its role, and for a guest link, when the guest's access ends. */
export interface NewInvite {
  readonly role: GrantableRole;
  readonly guestAccessEndsAt: DateTime.Utc | null;
  /** The Slack person of Settings › Slack › Members it is made for, if any. */
  readonly slackPersonId?: string | null;
}

/** A batch of email invites to send: up to 50 addresses, role, and optional guest end date. */
export interface NewEmailInvites {
  readonly emails: ReadonlyArray<string>;
  readonly role: GrantableRole;
  readonly guestAccessEndsAt: DateTime.Utc | null;
}

/** How long one request may take before the server counts as unreachable. */
const requestTimeout = "15 seconds";

/**
 * How long a batch email invite send may take: up to 50 emails go out in
 * concurrent groups of 5 to PostHog, so allow more time than a single-write
 * request before timing out.
 */
const emailInvitesTimeout = "60 seconds";

/**
 * How long a Slack file's download may take before its headers come: the
 * server reads Slack first, with a budget of its own of 20 seconds, then
 * waits for Slack's file host.
 */
const slackFileHeadersTimeout = "45 seconds";

/**
 * How long one piece of a file may take: a piece is up to 8 MiB, which
 * takes about 70 seconds at 1 Mbit/s and over two minutes at half that. A
 * piece that takes longer counts as the server being unreachable, and its
 * upload waits and goes on by itself (see `attachments/attachmentLists.ts`).
 */
const pieceTimeout = "5 minutes";

/**
 * How long completing an upload, or storing a preview, may take: the
 * server joins the pieces in its store before it answers.
 */
const fileStepTimeout = "60 seconds";

export class ServerApi extends Context.Service<
  ServerApi,
  {
    /**
     * Exchanges a sign-in code and the PKCE verifier of the sign-in that
     * asked for it, at `POST /api/auth/electron/token`, for a new session.
     */
    exchangeCode(
      code: SignInCodeContents,
      codeVerifier: string,
    ): Effect.Effect<NewSession, SignInCodeRejected | ServerUnreachable>;

    /** Who the token belongs to, from `GET /api/me`. */
    currentUser(token: string): Effect.Effect<CurrentUser, NotSignedIn | ServerUnreachable>;

    /** Ends the token's session on the server. Other sessions stay valid. */
    signOut(token: string): Effect.Effect<void, ServerUnreachable>;

    /** The token's person's workspaces, from `GET /api/workspaces`. */
    listWorkspaces(token: string): Effect.Effect<WorkspaceList, WorkspaceCallFailure>;

    /** Creates a workspace owned by the token's person, at `POST /api/workspaces`. */
    createWorkspace(token: string, name: string): Effect.Effect<Workspace, WorkspaceCallFailure>;

    /** Renames a workspace, at `PATCH /api/workspaces/<id>`. Owners only. */
    renameWorkspace(
      token: string,
      workspaceId: string,
      name: string,
    ): Effect.Effect<Workspace, WorkspaceCallFailure>;

    /**
     * Turns the workspace's "Show link previews" on or off, at `PUT
     * …/link-previews` with `{ "on": … }`, answered with the workspace.
     * Owners and admins only (403 `WorkspaceActionNotAllowed`).
     */
    setWorkspaceLinkPreviews(
      token: string,
      workspaceId: string,
      on: boolean,
    ): Effect.Effect<Workspace, WorkspaceCallFailure>;

    /** Everyone in the workspace, from `GET /api/workspaces/<id>/members`. */
    listMembers(token: string, workspaceId: string): Effect.Effect<MemberList, MembersCallFailure>;

    /** Changes a person's role, at `PATCH …/members/<userId>` with `{ "role": … }`. */
    changeMemberRole(
      token: string,
      workspaceId: string,
      userId: string,
      role: GrantableRole,
    ): Effect.Effect<Member, MembersCallFailure>;

    /**
     * Sets, or with `null` clears, when a guest's access ends, at
     * `PATCH …/members/<userId>` with `{ "accessEndsAt": … }`.
     */
    setGuestAccessEnd(
      token: string,
      workspaceId: string,
      userId: string,
      accessEndsAt: DateTime.Utc | null,
    ): Effect.Effect<Member, MembersCallFailure>;

    /** Removes a person, at `DELETE …/members/<userId>`; answers the list without them. */
    removeMember(
      token: string,
      workspaceId: string,
      userId: string,
    ): Effect.Effect<MemberList, MembersCallFailure>;

    /**
     * The token's person leaves the workspace, at `POST …/leave`; answers
     * their workspaces without it.
     */
    leaveWorkspace(
      token: string,
      workspaceId: string,
    ): Effect.Effect<WorkspaceList, MembersCallFailure>;

    /** The live invite links, from `GET /api/workspaces/<id>/invites`. */
    listInvites(token: string, workspaceId: string): Effect.Effect<InviteList, MembersCallFailure>;

    /** Creates an invite link, at `POST …/invites`; the answer holds the whole link. */
    createInvite(
      token: string,
      workspaceId: string,
      invite: NewInvite,
    ): Effect.Effect<CreatedInvite, MembersCallFailure>;

    /** Revokes an invite link, at `DELETE …/invites/<id>`; answers the live links left. */
    revokeInvite(
      token: string,
      workspaceId: string,
      inviteId: string,
    ): Effect.Effect<InviteList, MembersCallFailure>;

    /** Sends single-use email invites, at `POST …/invites/email`. */
    sendEmailInvites(
      token: string,
      workspaceId: string,
      input: NewEmailInvites,
    ): Effect.Effect<EmailInvitesSent, MembersCallFailure>;

    /** Manually resends a live email invite, at `POST …/invites/<id>/resend`. */
    resendInvite(
      token: string,
      workspaceId: string,
      inviteId: string,
    ): Effect.Effect<InviteResent, MembersCallFailure>;

    /** The channels the token's person is in, from `GET /api/workspaces/<id>/channels`. */
    listChannels(
      token: string,
      workspaceId: string,
    ): Effect.Effect<ChannelList, ChannelsCallFailure>;

    /** Every public channel of the workspace, from `GET …/public-channels`. Not for guests. */
    listPublicChannels(
      token: string,
      workspaceId: string,
    ): Effect.Effect<PublicChannelList, ChannelsCallFailure>;

    /** Creates a channel with the token's person in it, at `POST …/channels`. */
    createChannel(
      token: string,
      workspaceId: string,
      channel: CreateChannelRequest,
    ): Effect.Effect<Channel, ChannelsCallFailure>;

    /** Renames a channel, at `PATCH …/channels/<channelId>`. */
    renameChannel(
      token: string,
      workspaceId: string,
      channelId: string,
      name: string,
    ): Effect.Effect<Channel, ChannelsCallFailure>;

    /**
     * The token's person joins a public channel, at `POST …/join`; answers
     * their channels after it.
     */
    joinChannel(
      token: string,
      workspaceId: string,
      channelId: string,
    ): Effect.Effect<ChannelList, ChannelsCallFailure>;

    /**
     * The token's person leaves a channel, at `POST …/leave`; answers their
     * channels after it.
     */
    leaveChannel(
      token: string,
      workspaceId: string,
      channelId: string,
    ): Effect.Effect<ChannelList, ChannelsCallFailure>;

    documents(
      token: string,
      workspaceId: string,
      channelId: string,
      request: DocumentRequest,
    ): Effect.Effect<DocumentAnswer, ChannelsCallFailure>;
    /** The people in a channel, from `GET …/channels/<channelId>/members`. */
    listChannelMembers(
      token: string,
      workspaceId: string,
      channelId: string,
    ): Effect.Effect<ChannelMemberList, ChannelsCallFailure>;

    /** Adds a member of the workspace to a channel, at `POST …/members`; answers its people. */
    addChannelMember(
      token: string,
      workspaceId: string,
      channelId: string,
      userId: string,
    ): Effect.Effect<ChannelMemberList, ChannelsCallFailure>;

    /** Removes a person from a channel, at `DELETE …/members/<userId>`; answers its people. */
    removeChannelMember(
      token: string,
      workspaceId: string,
      channelId: string,
      userId: string,
    ): Effect.Effect<ChannelMemberList, ChannelsCallFailure>;

    /**
     * Sends a message, at `POST …/channels/<channelId>/messages?positions=1`.
     * Sending the same `clientMessageId` again answers the message already
     * saved. The answer's message carries its position, and the answer the
     * channel's largest (`latestPosition`); an older server's carries
     * neither, which `Messages` reads as a send it cannot place. A person
     * who sees a public channel without being in it gets
     * `WorkspaceActionNotAllowed`.
     */
    sendMessage(
      token: string,
      workspaceId: string,
      channelId: string,
      message: SendMessageRequest,
    ): Effect.Effect<MessageSent, SendMessageFailure>;

    /**
     * Edits the text of message `messageId`, at `PATCH
     * …/messages/<messageId>?positions=1`, and answers the message as
     * saved, with its `editedAt`, `change` and `position`.
     * The same text as saved answers the message as it is. `editId` is
     * the request's id, the same only when the same request is tried
     * again (see `messageEdits.ts`).
     */
    editMessage(
      token: string,
      workspaceId: string,
      channelId: string,
      messageId: string,
      text: string,
      editId: string,
    ): Effect.Effect<MessageEdited, EditMessageFailure>;

    /**
     * Deletes message `messageId` of the channel, with `DELETE
     * …/messages/<id>?positions=1` and no body, answered with the rows the
     * delete changed (`MessageDeleted`), each with its position. A message
     * already deleted answers 404 `MessageNotFound`, as one that never was.
     */
    deleteMessage(
      token: string,
      workspaceId: string,
      channelId: string,
      messageId: string,
    ): Effect.Effect<MessageDeleted, DeleteMessageFailure>;

    /**
     * Adds (`on`) or takes back the person's reaction `emoji` on message
     * `messageId`, with `PUT` or `DELETE
     * …/messages/<id>/reactions/<emoji>?positions=1` and no body, answered
     * with the message as the server has it now, with its position
     * (`MessageReactionChanged`). Idempotent on the server: asking for what
     * is already so answers the message as it is.
     */
    setReaction(
      token: string,
      workspaceId: string,
      channelId: string,
      messageId: string,
      emoji: string,
      on: boolean,
    ): Effect.Effect<MessageReactionChanged, SetReactionFailure>;

    /**
     * The author's Remove preview of link `url` of message `messageId`
     * (`url` set), or Show previews (`url` `null`), at `POST
     * …/messages/<id>/link-previews/remove|show?positions=1`, answered with
     * the message as it is now, with its position
     * (`MessageLinkPreviewsChanged`). Asking for what is already so answers
     * the message as it is.
     */
    changeLinkPreviews(
      token: string,
      workspaceId: string,
      channelId: string,
      messageId: string,
      url: string | null,
    ): Effect.Effect<MessageLinkPreviewsChanged, LinkPreviewChangeFailure>;

    /**
     * Starts reading a picture of the preview at `position` of message
     * `messageId` (its page's image or its site's icon), at `GET
     * …/link-previews/<position>/<picture>`, as {@link readFile} does.
     */
    readLinkPreviewPicture(
      token: string,
      workspaceId: string,
      channelId: string,
      messageId: string,
      position: number,
      picture: LinkPreviewPicture,
    ): Effect.Effect<FileBody, LinkPreviewPictureFailure>;

    /**
     * Try again for what the token's person wrote about message
     * `messageId` that did not reach Slack, at `POST
     * …/messages/<messageId>/slack-retry`: answers how many writes go to
     * Slack again. A 403 `WorkspaceActionNotAllowed` says why not (their
     * Slack account is not connected); the message itself comes back
     * through the change catch-up.
     */
    retrySlackSync(
      token: string,
      workspaceId: string,
      channelId: string,
      messageId: string,
    ): Effect.Effect<SlackSyncRetried, ChannelsCallFailure | SlackAccountNeeded>;

    /**
     * The messages of a channel changed after change `changedAfter`, from
     * `GET …/channels/<channelId>/messages?changedAfter=…`, in change
     * order; `hasMore` says whether more changed after the last one. With
     * `positions`, each message carries its position (an older server's
     * do not: `lateMessagePlace` then adds none).
     */
    listMessagesChangedAfter(
      token: string,
      workspaceId: string,
      channelId: string,
      options: {
        readonly changedAfter: number;
        readonly limit?: number;
        readonly positions?: boolean;
      },
    ): Effect.Effect<MessageChanges, ChannelsCallFailure>;

    /**
     * A page of a channel's messages by position, from `GET
     * …/channels/<channelId>/messages?positions=1`: the newest page, the
     * page just before `beforePosition`, or every message just after
     * `afterPosition` (replies too), as the app draws a channel by time.
     * An older server's page, with no `latestPosition` or a message with
     * no position, fails as an unexpected answer (`positionedPageOf`), so
     * the load keeps the run and the cache as they were.
     */
    listMessagesByPosition(
      token: string,
      workspaceId: string,
      channelId: string,
      options:
        | { readonly beforePosition?: number; readonly limit?: number }
        | { readonly afterPosition: number; readonly limit?: number },
    ): Effect.Effect<PositionedPage, ChannelsCallFailure>;

    /**
     * The page of a channel's messages just after sequence `after`, from
     * `GET …/channels/<channelId>/messages?after=…`, to catch up from the
     * newest message the app has. `hasMore` says whether more come after it.
     */
    listMessagesAfter(
      token: string,
      workspaceId: string,
      channelId: string,
      options: { readonly after: number; readonly limit?: number },
    ): Effect.Effect<MessagePage, ChannelsCallFailure>;

    /**
     * A page of the thread of message `messageId`, from
     * `GET …/messages/<messageId>/replies?positions=1`: the newest replies,
     * or with `before` those just before that sequence (a thread's cursor
     * stays a sequence), and the parent, every message with its position.
     * An older server's page fails as an unexpected answer, as in
     * {@link listMessagesByPosition}.
     */
    listThreadReplies(
      token: string,
      workspaceId: string,
      channelId: string,
      messageId: string,
      options: { readonly before?: number; readonly limit?: number },
    ): Effect.Effect<PositionedThreadPage, ThreadCallFailure>;

    /**
     * The latest sequence of each channel the token's person is in, in one
     * workspace, from `GET …/channel-sequences`: one request after a
     * reconnect, in place of one per channel. With `positions`, each
     * channel's largest position too (`latestPosition`).
     */
    listChannelSequences(
      token: string,
      workspaceId: string,
      options?: { readonly positions?: boolean },
    ): Effect.Effect<ChannelSequences, ChannelsCallFailure>;

    /**
     * Moves the token's person's read position in a channel forward to
     * `sequence`, at `POST …/channels/<channelId>/read`, and answers the
     * position the server now holds (never past the channel's latest
     * sequence). A 403 `WorkspaceActionNotAllowed` means the person is not
     * in the channel.
     */
    markChannelRead(
      token: string,
      workspaceId: string,
      channelId: string,
      sequence: number,
    ): Effect.Effect<ChannelReadPosition, ChannelsCallFailure>;

    /**
     * Moves the token's person's seen position in the thread of message
     * `messageId` forward to `sequence`, at
     * `POST …/messages/<messageId>/thread-read`, and answers the position
     * the server now holds (never past the thread's last reply sequence).
     * A 404 `MessageNotFound` means the message has no thread in this
     * channel.
     */
    markThreadRead(
      token: string,
      workspaceId: string,
      channelId: string,
      messageId: string,
      sequence: number,
    ): Effect.Effect<ThreadReadPosition, ThreadCallFailure>;

    /**
     * Sets the token's person's own notification setting for a channel or
     * conversation, at `PUT …/channels/<channelId>/notification-setting`,
     * and answers the setting stored. A 403 `WorkspaceActionNotAllowed`
     * means the person is not in the channel.
     */
    setChannelNotify(
      token: string,
      workspaceId: string,
      channelId: string,
      setting: ChannelNotify,
    ): Effect.Effect<ChannelNotifySaved, ChannelsCallFailure>;

    /**
     * The token's person's notification settings, from
     * `GET /api/me/notification-settings`: the defaults when they never
     * saved any.
     */
    notificationSettings(
      token: string,
    ): Effect.Effect<NotificationSettings, AccountSettingsCallFailure>;

    /**
     * Saves the token's person's notification settings, whole, at
     * `PUT /api/me/notification-settings`, and answers what was saved.
     */
    saveNotificationSettings(
      token: string,
      settings: SaveNotificationSettingsRequest,
    ): Effect.Effect<NotificationSettings, AccountSettingsCallFailure>;

    /**
     * Checks the live connection again, at `POST …/live/check`: the server
     * reads the person's channels and role again and hands them to the
     * workspace's room, which keeps the connections of this session open
     * (`liveCheckPath`). A 404 tagged `WorkspaceNotFound` means the person
     * is no longer in the workspace.
     */
    checkLive(token: string, workspaceId: string): Effect.Effect<LiveChecked, WorkspaceCallFailure>;

    /**
     * The people the token's person may start a one-to-one with, from
     * `GET …/conversation-candidates`.
     */
    listConversationCandidates(
      token: string,
      workspaceId: string,
    ): Effect.Effect<ConversationCandidateList, ChannelsCallFailure>;

    /**
     * The conversation of the token's person and `userIds`, without
     * starting one, from `POST …/conversations/find`: `null` when they have
     * none. Refused, as starting it would be, for people who may not
     * converse.
     */
    findConversation(
      token: string,
      workspaceId: string,
      userIds: ReadonlyArray<string>,
    ): Effect.Effect<FoundConversation, ChannelsCallFailure>;

    /**
     * Starts the conversation of the token's person and `userIds`, or opens
     * the one they have, at `POST …/conversations`. No one else opens the
     * person's notes.
     */
    startConversation(
      token: string,
      workspaceId: string,
      userIds: ReadonlyArray<string>,
    ): Effect.Effect<OpenedConversation, ChannelsCallFailure>;

    /**
     * Adds people to a conversation, at `POST …/conversations/<channelId>/people`:
     * makes, or opens, the conversation of the larger set.
     */
    addConversationPeople(
      token: string,
      workspaceId: string,
      channelId: string,
      userIds: ReadonlyArray<string>,
      history: ConversationHistory,
    ): Effect.Effect<OpenedConversation, ChannelsCallFailure>;

    /**
     * Hides a conversation from the token's person's list until its next
     * message, at `POST …/conversations/<channelId>/hide`.
     */
    hideConversation(
      token: string,
      workspaceId: string,
      channelId: string,
    ): Effect.Effect<ConversationHidden, ChannelsCallFailure>;

    /**
     * Starts the upload of a file to a channel, at `POST …/files` (the
     * steps are the header of `MessageFiles.ts`): the answer gives the
     * file's id, the size of a piece and how many to send. Every start
     * names this installation's id (`installationId`, its own argument so
     * no call leaves it out), which the removal of unsent uploads names
     * too.
     */
    startFileUpload(
      token: string,
      workspaceId: string,
      channelId: string,
      installationId: string,
      request: Omit<StartFileUploadRequest, "installationId">,
    ): Effect.Effect<FileUploadStarted, FileCallFailure>;

    /**
     * Stores piece `piece` (from 1) of an upload, its raw bytes as the
     * body, at `PUT …/files/<fileId>/pieces/<piece>`. A piece sent again
     * replaces the one before.
     */
    putFilePiece(
      token: string,
      workspaceId: string,
      channelId: string,
      fileId: string,
      piece: number,
      bytes: Uint8Array,
    ): Effect.Effect<FilePieceStored, FileCallFailure>;

    /**
     * Stores the app's own preview of an image being uploaded, its raw
     * bytes as the body, at `PUT …/files/<fileId>/preview`: after piece 1,
     * before the upload is complete.
     */
    putFilePreview(
      token: string,
      workspaceId: string,
      channelId: string,
      fileId: string,
      bytes: Uint8Array,
    ): Effect.Effect<FilePreviewStored, FileCallFailure>;

    /** Completes an upload whose pieces are all stored, at `POST …/files/<fileId>/complete`. */
    completeFileUpload(
      token: string,
      workspaceId: string,
      channelId: string,
      fileId: string,
    ): Effect.Effect<FileUploadCompleted, FileCallFailure>;

    /** Removes the person's own upload not sent yet, at `DELETE …/files/<fileId>`. */
    removeFileUpload(
      token: string,
      workspaceId: string,
      channelId: string,
      fileId: string,
    ): Effect.Effect<FileUploadRemoved, FileCallFailure>;

    /**
     * Removes the token's person's own uploads not sent that the
     * installation `installationId` started, in every workspace, except
     * the files of `keep` (at most `maxKeptUploads`), at
     * `POST /api/me/unsent-uploads/remove`; answers how many it removed and
     * how many remain (call again while some do).
     */
    removeUnsentUploads(
      token: string,
      installationId: string,
      keep: ReadonlyArray<string>,
    ): Effect.Effect<UnsentUploadsRemoved, AccountSettingsCallFailure>;

    /**
     * Starts reading a file of a message, at `GET …/files/<fileId>`, or its
     * preview with `part: "preview"` (`GET …/files/<fileId>/preview`): the
     * answer's headers, with the body still to read (see {@link FileBody}).
     * Only the headers are bound by the request's timeout; the reader
     * decides how long the body may take.
     */
    readFile(
      token: string,
      workspaceId: string,
      channelId: string,
      fileId: string,
      part: "file" | "preview",
      /**
       * A single range of the file's bytes, as a `range` header's value
       * (`bytes=<start>-` or `bytes=<start>-<end>`, read strictly first by
       * the caller): the answer is a 206 of those bytes, or a 200 of the
       * whole file when the server serves no range.
       */
      range?: string,
    ): Effect.Effect<FileBody, FileReadFailure>;

    /**
     * Starts reading the Slack file left in Slack at `position` of message
     * `messageId`, which the server streams from Slack
     * (`GET …/messages/<id>/slack-files/<position>/download`), as
     * {@link readFile} does: the answer's headers, with the body still to
     * read. Its headers may wait longer than another request's, since the
     * server asks Slack first.
     */
    readSlackFile(
      token: string,
      workspaceId: string,
      channelId: string,
      messageId: string,
      position: number,
    ): Effect.Effect<FileBody, SlackFileReadFailure>;

    /**
     * Starts reading the Slack picture of the workspace's Slack person
     * `slackPersonId`, at `GET …/slack/people/<id>/picture`, as
     * {@link readFile} does: the answer's headers, with the body still to
     * read. `SlackPersonNotFound` for no picture to give.
     */
    readSlackPicture(
      token: string,
      workspaceId: string,
      slackPersonId: string,
    ): Effect.Effect<FileBody, SlackPictureReadFailure>;

    /**
     * How much of the workspace's file storage its files hold, from
     * `GET …/storage`: owners and admins only (`WorkspaceActionNotAllowed`
     * for anyone else).
     */
    getWorkspaceStorage(
      token: string,
      workspaceId: string,
    ): Effect.Effect<WorkspaceStorage, WorkspaceCallFailure>;

    /**
     * Sets how long the workspace keeps its messages ("Keep messages"), at
     * `PUT …/message-retention`: owners and admins only. Answers the
     * workspace.
     */
    setWorkspaceMessageRetention(
      token: string,
      workspaceId: string,
      keep: RetentionChoice,
    ): Effect.Effect<Workspace, WorkspaceCallFailure>;

    /**
     * Sets a channel's own choice of how long it keeps messages, or `null`
     * to follow the workspace, at `PUT …/channels/<id>/message-retention`:
     * owners and admins only. Answers the channel.
     */
    setChannelMessageRetention(
      token: string,
      workspaceId: string,
      channelId: string,
      keep: RetentionChoice | null,
    ): Effect.Effect<Channel, ChannelsCallFailure>;

    /**
     * What `keep` would delete now, from `GET …/message-retention/estimate`
     * of the workspace, or of the channel `channelId` when it is given.
     */
    estimateMessageRetention(
      token: string,
      workspaceId: string,
      channelId: string | null,
      keep: RetentionChoice,
    ): Effect.Effect<MessageRetentionEstimate, ChannelsCallFailure>;

    /** The workspace's custom emoji, from `GET …/emoji`. */
    listCustomEmoji(
      token: string,
      workspaceId: string,
    ): Effect.Effect<CustomEmojiList, CustomEmojiCallFailure>;

    /**
     * Adds a custom emoji named `name` with the image `bytes`, at
     * `POST …/emoji?name=`, its body the raw bytes.
     */
    addCustomEmoji(
      token: string,
      workspaceId: string,
      name: string,
      bytes: Uint8Array,
    ): Effect.Effect<CustomEmojiAdded, CustomEmojiCallFailure>;

    /** Removes a custom emoji, at `DELETE …/emoji/<id>`. */
    removeCustomEmoji(
      token: string,
      workspaceId: string,
      emojiId: string,
    ): Effect.Effect<CustomEmojiRemoved, CustomEmojiCallFailure>;

    /**
     * Starts reading a custom emoji's image, at `GET …/emoji/<id>/image`,
     * as {@link readFile} does: the answer's headers, the body still to read.
     */
    readCustomEmojiImage(
      token: string,
      workspaceId: string,
      emojiId: string,
    ): Effect.Effect<FileBody, CustomEmojiImageReadFailure>;

    /** Where the person stands for the import of Slack's emoji, and the last import. */
    getSlackEmojiImport(
      token: string,
      workspaceId: string,
    ): Effect.Effect<SlackEmojiImport, CustomEmojiCallFailure>;

    /** Starts an import of Slack's emoji (owners and admins), at `POST …/emoji/import`. */
    startSlackEmojiImport(
      token: string,
      workspaceId: string,
    ): Effect.Effect<SlackEmojiImport, CustomEmojiCallFailure>;

    /** The workspace's Slack connection, from `GET /api/workspaces/<id>/slack`. */
    getSlackConnection(
      token: string,
      workspaceId: string,
    ): Effect.Effect<SlackConnection, SlackCallFailure>;

    /**
     * Starts connecting Slack, at `POST …/slack/connect`: answers Slack's
     * address, for the system browser. The workspace (owners and admins),
     * or the person's own account (`own`: anyone, once connected).
     */
    startSlackConnect(
      token: string,
      workspaceId: string,
      desktopBuild: "installed" | "development",
      purpose?: SlackConnectPurpose,
      /** Also ask Slack for leave to read the workspace's emoji (an owner's or admin's own account, for the import). */
      emoji?: boolean,
      /** Also ask Slack for personal DM sync scopes (`own` purpose only). */
      dms?: boolean,
    ): Effect.Effect<SlackConnectStarted, SlackCallFailure>;

    /**
     * Finishes a connection with the code Slack's page showed, at
     * `POST /api/slack/connect/finish`, with the token of whoever started it.
     */
    finishSlackConnect(
      token: string,
      code: string,
    ): Effect.Effect<SlackConnectFinished, SlackCallFailure>;

    /** Disconnects the workspace from Slack, at `POST …/slack/disconnect`. Owners and admins. */
    disconnectSlack(
      token: string,
      workspaceId: string,
    ): Effect.Effect<SlackConnection, SlackCallFailure>;

    /** Disconnects the person's own Slack account, at `POST …/slack/account/disconnect`. */
    disconnectSlackAccount(
      token: string,
      workspaceId: string,
      removeCopies?: boolean,
    ): Effect.Effect<SlackConnection, SlackCallFailure>;

    /**
     * Asks the server to read the person's own cursors in Slack for the
     * linked channels that show unread for them, at `POST
     * …/slack/account/reads`; any member. A server before the route
     * answers 404 with no tag: `RouteMissing`.
     */
    readFromSlack(
      token: string,
      workspaceId: string,
    ): Effect.Effect<SlackReadsChecked, WorkspaceCallFailure | RouteMissing>;

    /** Reads the people from Slack again, at `POST …/slack/refresh`. Owners and admins. */
    refreshSlackPeople(
      token: string,
      workspaceId: string,
    ): Effect.Effect<SlackConnection, SlackCallFailure>;

    /** One page of the people read from Slack, at `GET …/slack/people`. Everyone but guests. */
    listSlackPeople(
      token: string,
      workspaceId: string,
      page: {
        readonly query: string;
        readonly cursor: string | null;
        /** How many people the page holds, when more than a page (a reload of the rows shown). */
        readonly limit?: number;
        /** The tab (`?tab=`), and for `members` its filter. */
        readonly show: SlackPeopleShow;
      },
    ): Effect.Effect<SlackPeoplePage, SlackCallFailure>;

    /**
     * An owner's or admin's choice for a Slack person (a member, "Not in
     * Zeke", or "Match automatically"), at `PUT …/slack/people/<id>/match`.
     */
    matchSlackPerson(
      token: string,
      workspaceId: string,
      personId: string,
      choice: MatchSlackPersonRequest,
    ): Effect.Effect<SlackPersonMatched, SlackCallFailure>;

    /** One page of the Slack channels Zeke read, at `GET …/slack/channels`. Everyone but guests. */
    listSlackChannels(
      token: string,
      workspaceId: string,
      page: {
        readonly query: string;
        readonly cursor: string | null;
        /** How many channels the page holds, when more than a page (a reload of the rows shown). */
        readonly limit?: number;
      },
    ): Effect.Effect<SlackChannelsPage, SlackCallFailure>;

    /**
     * Links a Slack channel (the Channels tab's `id`) to a new or an
     * existing Zeke channel, at `POST …/slack/links`. Owners and admins.
     */
    linkSlackChannel(
      token: string,
      workspaceId: string,
      slackChannelId: string,
      target: SlackLinkTarget,
    ): Effect.Effect<SlackChannelLinked, SlackCallFailure>;

    /** Turns a link off, at `DELETE …/slack/links/<id>`. Owners and admins. */
    unlinkSlackChannel(
      token: string,
      workspaceId: string,
      linkId: string,
    ): Effect.Effect<SlackChannelUnlinked, SlackCallFailure>;

    /**
     * "Add Zeke Sync": puts the bot in the link's Slack channel, at `POST
     * …/slack/links/<id>/bot`. Owners and admins, on a server with
     * `SLACK_BOT=on`; any other answers 404, which reads as an answer the
     * app did not expect.
     */
    addSlackBot(
      token: string,
      workspaceId: string,
      linkId: string,
    ): Effect.Effect<SlackLinkBotAdded, SlackCallFailure>;

    /**
     * The Zeke channels a Slack channel (the Channels tab's `id`) may be
     * linked to, at `GET …/slack/link-choices`. Owners and admins.
     */
    slackLinkChoices(
      token: string,
      workspaceId: string,
      slackChannelId: string,
    ): Effect.Effect<SlackLinkChoices, SlackCallFailure>;

    /**
     * Turns "Auto-sync new channels" on or off, at `PUT …/slack/auto-sync`,
     * answering the connection. Owners and admins.
     */
    setSlackAutoSync(
      token: string,
      workspaceId: string,
      on: boolean,
    ): Effect.Effect<SlackConnection, SlackCallFailure>;

    /**
     * Turns "Let people bring their own direct messages" on or off, at
     * `PUT …/slack/dms`, answering the connection. Owners and admins.
     */
    setSlackDmPolicy(
      token: string,
      workspaceId: string,
      allowed: boolean,
    ): Effect.Effect<SlackConnection, SlackCallFailure>;

    /**
     * Starts personal Slack DM sync for the signed-in member, at
     * `POST …/slack/dms/start`, answering the connection.
     */
    startSlackDmSync(
      token: string,
      workspaceId: string,
    ): Effect.Effect<SlackConnection, SlackCallFailure>;

    /**
     * Stops personal Slack DM sync for the signed-in member, at
     * `POST …/slack/dms/stop`, keeping or removing copies as asked.
     */
    stopSlackDmSync(
      token: string,
      workspaceId: string,
      removeCopies: boolean,
    ): Effect.Effect<SlackConnection, SlackCallFailure>;

    /** The held and auto-synced channels, at `GET …/slack/auto-sync`. Owners and admins. */
    listSlackAutoSync(
      token: string,
      workspaceId: string,
    ): Effect.Effect<SlackAutoSyncList, SlackCallFailure>;

    /**
     * Decides for one held or auto-synced Slack channel (the Channels tab's
     * `id`), at `POST …/slack/auto-sync/<id>`. Owners and admins.
     */
    decideSlackAutoSync(
      token: string,
      workspaceId: string,
      slackChannelId: string,
      action: SlackAutoSyncAction,
    ): Effect.Effect<SlackAutoSyncDone, SlackCallFailure>;

    /** What an invite code is for, from `POST /api/invites/preview`. No token. */
    previewInvite(code: string): Effect.Effect<InvitePreview, InvitePreviewFailure>;

    /** The token's person joins with an invite code, at `POST /api/invites/accept`. */
    acceptInvite(token: string, code: string): Effect.Effect<AcceptedInvite, AcceptInviteFailure>;
  }
>()("@zeke/desktop/ServerApi") {
  /**
   * Calls the server at `serverAddress`. `scheme` is the app's link scheme:
   * the app sends `<scheme>:/` as its `Origin`, as the Electron plugin's
   * own client does, and the server trusts exactly those origins.
   */
  static readonly layer = (options: ServerApiOptions) =>
    Layer.succeed(ServerApi, makeServerApi(options));
}

export interface ServerApiOptions {
  readonly serverAddress: string | undefined;
  readonly scheme: string;
  readonly fetch: typeof globalThis.fetch;
}

interface RequestOptions {
  readonly method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  readonly headers: Record<string, string>;
  /** JSON as text, or a file's raw bytes. */
  readonly body?: string | Uint8Array;
  /** How long the request may take; `requestTimeout` when not given. */
  readonly timeout?: Duration.Input;
  /**
   * Whether the body of a 400, 403, 404 or 409 is read too, to tell our
   * server's refusal from a proxy's page (see `failureFor`). Only the
   * routes of our own server's code need it, not Better Auth's.
   */
  readonly readRefusalBody?: boolean;
}

/**
 * A request with a JSON body. Better Auth's POST routes expect one, even an
 * empty one, and the workspace routes refuse any other content type.
 */
const jsonRequest = (
  method: "POST" | "PATCH" | "PUT",
  body: string,
  headers: Record<string, string> = {},
): RequestOptions => ({
  method,
  headers: { "content-type": "application/json", ...headers },
  body,
});

/**
 * A request whose body is raw bytes, a piece of a file or a preview: the
 * server's CSRF rule for those routes is `content-type:
 * application/octet-stream` (see `fileRoutes.ts` on the server).
 */
const bytesRequest = (
  bytes: Uint8Array,
  headers: Record<string, string>,
  timeout: Duration.Input,
): RequestOptions => ({
  method: "PUT",
  headers: { "content-type": "application/octet-stream", ...headers },
  body: bytes,
  timeout,
});

/**
 * A request without a body that still says `content-type: application/json`.
 * The server requires it on every route that changes something, the
 * body-less `DELETE` and leave routes included: it is its CSRF rule.
 */
const bodylessJsonRequest = (
  method: "POST" | "PUT" | "DELETE",
  headers: Record<string, string>,
): RequestOptions => ({
  method,
  headers: { "content-type": "application/json", ...headers },
});

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

const unexpectedAnswer = new ServerUnreachable({ reason: "unexpected-answer" });

/**
 * A JSON body from a request Schema; see `RequestNotEncoded` for one that
 * does not encode. The Schema's error is dropped, not kept: it can quote the
 * value, such as a message's text.
 */
const encodeBody = <A>(encode: Effect.Effect<A, unknown>) =>
  encode.pipe(
    Effect.map((body) => JSON.stringify(body)),
    Effect.mapError(() => new RequestNotEncoded()),
  );

/**
 * The failure an answer of our server's routes stands for, after a 200 was
 * ruled out. Only 401 says the token is dead, by its status alone; every
 * other failure says nothing about it.
 *
 * A 400, 403, 404 or 409 is our server's refusal only when its body
 * carries the tag our server sends with that status, and the tag is one of
 * `refusals`, those the route can answer. Anything else, such as a
 * firewall's 403 or a proxy's 404 page, is an unexpected answer: acting on
 * it as a refusal would mark a message "Not sent" or forget a workspace
 * because of something that is not our server. Only the tag is read, the
 * window has its own sentences; except that a `WorkspaceActionNotAllowed`
 * keeps the sentence the server sent with it (`refusalSentence` in
 * `serverRefusals.ts`), since
 * the conversation rules each say why in words of their own.
 */
const failureFor = <Refusal extends { readonly _tag: RefusalTag }>(
  status: number,
  body: unknown,
  refusals: ReadonlyArray<Refusal>,
): NotSignedIn | ServerUnreachable | Refusal => {
  switch (status) {
    case 401:
      return new NotSignedIn({ message: "Sign in to continue." });
    // The server, or a proxy in front of it, says to come back later: a
    // send keeps waiting for as long as it takes (see `sendQueue.ts`).
    // Only a 429 with the tag of a 429 refusal the call lists (a reaction's
    // `ReactingTooFast`, an upload start's `TooManyUploads`) is that
    // refusal: a proxy's 429 is not ours.
    case 429: {
      const tag = refusalTagOf(body);
      const tooFast = refusals.find(
        ({ _tag: candidateTag }) =>
          candidateTag === tag && refusalStatuses[candidateTag] === status,
      );
      return tooFast ?? new ServerUnreachable({ reason: "unavailable" });
    }
    case 502:
    case 503:
    case 504:
      return new ServerUnreachable({ reason: "unavailable" });
  }
  const tag = refusalTagOf(body);
  const refusal = refusals.find(
    ({ _tag: candidateTag }) => candidateTag === tag && refusalStatuses[candidateTag] === status,
  );
  return refusal ?? unexpectedAnswer;
};

/**
 * The kind a file's `content-type` names, exactly as the server writes it
 * from the kind it detected (`fileContentTypes`): one of the four image
 * types, `null` for `application/octet-stream`, `undefined` for anything
 * else, which no answer of our server holds.
 */
const kindOfContentType = (
  contentType: string | null,
): { readonly kind: FileKind | null; readonly media: MediaKind | null } | undefined => {
  const type = contentType?.split(";")[0]?.trim().toLowerCase();
  if (type === "application/octet-stream") {
    return { kind: null, media: null };
  }
  const kind = fileKinds.find((candidate) => fileContentTypes[candidate] === type);
  if (kind !== undefined) {
    return { kind, media: null };
  }
  const media = mediaKinds.find((candidate) => mediaContentTypes[candidate] === type);
  return media === undefined ? undefined : { kind: null, media };
};

/**
 * A `content-range` of bytes (`bytes <start>-<end>/<total>`) read
 * strictly, `undefined` for anything else (a `*` total included).
 */
const contentRangeOf = (header: string | null) => {
  const match = /^bytes (0|[1-9][0-9]{0,15})-(0|[1-9][0-9]{0,15})\/([1-9][0-9]{0,15})$/.exec(
    header?.trim() ?? "",
  );
  if (match === null) {
    return undefined;
  }
  const [start, end, total] = [Number(match[1]), Number(match[2]), Number(match[3])];
  return start <= end && end < total && Number.isSafeInteger(total)
    ? { start, end, total }
    : undefined;
};

/** What every file route can refuse with, besides a role and a bad request. */
const fileRefusals = [
  noSuchWorkspace,
  noSuchChannel,
  noSuchFile,
  fileNotReady,
  tooManyUploads,
  tooManyOpenUploads,
  tooManyFileWrites,
  fileTypeBlocked,
  storagePoolFull,
];

const makeServerApi = ({
  serverAddress,
  scheme,
  fetch,
}: ServerApiOptions): ServerApi["Service"] => {
  const origin = `${scheme}:/`;

  /**
   * Sends one request and, for a 200, reads its JSON body; with
   * `readRefusalBody`, also for a 400, 403, 404 or 409, to tell our
   * server's refusal from a proxy's page (`failureFor`). Every other
   * answer is decided by its status alone, so a body that stalls cannot
   * delay acting on a 401. The request and the body read are one promise
   * under one abort signal, so the timeout cancels both.
   */
  const send = (path: string, init: RequestOptions) =>
    Effect.gen(function* () {
      if (serverAddress === undefined) {
        return yield* new ServerUnreachable({ reason: "no-server" });
      }
      const url = new URL(path, serverAddress);
      return yield* Effect.tryPromise({
        try: async (signal): Promise<{ readonly status: number; readonly body: unknown }> => {
          const response = await fetch(url, {
            method: init.method,
            headers: { origin, accept: "application/json", ...init.headers },
            ...(init.body === undefined ? {} : { body: init.body }),
            credentials: "omit",
            // A redirect could carry the bearer token somewhere else.
            redirect: "error",
            signal,
          });
          const readBody =
            response.status === 200 ||
            (init.readRefusalBody === true && isRefusalStatus(response.status));
          if (!readBody) {
            // Not read, so let it go.
            response.body?.cancel().catch(() => {});
            return { status: response.status, body: undefined };
          }
          // A body that is not JSON is treated like no body.
          const body: unknown = await response.json().catch(() => undefined);
          return { status: response.status, body };
        },
        catch: () => new ServerUnreachable({ reason: "network" }),
      });
    }).pipe(
      Effect.timeoutOrElse({
        duration: init.timeout ?? requestTimeout,
        orElse: () => Effect.fail(new ServerUnreachable({ reason: "timeout" })),
      }),
    );

  /**
   * Sends a request to a route under `/api/workspaces` and decodes a 200's
   * body with `decode`. Any other answer fails as `failureFor` says, with
   * `refusals` (the 404s and 409 this route can answer) added to the 403
   * and 400 that every such route can.
   */
  const sendReadingRefusals = <A, Refusal extends { readonly _tag: RefusalTag } = never>(
    path: string,
    init: RequestOptions,
    refusals: ReadonlyArray<Refusal>,
    decode: (body: unknown) => Effect.Effect<A, unknown>,
    /** What more a refusal's body says, read into the refusal (an emoji refusal's `reason`). */
    readDetails: <Failure>(failure: Failure, body: unknown) => Failure = (failure) => failure,
  ): Effect.Effect<A, WorkspaceCallFailure | Refusal> =>
    Effect.gen(function* () {
      const { status, body } = yield* send(path, { ...init, readRefusalBody: true });
      if (status !== 200) {
        return yield* Effect.fail(
          readDetails(
            withSentence(failureFor(status, body, [...notAllowedOrInvalid, ...refusals]), body),
            body,
          ),
        );
      }
      return yield* decode(body).pipe(Effect.mapError(() => unexpectedAnswer));
    });

  /**
   * Starts a `GET` of a file's bytes at `path` and answers its headers,
   * leaving the body to the caller (see `FileBody`). A refusal's body is
   * read to tell our server's tag from a proxy's page, as
   * `sendReadingRefusals` does. The request has an abort controller of its
   * own, not the fiber's: the body outlives this call, and `cancel` or an
   * interruption before the headers stops it.
   */
  const openFileBody = <Refusal extends { readonly _tag: RefusalTag }>(
    path: string,
    token: string,
    refusals: ReadonlyArray<Refusal>,
    headersTimeout: Duration.Input = requestTimeout,
    /** What more a refusal's body says, read into the refusal (a Slack file's wait). */
    readRefusalDetails: (
      failure: NotSignedIn | ServerUnreachable | Refusal,
      body: unknown,
    ) => NotSignedIn | ServerUnreachable | Refusal = (failure) => failure,
    /** A single range of bytes to ask for, as a `range` header's value: a 206 is then taken too. */
    range?: string,
  ): Effect.Effect<FileBody, NotSignedIn | ServerUnreachable | Refusal> =>
    Effect.gen(function* () {
      if (serverAddress === undefined) {
        return yield* new ServerUnreachable({ reason: "no-server" });
      }
      const url = new URL(path, serverAddress);
      const controller = new AbortController();
      const cancel = () => controller.abort();
      const answer = yield* Effect.tryPromise({
        try: async () => {
          const response = await fetch(url, {
            method: "GET",
            // The bytes as they are, so the length is the file's.
            headers: {
              origin,
              accept: "*/*",
              "accept-encoding": "identity",
              ...(range === undefined ? {} : { range }),
              ...bearer(token),
            },
            credentials: "omit",
            // A redirect could carry the bearer token somewhere else.
            redirect: "error",
            signal: controller.signal,
          });
          if (
            (response.status === 200 || (range !== undefined && response.status === 206)) &&
            response.body !== null
          ) {
            return { status: response.status, response, body: undefined };
          }
          if (!isRefusalStatus(response.status)) {
            response.body?.cancel().catch(() => {});
            return { status: response.status, response: undefined, body: undefined };
          }
          const body: unknown = await response.json().catch(() => undefined);
          return { status: response.status, response: undefined, body };
        },
        catch: () => new ServerUnreachable({ reason: "network" }),
      }).pipe(
        Effect.timeoutOrElse({
          duration: headersTimeout,
          orElse: () => Effect.fail(new ServerUnreachable({ reason: "timeout" })),
        }),
        Effect.onError(() => Effect.sync(cancel)),
      );
      const response = answer.response;
      const body = response?.body ?? null;
      if (response === undefined || body === null) {
        return yield* Effect.fail(
          readRefusalDetails(failureFor(answer.status, answer.body, refusals), answer.body),
        );
      }
      const typed = kindOfContentType(response.headers.get("content-type"));
      const length = response.headers.get("content-length");
      const encoding = response.headers.get("content-encoding");
      const exact = length !== null && /^(0|[1-9][0-9]{0,15})$/.test(length) ? Number(length) : NaN;
      // An encoded body is decoded on the way: its length is not the file's.
      const size =
        (encoding === null || encoding.trim().toLowerCase() === "identity") &&
        Number.isSafeInteger(exact)
          ? exact
          : undefined;
      // A 206 says which bytes it holds, and they are the body's whole length.
      const answeredRange =
        answer.status === 206 ? contentRangeOf(response.headers.get("content-range")) : undefined;
      if (
        typed === undefined ||
        (answer.status === 206 &&
          (answeredRange === undefined || size !== answeredRange.end - answeredRange.start + 1))
      ) {
        cancel();
        return yield* unexpectedAnswer;
      }
      return {
        kind: typed.kind,
        media: typed.media,
        size,
        ...(answeredRange === undefined ? {} : { range: answeredRange }),
        body: body as ReadableStream<Uint8Array>,
        cancel,
      } satisfies FileBody;
    });

  /**
   * Sends a request to a route under `/api/me`, which names no workspace,
   * and decodes a 200's body with `decode`. Any other answer fails as
   * `failureFor` says, with the one refusal these routes answer: a 400 for
   * a body they refuse (no role decides anything there).
   */
  const sendAccountRequest = <A>(
    path: string,
    init: RequestOptions,
    decode: (body: unknown) => Effect.Effect<A, unknown>,
  ): Effect.Effect<A, NotSignedIn | InvalidWorkspaceRequest | ServerUnreachable> =>
    Effect.gen(function* () {
      const { status, body } = yield* send(path, { ...init, readRefusalBody: true });
      if (status !== 200) {
        return yield* failureFor(status, body, [invalidRequest]);
      }
      return yield* decode(body).pipe(Effect.mapError(() => unexpectedAnswer));
    });

  /**
   * Sends an invite code request. A 404 `InviteNotFound` is the server's
   * one answer for a code that is unknown, expired, revoked or used up; a
   * 400 `InvalidWorkspaceRequest` means the code was not even a code, which
   * the invite page treats the same. Without those tags, either is an
   * unexpected answer (`failureFor`).
   */
  const sendForInviteCode = <A>(
    path: string,
    code: string,
    headers: Record<string, string>,
    decode: (body: unknown) => Effect.Effect<A, unknown>,
  ) =>
    Effect.gen(function* () {
      // A code that does not encode is not a code, which the server would
      // answer with a 400, so it fails the same way without being sent.
      const requestBody = yield* encodeInviteCode({ code }).pipe(
        Effect.mapError(() => new InviteNotFound({ message: "No such invite." })),
      );
      const { status, body } = yield* send(path, {
        ...jsonRequest("POST", JSON.stringify(requestBody), headers),
        readRefusalBody: true,
      });
      if (status === 200) {
        return yield* decode(body).pipe(Effect.mapError(() => unexpectedAnswer));
      }
      const failure = failureFor(status, body, [noSuchInvite, invalidRequest]);
      return yield* failure instanceof InvalidWorkspaceRequest ? noSuchInvite : failure;
    });

  const changeMember = (
    token: string,
    workspaceId: string,
    userId: string,
    change: ChangeMemberRequest,
  ) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeChangeMember(change));
      return yield* sendReadingRefusals(
        workspaceMemberPath(workspaceId, userId),
        jsonRequest("PATCH", body, bearer(token)),
        [noSuchWorkspace, noSuchMember],
        decodeMember,
      );
    });

  return ServerApi.of({
    exchangeCode: (code, codeVerifier) =>
      Effect.gen(function* () {
        // The exact body the server's Electron plugin reads, and that its
        // own client sends: the identifier inside the code, the state, and
        // the verifier.
        const { status, body } = yield* send(
          desktopCodeExchangePath,
          jsonRequest(
            "POST",
            JSON.stringify({
              token: code.identifier,
              state: code.state,
              code_verifier: codeVerifier,
            }),
          ),
        );
        if (status === 404) {
          return yield* new SignInCodeRejected({ reason: "spent-or-expired" });
        }
        if (status === 400) {
          return yield* new SignInCodeRejected({ reason: "mismatch" });
        }
        if (status === 503) {
          return yield* new ServerUnreachable({ reason: "unavailable" });
        }
        if (status !== 200) {
          return yield* unexpectedAnswer;
        }
        return yield* decodeNewSession(body).pipe(Effect.mapError(() => unexpectedAnswer));
      }),

    currentUser: (token) =>
      Effect.gen(function* () {
        const { status, body } = yield* send(currentUserPath, {
          method: "GET",
          headers: bearer(token),
        });
        // 401 is the only answer that says the token is dead. Every other
        // failure says nothing about it (see `Auth.currentUser` on the
        // server).
        if (status === 401) {
          return yield* new NotSignedIn({ message: "Sign in to continue." });
        }
        if (status === 503) {
          return yield* new ServerUnreachable({ reason: "unavailable" });
        }
        if (status !== 200) {
          return yield* unexpectedAnswer;
        }
        return yield* decodeCurrentUser(body).pipe(Effect.mapError(() => unexpectedAnswer));
      }),

    signOut: (token) =>
      send(signOutPath, jsonRequest("POST", "{}", bearer(token))).pipe(
        Effect.flatMap(({ status }) => {
          // 401: the session had already ended, which is what we wanted.
          // Known limit: Better Auth answers 200 even when deleting the
          // session failed in its database. The app forgets the token either
          // way, so this computer cannot use it again; the session then ends
          // when it expires.
          if (status === 200 || status === 401) {
            return Effect.void;
          }
          return Effect.fail(
            new ServerUnreachable({ reason: status === 503 ? "unavailable" : "unexpected-answer" }),
          );
        }),
      ),

    listWorkspaces: (token) =>
      sendReadingRefusals(
        workspacesPath,
        { method: "GET", headers: bearer(token) },
        [],
        decodeWorkspaceList,
      ),

    createWorkspace: (token, name) =>
      sendReadingRefusals(
        workspacesPath,
        jsonRequest("POST", JSON.stringify({ name }), bearer(token)),
        [],
        decodeWorkspace,
      ),

    renameWorkspace: (token, workspaceId, name) =>
      sendReadingRefusals(
        workspacePath(workspaceId),
        jsonRequest("PATCH", JSON.stringify({ name }), bearer(token)),
        [noSuchWorkspace],
        decodeWorkspace,
      ),

    setWorkspaceLinkPreviews: (token, workspaceId, on) =>
      sendReadingRefusals(
        workspaceLinkPreviewsPath(workspaceId),
        jsonRequest("PUT", JSON.stringify({ on }), bearer(token)),
        [noSuchWorkspace],
        decodeWorkspace,
      ),

    getSlackConnection: (token, workspaceId) =>
      sendReadingRefusals(
        workspaceSlackPath(workspaceId),
        { method: "GET", headers: bearer(token) },
        [noSuchWorkspace],
        decodeSlackConnection,
      ),

    startSlackConnect: (
      token,
      workspaceId,
      desktopBuild,
      purpose = "workspace",
      emoji = false,
      dms = false,
    ) =>
      Effect.gen(function* () {
        // `emoji` and `dms` only when asked: a request without them stays unchanged.
        const body = yield* encodeBody(
          encodeStartSlackConnect({
            purpose,
            desktopBuild,
            ...(emoji ? { emoji: true } : {}),
            ...(dms ? { dms: true } : {}),
          }),
        );
        return yield* sendReadingRefusals(
          workspaceSlackConnectPath(workspaceId),
          jsonRequest("POST", body, bearer(token)),
          [
            noSuchWorkspace,
            slackNotSetUp,
            slackTooManyAttempts,
            slackNotConnected,
            slackDmSyncDisabled,
          ],
          decodeSlackConnectStarted,
        );
      }),

    finishSlackConnect: (token, code) =>
      sendReadingRefusals(
        slackConnectFinishPath,
        jsonRequest("POST", JSON.stringify({ code }), bearer(token)),
        [
          slackNotSetUp,
          slackConnectNotFound,
          slackTeamTaken,
          slackAlreadyConnected,
          slackNotConnected,
          slackOtherTeam,
        ],
        decodeSlackConnectFinished,
      ),

    disconnectSlack: (token, workspaceId) =>
      sendReadingRefusals(
        workspaceSlackDisconnectPath(workspaceId),
        bodylessJsonRequest("POST", bearer(token)),
        [noSuchWorkspace],
        decodeSlackConnection,
      ),

    disconnectSlackAccount: (token, workspaceId, removeCopies = false) =>
      sendReadingRefusals(
        workspaceSlackAccountDisconnectPath(workspaceId),
        removeCopies
          ? jsonRequest("POST", JSON.stringify({ removeCopies: true }), bearer(token))
          : bodylessJsonRequest("POST", bearer(token)),
        [noSuchWorkspace],
        decodeSlackConnection,
      ),

    readFromSlack: (token, workspaceId) =>
      Effect.gen(function* () {
        const { status, body } = yield* send(workspaceSlackAccountReadsPath(workspaceId), {
          ...bodylessJsonRequest("POST", bearer(token)),
          readRefusalBody: true,
        });
        if (status === 404 && refusalTagOf(body) === undefined) {
          return yield* new RouteMissing();
        }
        if (status !== 200) {
          return yield* withSentence(
            failureFor(status, body, [...notAllowedOrInvalid, noSuchWorkspace]),
            body,
          );
        }
        return yield* decodeSlackReadsChecked(body).pipe(Effect.mapError(() => unexpectedAnswer));
      }),

    refreshSlackPeople: (token, workspaceId) =>
      sendReadingRefusals(
        workspaceSlackRefreshPath(workspaceId),
        bodylessJsonRequest("POST", bearer(token)),
        [noSuchWorkspace, slackNotConnected],
        decodeSlackConnection,
      ),

    listSlackPeople: (token, workspaceId, page) => {
      const search = new URLSearchParams({ query: page.query });
      if (page.cursor !== null) {
        search.set("cursor", page.cursor);
      }
      if (page.limit !== undefined) {
        search.set("limit", String(page.limit));
      }
      search.set("tab", page.show.tab);
      if (page.show.tab === "members") {
        search.set("filter", page.show.filter);
      }
      return sendReadingRefusals(
        `${workspaceSlackPeoplePath(workspaceId)}?${search.toString()}`,
        { method: "GET", headers: bearer(token) },
        [noSuchWorkspace],
        decodeSlackPeoplePage,
      );
    },

    matchSlackPerson: (token, workspaceId, personId, choice) =>
      Effect.gen(function* () {
        const body = yield* encodeBody(encodeMatchSlackPerson(choice));
        return yield* sendReadingRefusals(
          workspaceSlackPersonMatchPath(workspaceId, personId),
          jsonRequest("PUT", body, bearer(token)),
          [noSuchWorkspace, noSuchMember, slackPersonNotFound, slackMatchTaken],
          decodeSlackPersonMatched,
        );
      }),

    listSlackChannels: (token, workspaceId, page) => {
      const search = new URLSearchParams({ query: page.query });
      if (page.cursor !== null) {
        search.set("cursor", page.cursor);
      }
      if (page.limit !== undefined) {
        search.set("limit", String(page.limit));
      }
      return sendReadingRefusals(
        `${workspaceSlackChannelsPath(workspaceId)}?${search.toString()}`,
        { method: "GET", headers: bearer(token) },
        [noSuchWorkspace],
        decodeSlackChannelsPage,
      );
    },

    linkSlackChannel: (token, workspaceId, slackChannelId, target) =>
      sendReadingRefusals(
        workspaceSlackLinksPath(workspaceId),
        jsonRequest("POST", JSON.stringify({ slackChannelId, target }), bearer(token)),
        [
          noSuchWorkspace,
          noSuchChannel,
          nameTaken,
          slackNotSetUp,
          slackChannelNotFound,
          slackLinkTaken,
          slackLinkNotPrivate,
        ],
        decodeSlackChannelLinked,
      ),

    unlinkSlackChannel: (token, workspaceId, linkId) =>
      sendReadingRefusals(
        workspaceSlackLinkPath(workspaceId, linkId),
        bodylessJsonRequest("DELETE", bearer(token)),
        [noSuchWorkspace, slackLinkNotFound],
        decodeSlackChannelUnlinked,
      ),

    addSlackBot: (token, workspaceId, linkId) =>
      sendReadingRefusals(
        workspaceSlackLinkBotPath(workspaceId, linkId),
        bodylessJsonRequest("POST", bearer(token)),
        [noSuchWorkspace, slackLinkNotFound],
        decodeSlackLinkBotAdded,
      ),

    slackLinkChoices: (token, workspaceId, slackChannelId) =>
      sendReadingRefusals(
        workspaceSlackLinkChoicesPath(workspaceId, slackChannelId),
        { method: "GET", headers: bearer(token) },
        [noSuchWorkspace, slackChannelNotFound],
        decodeSlackLinkChoices,
      ),

    setSlackAutoSync: (token, workspaceId, on) =>
      sendReadingRefusals(
        workspaceSlackAutoSyncPath(workspaceId),
        jsonRequest("PUT", JSON.stringify({ on }), bearer(token)),
        [noSuchWorkspace, slackNotConnected],
        decodeSlackConnection,
      ),

    setSlackDmPolicy: (token, workspaceId, allowed) =>
      sendReadingRefusals(
        workspaceSlackDmsPath(workspaceId),
        jsonRequest("PUT", JSON.stringify({ allowed }), bearer(token)),
        [noSuchWorkspace, slackNotConnected],
        decodeSlackConnection,
      ),

    startSlackDmSync: (token, workspaceId) =>
      sendReadingRefusals(
        workspaceSlackDmsStartPath(workspaceId),
        bodylessJsonRequest("POST", bearer(token)),
        [
          noSuchWorkspace,
          slackNotConnected,
          slackAccountNeeded,
          slackDmSyncDisabled,
          slackDmScopesMissing,
          slackDmSyncRemoving,
        ],
        decodeSlackConnection,
      ),

    stopSlackDmSync: (token, workspaceId, removeCopies) =>
      sendReadingRefusals(
        workspaceSlackDmsStopPath(workspaceId),
        jsonRequest("POST", JSON.stringify({ removeCopies }), bearer(token)),
        [noSuchWorkspace, slackNotConnected],
        decodeSlackConnection,
      ),

    listSlackAutoSync: (token, workspaceId) =>
      sendReadingRefusals(
        workspaceSlackAutoSyncPath(workspaceId),
        { method: "GET", headers: bearer(token) },
        [noSuchWorkspace],
        decodeSlackAutoSyncList,
      ),

    decideSlackAutoSync: (token, workspaceId, slackChannelId, action) =>
      Effect.gen(function* () {
        const body = yield* encodeBody(encodeSlackAutoSyncAction(action));
        return yield* sendReadingRefusals(
          workspaceSlackAutoSyncChannelPath(workspaceId, slackChannelId),
          jsonRequest("POST", body, bearer(token)),
          [
            noSuchWorkspace,
            noSuchChannel,
            nameTaken,
            slackNotSetUp,
            slackChannelNotFound,
            slackLinkTaken,
            slackLinkNotPrivate,
            slackLinkNotPublic,
            slackLinkWidensAccess,
            slackAutoSyncNotFound,
            slackAutoSyncKept,
          ],
          decodeSlackAutoSyncDone,
        );
      }),

    listMembers: (token, workspaceId) =>
      sendReadingRefusals(
        workspaceMembersPath(workspaceId),
        { method: "GET", headers: bearer(token) },
        [noSuchWorkspace],
        decodeMemberList,
      ),

    // Exactly one key in each body: the server refuses a change of both.
    changeMemberRole: (token, workspaceId, userId, role) =>
      changeMember(token, workspaceId, userId, { role }),

    setGuestAccessEnd: (token, workspaceId, userId, accessEndsAt) =>
      changeMember(token, workspaceId, userId, { accessEndsAt }),

    removeMember: (token, workspaceId, userId) =>
      sendReadingRefusals(
        workspaceMemberPath(workspaceId, userId),
        bodylessJsonRequest("DELETE", bearer(token)),
        [noSuchWorkspace, noSuchMember],
        decodeMemberList,
      ),

    leaveWorkspace: (token, workspaceId) =>
      sendReadingRefusals(
        leaveWorkspacePath(workspaceId),
        bodylessJsonRequest("POST", bearer(token)),
        [noSuchWorkspace],
        decodeWorkspaceList,
      ),

    listInvites: (token, workspaceId) =>
      sendReadingRefusals(
        workspaceInvitesPath(workspaceId),
        { method: "GET", headers: bearer(token) },
        [noSuchWorkspace],
        decodeInviteList,
      ),

    createInvite: (token, workspaceId, invite) =>
      Effect.gen(function* () {
        // The end date's key is left out of a link that has none.
        const body = yield* encodeBody(
          encodeCreateInvite({
            role: invite.role,
            ...(invite.guestAccessEndsAt === null
              ? {}
              : { guestAccessEndsAt: invite.guestAccessEndsAt }),
            ...(invite.slackPersonId == null ? {} : { slackPersonId: invite.slackPersonId }),
          }),
        );
        return yield* sendReadingRefusals(
          workspaceInvitesPath(workspaceId),
          jsonRequest("POST", body, bearer(token)),
          // A link for a Slack person no longer of the Members tab.
          [noSuchWorkspace, slackPersonNotFound],
          decodeCreatedInvite,
        );
      }),

    revokeInvite: (token, workspaceId, inviteId) =>
      sendReadingRefusals(
        workspaceInvitePath(workspaceId, inviteId),
        bodylessJsonRequest("DELETE", bearer(token)),
        [noSuchWorkspace, noSuchInvite],
        decodeInviteList,
      ),

    sendEmailInvites: (token, workspaceId, input) =>
      Effect.gen(function* () {
        const body = yield* encodeBody(
          encodeSendEmailInvites({
            emails: input.emails,
            role: input.role,
            ...(input.guestAccessEndsAt === null
              ? {}
              : { guestAccessEndsAt: input.guestAccessEndsAt }),
          }),
        );
        return yield* sendReadingRefusals(
          workspaceEmailInvitesPath(workspaceId),
          { ...jsonRequest("POST", body, bearer(token)), timeout: emailInvitesTimeout },
          [noSuchWorkspace, emailInvitesDisabled, tooManyEmailInvites],
          decodeEmailInvitesSent,
        );
      }),

    resendInvite: (token, workspaceId, inviteId) =>
      sendReadingRefusals(
        workspaceInviteResendPath(workspaceId, inviteId),
        bodylessJsonRequest("POST", bearer(token)),
        [
          noSuchWorkspace,
          noSuchInvite,
          emailInvitesDisabled,
          tooManyEmailInvites,
          emailInviteSendFailed,
        ],
        decodeInviteResent,
      ),

    listChannels: (token, workspaceId) =>
      sendReadingRefusals(
        workspaceChannelsPath(workspaceId),
        { method: "GET", headers: bearer(token) },
        [noSuchWorkspace],
        decodeChannelList,
      ),

    listPublicChannels: (token, workspaceId) =>
      sendReadingRefusals(
        publicChannelsPath(workspaceId),
        { method: "GET", headers: bearer(token) },
        [noSuchWorkspace],
        decodePublicChannelList,
      ),

    createChannel: (token, workspaceId, channel) =>
      Effect.gen(function* () {
        const body = yield* encodeBody(encodeCreateChannel(channel));
        return yield* sendReadingRefusals(
          workspaceChannelsPath(workspaceId),
          jsonRequest("POST", body, bearer(token)),
          [noSuchWorkspace, nameTaken],
          decodeChannel,
        );
      }),

    renameChannel: (token, workspaceId, channelId, name) =>
      Effect.gen(function* () {
        const body = yield* encodeBody(encodeRenameChannel({ name }));
        return yield* sendReadingRefusals(
          channelPath(workspaceId, channelId),
          jsonRequest("PATCH", body, bearer(token)),
          [noSuchWorkspace, noSuchChannel, nameTaken],
          decodeChannel,
        );
      }),

    joinChannel: (token, workspaceId, channelId) =>
      sendReadingRefusals(
        joinChannelPath(workspaceId, channelId),
        bodylessJsonRequest("POST", bearer(token)),
        [noSuchWorkspace, noSuchChannel],
        decodeChannelList,
      ),

    leaveChannel: (token, workspaceId, channelId) =>
      sendReadingRefusals(
        leaveChannelPath(workspaceId, channelId),
        bodylessJsonRequest("POST", bearer(token)),
        [noSuchWorkspace, noSuchChannel],
        decodeChannelList,
      ),

    documents: (token, workspaceId, channelId, request) =>
      Effect.gen(function* () {
        const body = yield* encodeBody(encodeDocumentRequest(request));
        return yield* sendReadingRefusals(
          channelDocumentsPath(workspaceId, channelId),
          jsonRequest("POST", body, bearer(token)),
          [noSuchWorkspace, noSuchChannel],
          decodeDocumentAnswer,
        );
      }),
    listChannelMembers: (token, workspaceId, channelId) =>
      sendReadingRefusals(
        channelMembersPath(workspaceId, channelId),
        { method: "GET", headers: bearer(token) },
        [noSuchWorkspace, noSuchChannel],
        decodeChannelMemberList,
      ),

    addChannelMember: (token, workspaceId, channelId, userId) =>
      Effect.gen(function* () {
        const body = yield* encodeBody(encodeAddChannelMember({ userId }));
        return yield* sendReadingRefusals(
          channelMembersPath(workspaceId, channelId),
          jsonRequest("POST", body, bearer(token)),
          [noSuchWorkspace, noSuchChannel, noSuchMember],
          decodeChannelMemberList,
        );
      }),

    removeChannelMember: (token, workspaceId, channelId, userId) =>
      sendReadingRefusals(
        channelMemberPath(workspaceId, channelId, userId),
        bodylessJsonRequest("DELETE", bearer(token)),
        [noSuchWorkspace, noSuchChannel, noSuchMember],
        decodeChannelMemberList,
      ),

    sendMessage: (token, workspaceId, channelId, message) =>
      Effect.gen(function* () {
        const body = yield* encodeBody(encodeSendMessage(message));
        return yield* sendReadingRefusals(
          sendMessagePath(workspaceId, channelId, { positions: true }),
          jsonRequest("POST", body, bearer(token)),
          [
            noSuchWorkspace,
            noSuchChannel,
            personGone,
            noSuchMessage,
            cannotReply,
            noSuchFile,
            fileNotReady,
            slackAccountNeeded,
            slackTextTooLong,
          ],
          decodeMessageSent,
        );
      }),

    startFileUpload: (token, workspaceId, channelId, installationId, request) =>
      Effect.gen(function* () {
        const body = yield* encodeBody(encodeStartFileUpload({ ...request, installationId }));
        return yield* sendReadingRefusals(
          channelFilesPath(workspaceId, channelId),
          jsonRequest("POST", body, bearer(token)),
          fileRefusals,
          decodeFileUploadStarted,
        );
      }),

    putFilePiece: (token, workspaceId, channelId, fileId, piece, bytes) =>
      sendReadingRefusals(
        filePiecePath(workspaceId, channelId, fileId, piece),
        bytesRequest(bytes, bearer(token), pieceTimeout),
        fileRefusals,
        decodeFilePieceStored,
      ),

    putFilePreview: (token, workspaceId, channelId, fileId, bytes) =>
      sendReadingRefusals(
        filePreviewPath(workspaceId, channelId, fileId),
        bytesRequest(bytes, bearer(token), fileStepTimeout),
        fileRefusals,
        decodeFilePreviewStored,
      ),

    completeFileUpload: (token, workspaceId, channelId, fileId) =>
      sendReadingRefusals(
        fileCompletePath(workspaceId, channelId, fileId),
        { ...bodylessJsonRequest("POST", bearer(token)), timeout: fileStepTimeout },
        fileRefusals,
        decodeFileUploadCompleted,
      ),

    removeFileUpload: (token, workspaceId, channelId, fileId) =>
      sendReadingRefusals(
        channelFilePath(workspaceId, channelId, fileId),
        bodylessJsonRequest("DELETE", bearer(token)),
        fileRefusals,
        decodeFileUploadRemoved,
      ),

    removeUnsentUploads: (token, installationId, keep) =>
      Effect.gen(function* () {
        const body = yield* encodeBody(encodeRemoveUnsentUploads({ installationId, keep }));
        return yield* sendAccountRequest(
          unsentUploadsRemovePath,
          jsonRequest("POST", body, bearer(token)),
          decodeUnsentUploadsRemoved,
        );
      }),
    readFile: (token, workspaceId, channelId, fileId, part, range) =>
      openFileBody(
        part === "file"
          ? // This app knows the media kinds: their own types, not a download's.
            `${channelFilePath(workspaceId, channelId, fileId)}?${fileMediaQuery}`
          : filePreviewPath(workspaceId, channelId, fileId),
        token,
        [...notAllowedOrInvalid, noSuchWorkspace, noSuchChannel, noSuchFile],
        undefined,
        undefined,
        range,
      ),

    readSlackFile: (token, workspaceId, channelId, messageId, position) =>
      openFileBody(
        messageSlackFileDownloadPath(workspaceId, channelId, messageId, position),
        token,
        [
          ...notAllowedOrInvalid,
          noSuchWorkspace,
          noSuchChannel,
          noSuchFile,
          slackFileUnreachable,
          slackFileTryLater,
          downloadingTooFast,
        ],
        slackFileHeadersTimeout,
        (failure, body) =>
          failure instanceof SlackFileTryLater ? withRetryAfter(failure, body) : failure,
      ),

    changeLinkPreviews: (token, workspaceId, channelId, messageId, url) =>
      sendReadingRefusals(
        url === null
          ? showLinkPreviewsPath(workspaceId, channelId, messageId, { positions: true })
          : removeLinkPreviewPath(workspaceId, channelId, messageId, { positions: true }),
        jsonRequest("POST", JSON.stringify(url === null ? {} : { url }), bearer(token)),
        [noSuchWorkspace, noSuchChannel, noSuchMessage],
        decodeMessageLinkPreviewsChanged,
      ),

    readLinkPreviewPicture: (token, workspaceId, channelId, messageId, position, picture) =>
      openFileBody(
        linkPreviewPicturePath(workspaceId, channelId, messageId, position, picture),
        token,
        [...notAllowedOrInvalid, noSuchWorkspace, noSuchChannel, noSuchFile],
      ),

    getWorkspaceStorage: (token, workspaceId) =>
      sendReadingRefusals(
        workspaceStoragePath(workspaceId),
        { method: "GET", headers: bearer(token) },
        [noSuchWorkspace],
        decodeWorkspaceStorage,
      ),

    setWorkspaceMessageRetention: (token, workspaceId, keep) =>
      sendReadingRefusals(
        workspaceMessageRetentionPath(workspaceId),
        jsonRequest("PUT", JSON.stringify({ keep }), bearer(token)),
        [noSuchWorkspace],
        decodeWorkspace,
      ),

    setChannelMessageRetention: (token, workspaceId, channelId, keep) =>
      sendReadingRefusals(
        channelMessageRetentionPath(workspaceId, channelId),
        jsonRequest("PUT", JSON.stringify({ keep }), bearer(token)),
        [noSuchWorkspace, noSuchChannel],
        decodeChannel,
      ),

    estimateMessageRetention: (token, workspaceId, channelId, keep) =>
      sendReadingRefusals(
        channelId === null
          ? workspaceMessageRetentionEstimatePath(workspaceId, keep)
          : channelMessageRetentionEstimatePath(workspaceId, channelId, keep),
        { method: "GET", headers: bearer(token) },
        [noSuchWorkspace, noSuchChannel],
        decodeRetentionEstimate,
      ),

    listCustomEmoji: (token, workspaceId) =>
      sendReadingRefusals(
        workspaceEmojiPath(workspaceId),
        { method: "GET", headers: bearer(token) },
        [noSuchWorkspace],
        decodeCustomEmojiList,
      ),

    addCustomEmoji: (token, workspaceId, name, bytes) =>
      sendReadingRefusals(
        workspaceEmojiAddPath(workspaceId, name),
        {
          method: "POST",
          headers: { "content-type": "application/octet-stream", ...bearer(token) },
          body: bytes,
          timeout: "30 seconds",
        },
        [noSuchWorkspace, customEmojiNameTaken, customEmojiLimitReached, customEmojiImageRefused],
        decodeCustomEmojiAdded,
        withEmojiDetails,
      ),

    removeCustomEmoji: (token, workspaceId, emojiId) =>
      sendReadingRefusals(
        workspaceEmojiItemPath(workspaceId, emojiId),
        bodylessJsonRequest("DELETE", bearer(token)),
        [noSuchWorkspace, customEmojiNotFound],
        decodeCustomEmojiRemoved,
      ),

    readCustomEmojiImage: (token, workspaceId, emojiId) =>
      openFileBody(customEmojiImagePath(workspaceId, emojiId), token, [
        ...notAllowedOrInvalid,
        noSuchWorkspace,
        customEmojiNotFound,
      ]),

    getSlackEmojiImport: (token, workspaceId) =>
      sendReadingRefusals(
        workspaceEmojiImportPath(workspaceId),
        { method: "GET", headers: bearer(token) },
        [noSuchWorkspace],
        decodeSlackEmojiImport,
      ),

    startSlackEmojiImport: (token, workspaceId) =>
      sendReadingRefusals(
        workspaceEmojiImportPath(workspaceId),
        jsonRequest("POST", "{}", bearer(token)),
        [
          noSuchWorkspace,
          slackEmojiScopeMissing,
          slackEmojiTryLater,
          slackNotSetUp,
          slackNotConnected,
        ],
        decodeSlackEmojiImport,
        withEmojiDetails,
      ),

    readSlackPicture: (token, workspaceId, slackPersonId) =>
      openFileBody(workspaceSlackPersonPicturePath(workspaceId, slackPersonId), token, [
        ...notAllowedOrInvalid,
        noSuchWorkspace,
        slackPersonNotFound,
      ]),

    editMessage: (token, workspaceId, channelId, messageId, text, editId) =>
      Effect.gen(function* () {
        const body = yield* encodeBody(encodeEditMessage({ text, editId }));
        return yield* sendReadingRefusals(
          messagePath(workspaceId, channelId, messageId, { positions: true }),
          jsonRequest("PATCH", body, bearer(token)),
          [
            noSuchWorkspace,
            noSuchChannel,
            personGone,
            noSuchMessage,
            slackAccountNeeded,
            slackTextTooLong,
          ],
          decodeMessageEdited,
        );
      }),

    deleteMessage: (token, workspaceId, channelId, messageId) =>
      sendReadingRefusals(
        messagePath(workspaceId, channelId, messageId, { positions: true }),
        bodylessJsonRequest("DELETE", bearer(token)),
        [noSuchWorkspace, noSuchChannel, noSuchMessage, slackAccountNeeded],
        decodeMessageDeleted,
      ),

    retrySlackSync: (token, workspaceId, channelId, messageId) =>
      sendReadingRefusals(
        messageSlackRetryPath(workspaceId, channelId, messageId),
        bodylessJsonRequest("POST", bearer(token)),
        [noSuchWorkspace, noSuchChannel, slackAccountNeeded],
        decodeSlackSyncRetried,
      ),

    setReaction: (token, workspaceId, channelId, messageId, emoji, on) =>
      Effect.try({
        // `encodeURIComponent` throws on a lone surrogate; the IPC's rule
        // refuses one, and this keeps a throw a failure of the call, never
        // a defect that would leave the press waiting for ever.
        try: () =>
          messageReactionPath(workspaceId, channelId, messageId, emoji, { positions: true }),
        catch: () => unexpectedAnswer,
      }).pipe(
        Effect.flatMap((path) =>
          sendReadingRefusals(
            path,
            bodylessJsonRequest(on ? "PUT" : "DELETE", bearer(token)),
            [
              noSuchWorkspace,
              noSuchChannel,
              personGone,
              noSuchMessage,
              tooManyReactions,
              reactingTooFast,
              slackAccountNeeded,
            ],
            decodeMessageReactionChanged,
          ),
        ),
      ),

    listMessagesChangedAfter: (token, workspaceId, channelId, options) =>
      sendReadingRefusals(
        messagesChangedAfterPath(workspaceId, channelId, options),
        { method: "GET", headers: bearer(token) },
        [noSuchWorkspace, noSuchChannel],
        decodeMessageChanges,
      ),

    listMessagesAfter: (token, workspaceId, channelId, options) =>
      sendReadingRefusals(
        messagesAfterPath(workspaceId, channelId, options),
        { method: "GET", headers: bearer(token) },
        [noSuchWorkspace, noSuchChannel],
        decodeMessagePage,
      ),

    listMessagesByPosition: (token, workspaceId, channelId, options) =>
      sendReadingRefusals(
        messagesByPositionPath(workspaceId, channelId, options),
        { method: "GET", headers: bearer(token) },
        [noSuchWorkspace, noSuchChannel],
        decodePositionedPage,
      ),

    listThreadReplies: (token, workspaceId, channelId, messageId, options) =>
      sendReadingRefusals(
        threadRepliesPath(workspaceId, channelId, messageId, { ...options, positions: true }),
        { method: "GET", headers: bearer(token) },
        [noSuchWorkspace, noSuchChannel, noSuchMessage],
        decodePositionedThreadPage,
      ),

    listChannelSequences: (token, workspaceId, options) =>
      sendReadingRefusals(
        channelSequencesPath(workspaceId, options),
        { method: "GET", headers: bearer(token) },
        [noSuchWorkspace],
        decodeChannelSequences,
      ),

    markChannelRead: (token, workspaceId, channelId, sequence) =>
      Effect.gen(function* () {
        const body = yield* encodeBody(encodeMarkChannelRead({ sequence }));
        return yield* sendReadingRefusals(
          channelReadPath(workspaceId, channelId),
          jsonRequest("POST", body, bearer(token)),
          [noSuchWorkspace, noSuchChannel],
          decodeChannelReadPosition,
        );
      }),

    markThreadRead: (token, workspaceId, channelId, messageId, sequence) =>
      Effect.gen(function* () {
        const body = yield* encodeBody(encodeMarkThreadRead({ sequence }));
        return yield* sendReadingRefusals(
          threadReadPath(workspaceId, channelId, messageId),
          jsonRequest("POST", body, bearer(token)),
          [noSuchWorkspace, noSuchChannel, noSuchMessage],
          decodeThreadReadPosition,
        );
      }),

    setChannelNotify: (token, workspaceId, channelId, setting) =>
      Effect.gen(function* () {
        const body = yield* encodeBody(encodeSetChannelNotify({ setting }));
        return yield* sendReadingRefusals(
          channelNotifyPath(workspaceId, channelId),
          jsonRequest("PUT", body, bearer(token)),
          [noSuchWorkspace, noSuchChannel],
          decodeChannelNotifySaved,
        );
      }),

    notificationSettings: (token) =>
      sendAccountRequest(
        notificationSettingsPath,
        { method: "GET", headers: bearer(token) },
        decodeNotificationSettings,
      ),

    saveNotificationSettings: (token, settings) =>
      Effect.gen(function* () {
        const body = yield* encodeBody(encodeSaveNotificationSettings(settings));
        return yield* sendAccountRequest(
          notificationSettingsPath,
          jsonRequest("PUT", body, bearer(token)),
          decodeNotificationSettings,
        );
      }),

    checkLive: (token, workspaceId) =>
      sendReadingRefusals(
        liveCheckPath(workspaceId),
        bodylessJsonRequest("POST", bearer(token)),
        [noSuchWorkspace],
        decodeLiveChecked,
      ),

    listConversationCandidates: (token, workspaceId) =>
      sendReadingRefusals(
        conversationCandidatesPath(workspaceId),
        { method: "GET", headers: bearer(token) },
        [noSuchWorkspace],
        decodeCandidates,
      ),

    findConversation: (token, workspaceId, userIds) =>
      Effect.gen(function* () {
        const body = yield* encodeBody(encodeStartConversation({ userIds }));
        return yield* sendReadingRefusals(
          findConversationPath(workspaceId),
          jsonRequest("POST", body, bearer(token)),
          // `MemberNotFound`: someone named is no longer an active member.
          [noSuchWorkspace, noSuchMember],
          decodeFoundConversation,
        );
      }),

    startConversation: (token, workspaceId, userIds) =>
      Effect.gen(function* () {
        const body = yield* encodeBody(encodeStartConversation({ userIds }));
        return yield* sendReadingRefusals(
          conversationsPath(workspaceId),
          jsonRequest("POST", body, bearer(token)),
          [noSuchWorkspace, noSuchMember],
          decodeOpenedConversation,
        );
      }),

    addConversationPeople: (token, workspaceId, channelId, userIds, history) =>
      Effect.gen(function* () {
        const body = yield* encodeBody(encodeAddConversationPeople({ userIds, history }));
        return yield* sendReadingRefusals(
          conversationPeoplePath(workspaceId, channelId),
          jsonRequest("POST", body, bearer(token)),
          [noSuchWorkspace, noSuchChannel, noSuchMember],
          decodeOpenedConversation,
        );
      }),

    hideConversation: (token, workspaceId, channelId) =>
      sendReadingRefusals(
        hideConversationPath(workspaceId, channelId),
        bodylessJsonRequest("POST", bearer(token)),
        [noSuchWorkspace, noSuchChannel],
        decodeConversationHidden,
      ),

    previewInvite: (code) =>
      sendForInviteCode(invitePreviewPath, code, {}, decodeInvitePreview).pipe(
        // The preview needs no sign-in, so a 401 from it makes no sense.
        Effect.catchTag("NotSignedIn", () => Effect.fail(unexpectedAnswer)),
      ),

    acceptInvite: (token, code) =>
      sendForInviteCode(acceptInvitePath, code, bearer(token), decodeAcceptedInvite),
  });
};
