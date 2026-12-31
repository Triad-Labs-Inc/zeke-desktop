import type { WorkspaceOfMember } from "@zeke/db";
import {
  ChannelArchived,
  ChannelNameTaken,
  ChannelNotFound,
  ConversationPersonGone,
  FileNotFound,
  FileNotReady,
  FileTypeBlocked,
  StoragePoolFull,
  SlackFileTryLater,
  SlackFileUnreachable,
  InvalidWorkspaceRequest,
  InviteNotFound,
  EmailInvitesDisabled,
  TooManyEmailInvites,
  EmailInviteSendFailed,
  MemberNotFound,
  MessageNotFound,
  MessageNotPinnable,
  PinLimitReached,
  SavedItemNotFound,
  MessageDraftLimitReached,
  NotSignedIn,
  refusalStatuses,
  ReplyNotAllowed,
  SignInUnavailable,
  SlackAlreadyConnected,
  SlackChannelNotFound,
  SlackConnectNotFound,
  SlackDmScopesMissing,
  SlackDmSyncDisabled,
  SlackDmSyncRemoving,
  SlackSharedChannelFailed,
  SlackSharedChannelInvalidEmail,
  SlackSharedChannelPlanRequired,
  SlackSharedChannelRestricted,
  SlackSharedChannelTryLater,
  SlackSharedChannelsDisabled,
  SlackSharedChannelsScopesMissing,
  SlackLinkNotFound,
  SlackLinkNotPrivate,
  SlackLinkNotPublic,
  SlackAutoSyncNotFound,
  SlackAutoSyncKept,
  SlackLinkWidensAccess,
  SlackLinkTaken,
  SlackMatchTaken,
  SlackNotConnected,
  SlackNotSetUp,
  SlackOtherTeam,
  SlackPersonNotFound,
  SlackTeamTaken,
  SlackTooManyAttempts,
  ReactingTooFast,
  DownloadingTooFast,
  TooManyFileWrites,
  TooManyOpenUploads,
  SlackAccountNeeded,
  SlackTextTooLong,
  TooManyReactions,
  TooManyUploads,
  type Workspace,
  WorkspaceActionNotAllowed,
  WorkspaceIconNotFound,
  WorkspaceIconRefused,
  WorkspaceNotFound,
  WorkspacesUnavailable,
  CustomEmojiImageRefused,
  CustomEmojiLimitReached,
  CustomEmojiNameTaken,
  CustomEmojiNotFound,
  SlackEmojiScopeMissing,
  SlackEmojiTryLater,
  DocActionNotAllowed,
  DocAgentChangeTooLarge,
  DocAgentRunNotFound,
  DocCommentNotFound,
  DocFolderNotFound,
  DocVersionNotFound,
  DocNotFound,
  DocPlaceChanged,
  DocImageNotFound,
  DocLinkPreviewNotFound,
  PublicDocLinkNotFound,
  PublicDocLinksDisabled,
  ConnectedAgentNotFound,
  ConnectedAgentWorkspaceChanged,
  SpaceActionNotAllowed,
  SpaceFolderNotFound,
  SpaceLastEditor,
  SpaceMemberNotAddable,
  SpaceNotFound,
} from "@zeke/shared/Server";
import { ByteSize, Effect, Schema } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

/**
 * What the JSON routes under `/api/workspaces`, `/api/invites` and `/api/slack` share:
 * reading a body, the CSRF rule, reading a path segment, and turning every
 * failure into its answer.
 */

/** A person's workspaces, members, invites, channels and messages are theirs: no cache may keep them. */
export const privateResponse = { headers: { "cache-control": "no-store" } };

/**
 * The most body bytes read from a request, unless its route asks for more
 * (`decodeJsonBody`'s `maxBodySize`). Almost every body is a few short
 * fields, so a few kilobytes is plenty; a larger body is refused before it
 * is parsed.
 */
const defaultMaxBodySize = ByteSize.kibibytes(4);

/**
 * Whether the request says its body is JSON. A charset parameter is fine.
 *
 * This is the CSRF rule. A session can also arrive as a browser cookie, and
 * a page on another site cannot send this content type without a CORS
 * preflight, which this server never grants. So every route that changes
 * something requires it, the body-less `DELETE` and leave routes included:
 * a `DELETE` alone already needs a preflight, but leaving is a `POST`, which
 * a plain form on another site could send.
 */
