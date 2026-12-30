import type {
  ChannelArchived,
  ChannelNameTaken,
  ChannelNotFound,
  ConversationPersonGone,
  CustomEmojiImageRefused,
  CustomEmojiLimitReached,
  CustomEmojiNameTaken,
  CustomEmojiNotFound,
  DocActionNotAllowed,
  DocCommentNotFound,
  DocFolderNotFound,
  DocImageNotFound,
  DocLinkPreviewNotFound,
  DocNotFound,
  DocPlaceChanged,
  DocAgentChangeTooLarge,
  DocAgentRunNotFound,
  DocVersionNotFound,
  SpaceActionNotAllowed,
  SpaceFolderNotFound,
  SpaceLastEditor,
  SpaceMemberNotAddable,
  SpaceNotFound,
  DownloadingTooFast,
  EmailInvitesDisabled,
  EmailInviteSendFailed,
  FileNotFound,
  FileNotReady,
  FileTypeBlocked,
  GrantableRole,
  InvalidWorkspaceRequest,
  InviteNotFound,
  WorkspaceIconNotFound,
  WorkspaceIconRefused,
  MemberNotFound,
  MessageNotFound,
  NotSignedIn,
  PublicDocLinkNotFound,
  PublicDocLinksDisabled,
  ReactingTooFast,
  ReplyNotAllowed,
  SlackAccountNeeded,
  SlackAlreadyConnected,
  SlackAutoSyncKept,
  SlackAutoSyncNotFound,
  SlackChannelNotFound,
  SlackConnectNotFound,
  SlackDmScopesMissing,
  SlackDmSyncDisabled,
  SlackDmSyncRemoving,
  SlackEmojiScopeMissing,
  SlackEmojiTryLater,
  SlackFileTryLater,
  SlackFileUnreachable,
  SlackLinkNotFound,
  SlackLinkNotPrivate,
  SlackLinkNotPublic,
  SlackLinkTaken,
  SlackLinkWidensAccess,
  SlackMatchTaken,
  SlackNotConnected,
  SlackNotSetUp,
  SlackOtherTeam,
  SlackPersonNotFound,
  SlackSharedChannelFailed,
  SlackSharedChannelInvalidEmail,
  SlackSharedChannelPlanRequired,
  SlackSharedChannelRestricted,
  SlackSharedChannelsDisabled,
  SlackSharedChannelsScopesMissing,
  SlackSharedChannelTryLater,
  SlackTeamTaken,
  SlackTextTooLong,
  SlackTooManyAttempts,
  StoragePoolFull,
  TooManyEmailInvites,
  TooManyFileWrites,
  TooManyOpenUploads,
  TooManyReactions,
  TooManyUploads,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
} from "@zeke/shared";
import type { FileKind, MediaKind } from "@zeke/shared/messageFileRules";
import { type DateTime, Schema } from "effect";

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
  | SlackSharedChannelsDisabled
  | SlackSharedChannelsScopesMissing
  | SlackSharedChannelPlanRequired
  | SlackSharedChannelRestricted
  | SlackSharedChannelInvalidEmail
  | SlackSharedChannelTryLater
  | SlackSharedChannelFailed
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
  | ChannelArchived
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

/** Every way setting a workspace's picture can fail. */
export type WorkspaceIconCallFailure = WorkspaceCallFailure | WorkspaceIconRefused;

/** Every way reading a workspace's picture can fail. */
export type WorkspaceIconReadFailure = WorkspaceCallFailure | WorkspaceIconNotFound;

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
  | ChannelArchived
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
  | ChannelArchived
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
export type LinkPreviewChangeFailure = ChannelsCallFailure | ChannelArchived | MessageNotFound;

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

/**
 * Every way a call on a workspace's docs or the person's doc folders can
 * fail: a workspace call's failures, the doc or folder not being there for
 * the person (one answer for every case), a role that does not allow it,
 * and a request the app could not encode.
 */
export type DocsCallFailure =
  | WorkspaceCallFailure
  | DocNotFound
  | DocFolderNotFound
  | DocActionNotAllowed
  | DocPlaceChanged
  | DocCommentNotFound
  | DocVersionNotFound
  | DocAgentRunNotFound
  | DocAgentChangeTooLarge
  | PublicDocLinksDisabled
  | PublicDocLinkNotFound
  | RequestNotEncoded;

/** Every way a Space call can fail: a workspace call's ways, the Space refusals, and a request not encoded. */
export type SpacesCallFailure =
  | WorkspaceCallFailure
  | SpaceNotFound
  | SpaceActionNotAllowed
  | SpaceFolderNotFound
  | DocPlaceChanged
  | SpaceLastEditor
  | SpaceMemberNotAddable
  | RequestNotEncoded;

/**
 * Every way a call of a doc's images or link previews can fail: a docs
 * call's failures, a workspace whose file storage cannot take an image
 * (`StoragePoolFull`, 409), and the one 404 of an image or a page the doc
 * does not have (`DocImageNotFound`, `DocLinkPreviewNotFound`).
 */
export type DocMediaCallFailure =
  DocsCallFailure | StoragePoolFull | DocImageNotFound | DocLinkPreviewNotFound;

/** Every way reading a doc's image or a link preview's picture can fail. */
export type DocPictureReadFailure =
  WorkspaceCallFailure | DocNotFound | DocImageNotFound | DocLinkPreviewNotFound;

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

/** One Slack person to invite by email: their roster id, role, and optional guest end date. */
export interface NewSlackInvite {
  readonly slackPersonId: string;
  readonly role: GrantableRole;
  readonly guestAccessEndsAt: DateTime.Utc | null;
}

export interface ServerApiOptions {
  readonly serverAddress: string | undefined;
  readonly scheme: string;
  readonly fetch: typeof globalThis.fetch;
}
