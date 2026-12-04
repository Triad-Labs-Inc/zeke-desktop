/**
 * The status the server answers each refusal with, by the tag of its error
 * (the error classes are beside the routes' Schemas). The server's
 * `routeFailures` takes each refusal's status from here, and the desktop
 * app counts an answer as a refusal only with this status and this tag
 * together: the statuses are written once, here, and both sides read
 * them.
 */
export const refusalStatuses = {
  InvalidWorkspaceRequest: 400,
  WorkspaceActionNotAllowed: 403,
  WorkspaceNotFound: 404,
  MemberNotFound: 404,
  InviteNotFound: 404,
  EmailInvitesDisabled: 409,
  TooManyEmailInvites: 429,
  EmailInviteSendFailed: 409,
  ChannelNotFound: 404,
  ChannelNameTaken: 409,
  ConversationPersonGone: 403,
  MessageNotFound: 404,
  ReplyNotAllowed: 403,
  TooManyReactions: 409,
  ReactingTooFast: 429,
  FileNotFound: 404,
  FileNotReady: 409,
  SlackFileUnreachable: 409,
  SlackFileTryLater: 429,
  DownloadingTooFast: 429,
  TooManyUploads: 429,
  TooManyOpenUploads: 409,
  TooManyFileWrites: 409,
  FileTypeBlocked: 400,
  StoragePoolFull: 409,
  SlackNotSetUp: 409,
  SlackConnectNotFound: 404,
  SlackTeamTaken: 409,
  SlackAlreadyConnected: 409,
  SlackTooManyAttempts: 409,
  SlackNotConnected: 409,
  SlackOtherTeam: 409,
  SlackPersonNotFound: 404,
  SlackMatchTaken: 409,
  SlackChannelNotFound: 404,
  SlackLinkTaken: 409,
  SlackLinkNotPrivate: 409,
  SlackLinkNotFound: 404,
  SlackLinkNotPublic: 409,
  SlackAutoSyncNotFound: 404,
  SlackAutoSyncKept: 409,
  SlackLinkWidensAccess: 409,
  SlackAccountNeeded: 403,
  SlackTextTooLong: 400,
  CustomEmojiNotFound: 404,
  CustomEmojiNameTaken: 409,
  CustomEmojiLimitReached: 409,
  CustomEmojiImageRefused: 400,
  SlackEmojiScopeMissing: 409,
  SlackEmojiTryLater: 429,
  SlackDmSyncDisabled: 403,
  SlackDmScopesMissing: 409,
  SlackDmSyncRemoving: 409,
} as const;

/** The tag of a refusal the server answers with (see {@link refusalStatuses}). */
export type RefusalTag = keyof typeof refusalStatuses;