const saysJson = (request: HttpServerRequest.HttpServerRequest) =>
  (request.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ===
  "application/json";

/**
 * Reads a JSON body and decodes it with `schema`. Any failure, a missing
 * JSON content type and a body over `maxBodySize` included, is
 * `invalidRequest`. Only a route whose body can be long (a message) passes
 * a larger `maxBodySize` than the 4 KiB default.
 */
export const decodeJsonBody = <A>(
  schema: Schema.Decoder<A>,
  invalidRequest: InvalidWorkspaceRequest,
  options: { readonly maxBodySize?: ByteSize.ByteSize } = {},
) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (!saysJson(request)) {
      return yield* invalidRequest;
    }
    return yield* HttpServerRequest.schemaBodyJson(schema).pipe(
      Effect.provideService(
        HttpServerRequest.MaxBodySize,
        options.maxBodySize ?? defaultMaxBodySize,
      ),
      Effect.mapError(() => invalidRequest),
    );
  });

/**
 * Reads an optional JSON body: an empty (or whitespace-only) body answers
 * `fallback` so older clients sending a body-less `POST` keep working; any
 * non-empty body is parsed as JSON and decoded with `schema` under the same
 * content-type and `maxBodySize` rules as {@link decodeJsonBody}.
 */
export const decodeOptionalJsonBody = <A>(
  schema: Schema.Decoder<A>,
  fallback: A,
  invalidRequest: InvalidWorkspaceRequest,
  options: { readonly maxBodySize?: ByteSize.ByteSize } = {},
) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (!saysJson(request)) {
      return yield* invalidRequest;
    }
    const raw = yield* request.text.pipe(
      Effect.provideService(
        HttpServerRequest.MaxBodySize,
        options.maxBodySize ?? defaultMaxBodySize,
      ),
      Effect.mapError(() => invalidRequest),
    );
    if (raw.trim() === "") {
      return fallback;
    }
    const parsed = yield* Effect.try({
      try: (): unknown => JSON.parse(raw),
      catch: () => invalidRequest,
    });
    return yield* Schema.decodeUnknownEffect(schema)(parsed).pipe(
      Effect.mapError(() => invalidRequest),
    );
  });

const jsonContentTypeRequired = new InvalidWorkspaceRequest({
  message: "Send this request with the header content-type: application/json.",
});

/**
 * The CSRF rule for a route without a body: the request must still say
 * `content-type: application/json` (see `saysJson`). Its body is ignored.
 */
export const requireJsonContentType = HttpServerRequest.HttpServerRequest.pipe(
  Effect.flatMap((request) =>
    saysJson(request) ? Effect.void : Effect.fail(jsonContentTypeRequired),
  ),
);

/**
 * A path segment as the client meant it: ids in a path are written with
 * `encodeURIComponent` (`workspaceMemberPath`, `workspaceInvitePath`,
 * `channelMemberPath` and the rest). A segment that is not valid
 * percent-encoding stays as it is; it then matches nothing.
 */
export const decodeSegment = (segment: string) => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

/** A workspace from `@zeke/db` as the `Workspace` Schema's value. */
export const toWorkspace = (workspace: WorkspaceOfMember): Workspace => ({
  _tag: "Workspace",
  ...workspace,
});

/**
 * One kind of failure a JSON route can answer with: its error class, which
 * is also its Schema, and its status. `answer` encodes an error of this
 * class, and returns `undefined` for any other value.
 */
const routeFailure = <E>(
  errorClass: Schema.ConstraintCodec<E, unknown, unknown> & (new (...args: never) => E),
  status: number,
) => {
  const encode = HttpServerResponse.schemaJson(errorClass);
  return {
    errorClass,
    answer: (error: unknown) =>
      error instanceof errorClass ? encode(error, { ...privateResponse, status }) : undefined,
  };
};

/**
 * Every failure a JSON route can answer with, and its status: the one list
 * to add a new failure to. The guard and the answer below, and the
 * `RouteFailure` type, all come from it.
 */
const routeFailures = [
  routeFailure(NotSignedIn, 401),
  routeFailure(SignInUnavailable, 503),
  routeFailure(WorkspaceNotFound, refusalStatuses.WorkspaceNotFound),
  routeFailure(WorkspaceActionNotAllowed, refusalStatuses.WorkspaceActionNotAllowed),
  routeFailure(WorkspaceIconRefused, refusalStatuses.WorkspaceIconRefused),
  routeFailure(WorkspaceIconNotFound, refusalStatuses.WorkspaceIconNotFound),
  routeFailure(InvalidWorkspaceRequest, refusalStatuses.InvalidWorkspaceRequest),
  routeFailure(WorkspacesUnavailable, 503),
  routeFailure(MemberNotFound, refusalStatuses.MemberNotFound),
  routeFailure(InviteNotFound, refusalStatuses.InviteNotFound),
  routeFailure(EmailInvitesDisabled, refusalStatuses.EmailInvitesDisabled),
  routeFailure(TooManyEmailInvites, refusalStatuses.TooManyEmailInvites),
  routeFailure(EmailInviteSendFailed, refusalStatuses.EmailInviteSendFailed),
  routeFailure(ChannelNotFound, refusalStatuses.ChannelNotFound),
  routeFailure(ChannelNameTaken, refusalStatuses.ChannelNameTaken),
  routeFailure(ChannelArchived, refusalStatuses.ChannelArchived),
  routeFailure(ConversationPersonGone, refusalStatuses.ConversationPersonGone),
  routeFailure(MessageNotFound, refusalStatuses.MessageNotFound),
  routeFailure(PinLimitReached, refusalStatuses.PinLimitReached),
  routeFailure(MessageNotPinnable, refusalStatuses.MessageNotPinnable),
  routeFailure(SavedItemNotFound, refusalStatuses.SavedItemNotFound),
  routeFailure(MessageDraftLimitReached, refusalStatuses.MessageDraftLimitReached),
  routeFailure(ReplyNotAllowed, refusalStatuses.ReplyNotAllowed),
  routeFailure(TooManyReactions, refusalStatuses.TooManyReactions),
  routeFailure(SlackAccountNeeded, refusalStatuses.SlackAccountNeeded),
  routeFailure(SlackTextTooLong, refusalStatuses.SlackTextTooLong),
  routeFailure(CustomEmojiNotFound, refusalStatuses.CustomEmojiNotFound),
  routeFailure(CustomEmojiNameTaken, refusalStatuses.CustomEmojiNameTaken),
  routeFailure(CustomEmojiLimitReached, refusalStatuses.CustomEmojiLimitReached),
  routeFailure(CustomEmojiImageRefused, refusalStatuses.CustomEmojiImageRefused),
  routeFailure(SlackEmojiScopeMissing, refusalStatuses.SlackEmojiScopeMissing),
  routeFailure(SlackEmojiTryLater, refusalStatuses.SlackEmojiTryLater),
  routeFailure(ReactingTooFast, refusalStatuses.ReactingTooFast),
  routeFailure(FileNotFound, refusalStatuses.FileNotFound),
  routeFailure(FileNotReady, refusalStatuses.FileNotReady),
  routeFailure(SlackFileUnreachable, refusalStatuses.SlackFileUnreachable),
  routeFailure(SlackFileTryLater, refusalStatuses.SlackFileTryLater),
  routeFailure(DownloadingTooFast, refusalStatuses.DownloadingTooFast),
  routeFailure(TooManyUploads, refusalStatuses.TooManyUploads),
  routeFailure(TooManyOpenUploads, refusalStatuses.TooManyOpenUploads),
  routeFailure(TooManyFileWrites, refusalStatuses.TooManyFileWrites),
  routeFailure(FileTypeBlocked, refusalStatuses.FileTypeBlocked),
  routeFailure(StoragePoolFull, refusalStatuses.StoragePoolFull),
  routeFailure(SlackNotSetUp, refusalStatuses.SlackNotSetUp),
  routeFailure(SlackConnectNotFound, refusalStatuses.SlackConnectNotFound),
  routeFailure(SlackTeamTaken, refusalStatuses.SlackTeamTaken),
  routeFailure(SlackAlreadyConnected, refusalStatuses.SlackAlreadyConnected),
  routeFailure(SlackTooManyAttempts, refusalStatuses.SlackTooManyAttempts),
  routeFailure(SlackNotConnected, refusalStatuses.SlackNotConnected),
  routeFailure(SlackOtherTeam, refusalStatuses.SlackOtherTeam),
  routeFailure(SlackPersonNotFound, refusalStatuses.SlackPersonNotFound),
  routeFailure(SlackMatchTaken, refusalStatuses.SlackMatchTaken),
  routeFailure(SlackChannelNotFound, refusalStatuses.SlackChannelNotFound),
  routeFailure(SlackLinkTaken, refusalStatuses.SlackLinkTaken),
  routeFailure(SlackLinkNotPrivate, refusalStatuses.SlackLinkNotPrivate),
  routeFailure(SlackLinkNotFound, refusalStatuses.SlackLinkNotFound),
  routeFailure(SlackLinkNotPublic, refusalStatuses.SlackLinkNotPublic),
  routeFailure(SlackAutoSyncNotFound, refusalStatuses.SlackAutoSyncNotFound),
  routeFailure(SlackAutoSyncKept, refusalStatuses.SlackAutoSyncKept),
  routeFailure(SlackLinkWidensAccess, refusalStatuses.SlackLinkWidensAccess),
  routeFailure(SlackDmSyncDisabled, refusalStatuses.SlackDmSyncDisabled),
  routeFailure(SlackDmScopesMissing, refusalStatuses.SlackDmScopesMissing),
  routeFailure(SlackDmSyncRemoving, refusalStatuses.SlackDmSyncRemoving),
  routeFailure(SlackSharedChannelsDisabled, refusalStatuses.SlackSharedChannelsDisabled),
  routeFailure(SlackSharedChannelsScopesMissing, refusalStatuses.SlackSharedChannelsScopesMissing),
  routeFailure(SlackSharedChannelPlanRequired, refusalStatuses.SlackSharedChannelPlanRequired),
  routeFailure(SlackSharedChannelRestricted, refusalStatuses.SlackSharedChannelRestricted),
  routeFailure(SlackSharedChannelInvalidEmail, refusalStatuses.SlackSharedChannelInvalidEmail),
  routeFailure(SlackSharedChannelTryLater, refusalStatuses.SlackSharedChannelTryLater),
  routeFailure(SlackSharedChannelFailed, refusalStatuses.SlackSharedChannelFailed),
  routeFailure(DocNotFound, refusalStatuses.DocNotFound),
  routeFailure(DocPlaceChanged, refusalStatuses.DocPlaceChanged),
  routeFailure(DocFolderNotFound, refusalStatuses.DocFolderNotFound),
  routeFailure(DocActionNotAllowed, refusalStatuses.DocActionNotAllowed),
  routeFailure(DocCommentNotFound, refusalStatuses.DocCommentNotFound),
  routeFailure(DocAgentRunNotFound, refusalStatuses.DocAgentRunNotFound),
  routeFailure(DocAgentChangeTooLarge, refusalStatuses.DocAgentChangeTooLarge),
  routeFailure(DocVersionNotFound, refusalStatuses.DocVersionNotFound),
  routeFailure(PublicDocLinksDisabled, refusalStatuses.PublicDocLinksDisabled),
  routeFailure(PublicDocLinkNotFound, refusalStatuses.PublicDocLinkNotFound),
  routeFailure(DocImageNotFound, refusalStatuses.DocImageNotFound),
  routeFailure(DocLinkPreviewNotFound, refusalStatuses.DocLinkPreviewNotFound),
  routeFailure(SpaceNotFound, refusalStatuses.SpaceNotFound),
  routeFailure(SpaceActionNotAllowed, refusalStatuses.SpaceActionNotAllowed),
  routeFailure(SpaceFolderNotFound, refusalStatuses.SpaceFolderNotFound),
  routeFailure(SpaceLastEditor, refusalStatuses.SpaceLastEditor),
  routeFailure(SpaceMemberNotAddable, refusalStatuses.SpaceMemberNotAddable),
  routeFailure(ConnectedAgentNotFound, refusalStatuses.ConnectedAgentNotFound),
  routeFailure(ConnectedAgentWorkspaceChanged, refusalStatuses.ConnectedAgentWorkspaceChanged),
];

type RouteFailure = InstanceType<(typeof routeFailures)[number]["errorClass"]>;

const isRouteFailure = <E>(error: E): error is Extract<E, RouteFailure> =>
  routeFailures.some((failure) => error instanceof failure.errorClass);

/** A failure as its JSON answer, with its status. */
const answerFailure = (error: RouteFailure) => {
  for (const failure of routeFailures) {
    const answer = failure.answer(error);
    if (answer !== undefined) {
      return answer;
    }
  }
  // `isRouteFailure` lets through only errors of a class in the list.
  return Effect.die(new Error("A route failure is missing from routeFailures."));
};

/**
 * Answers every failure of a route with its JSON body and status. Any other
 * failure, such as a response that cannot be encoded, passes through: it is
 * a bug, and `handleRequest` turns it into a defect.
 */
export const answerFailures = <A, E, R>(route: Effect.Effect<A, E, R>) =>
  route.pipe(Effect.catchIf(isRouteFailure<E>, answerFailure));
