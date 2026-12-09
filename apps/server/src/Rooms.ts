import { WorkspacesUnavailable } from "@zeke/shared";
import { Context, Duration, Effect, Option } from "effect";
import type { LinkPreviewFetch } from "./live/windowLimits.ts";
import * as Headers from "effect/http/Headers";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import type * as HttpServerResponse from "effect/http/HttpServerResponse";
import { connectionHeader, encodeConnectRequest } from "./live/roomProtocol.ts";
import type { LiveClientKind, RoomCheck, RoomCommand, RoomMember } from "./live/roomProtocol.ts";
import type { SlackDownloadLease } from "./live/slackDownloadLimits.ts";

/**
 * The answer when a room cannot be reached: 503, like any other part of
 * the server that is down.
 */
export const liveUnavailable = new WorkspacesUnavailable({
  message: "Live updates are not available on this server right now.",
});

/** How long a write's notice to a room may take before it is given up. */
const tellTimeout = Duration.seconds(2);

/** How long a check may wait for the room: the app is waiting for its answer. */
const checkTimeout = Duration.seconds(2);

/**
 * How long a send waits for the room to say who is online, for `<!here>`:
 * past it the message is sent all the same, and `<!here>` counts for nobody.
 */
const onlineTimeout = Duration.seconds(2);

/**
 * How long a reaction waits for the room to count it: past it the
 * reaction is refused as too fast (`admitReaction`).
 */
const admitTimeout = Duration.seconds(1);

/**
 * How long a download's end waits for the room to release its lease:
 * past it the lease ends by itself (`slackDownloadLimits.ts`).
 */
const releaseTimeout = Duration.seconds(2);

/** How long the room may take to accept a WebSocket. */
const connectTimeout = Duration.seconds(10);

/**
 * How long a write's background work (reading notes again, then telling
 * the room) may take before it is given up: the same lost notice as any
 * other failure, healed at the app's next check.
 */
const backgroundTimeout = Duration.seconds(10);

/**
 * How a {@link Rooms} reaches the rooms: `Server.ts` builds one over the
 * Durable Object namespace (`live/cloudflareRooms.ts`), tests build their
 * own. Every effect may fail or hang in any way; {@link Rooms.make} bounds
 * and absorbs that.
 */
export interface RoomTransport {
  /** Forwards an upgrade request to the workspace's room and answers its response. */
  readonly forward: (
    workspaceId: string,
    request: HttpServerRequest,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, unknown>;
  readonly check: (workspaceId: string, input: RoomCheck) => Effect.Effect<void, unknown>;
  readonly tell: (workspaceId: string, command: RoomCommand) => Effect.Effect<void, unknown>;
  /** The user ids the room says are online now (`onlineUserIds` in `roomRouting.ts`). */
  readonly online: (workspaceId: string) => Effect.Effect<ReadonlyArray<string>, unknown>;
  /** The user ids online on the desktop app (`desktopOnlineUserIds` in `roomRouting.ts`). */
  readonly desktopOnline: (workspaceId: string) => Effect.Effect<ReadonlyArray<string>, unknown>;
  /**
   * Counts one reaction request of `userId`; whether it is within their
   * limit. A room still on code from before the limit answers yes: the
   * transport tells that case apart (`cloudflareRooms.ts`), since any
   * failure here refuses the reaction.
   */
  readonly admitReaction: (workspaceId: string, userId: string) => Effect.Effect<boolean, unknown>;
  /** Counts one link preview fetch of `kind` for `userId`; whether it is within their limit. */
  readonly admitLinkPreview: (
    workspaceId: string,
    userId: string,
    kind: LinkPreviewFetch,
  ) => Effect.Effect<boolean, unknown>;
  /**
   * Counts one start of a Slack file's download and holds its lease when
   * it may go. A room still on code from before the limit answers yes, as
   * for `admitReaction`.
   */
  readonly admitSlackDownload: (
    workspaceId: string,
    lease: SlackDownloadLease,
  ) => Effect.Effect<boolean, unknown>;
  /**
   * Counts one ask of reads from Slack of `userId`; whether it is within
   * their limit. A room still on code from before the limit answers yes,
   * as for `admitReaction`.
   */
  readonly admitSlackReads: (
    workspaceId: string,
    userId: string,
  ) => Effect.Effect<boolean, unknown>;
  /**
   * Counts `count` email invite sends in the workspace's per-workspace window.
   * A room still on code from before the limit answers yes, as for `admitReaction`.
   */
  readonly admitEmailInvites: (
    workspaceId: string,
    count: number,
  ) => Effect.Effect<boolean, unknown>;
  /** Ends a Slack file download's lease. */
  readonly releaseSlackDownload: (
    workspaceId: string,
    lease: SlackDownloadLease,
  ) => Effect.Effect<void, unknown>;
  /**
   * Runs `effect` after the current request without delaying its response,
   * and keeps the request alive until it ends (a Worker's `waitUntil`).
   */
  readonly inBackground: (effect: Effect.Effect<void>) => Effect.Effect<void>;
}

/**
 * The headers of the upgrade request a room gets: the client's, without
 * its credentials and without anything that could pass for the routing
 * note, plus the note the Worker read. The room never sees a session token.
 */
const forwardedHeaders = (headers: Headers.Headers, connectRequest: string) => {
  let forwarded = headers;
  for (const name of Object.keys(headers)) {
    if (name === "authorization" || name === "cookie" || name.startsWith("x-zeke-")) {
      forwarded = Headers.remove(forwarded, name);
    }
  }
  return Headers.set(forwarded, connectionHeader, connectRequest);
};

/** Runs a room admission check with `admitTimeout`, failing closed on timeout or error. */
const admitWithTimeout = (ask: Effect.Effect<boolean, unknown>, what: string) =>
  ask.pipe(
    Effect.timeoutOption(admitTimeout),
    Effect.flatMap((answer) =>
      Option.isNone(answer)
        ? Effect.logWarning(`Asking a room to count ${what} failed: it timed out.`).pipe(
            Effect.as(false),
          )
        : Effect.succeed(answer.value),
    ),
    Effect.catchCause(() =>
      Effect.logWarning(`Asking a room to count ${what} failed.`).pipe(Effect.as(false)),
    ),
  );

/**
 * The workspaces' rooms, which hold the live connections (see "Live
 * delivery on the server" in AGENTS.md). The live routes and the writes
 * (through `tellRooms.ts`) use this service; it names no vendor.
 * `Server.ts` builds it over the Durable Objects, and tests provide their
 * own.
 *
 * Only ever pass a workspace id read from our rows (a `WorkspaceMember`, a
 * `ChannelAccess`, or the person's list of workspaces): each id names a
 * room, and an id from a request would create rooms at will.
 *
 * Nothing here logs an id or a notice: a failure is logged as a fixed
 * sentence with at most a category.
 */
export class Rooms extends Context.Service<
  Rooms,
  {
    /**
     * Hands the current request, a WebSocket upgrade, to the workspace's
     * room with the person's note and session, and answers the room's
     * response. Fails with `WorkspacesUnavailable` when the room cannot be
     * reached.
     */
    readonly connect: (input: {
      readonly workspaceId: string;
      readonly note: RoomMember;
      readonly sessionId: string;
      readonly sessionExpiresAt: number;
      readonly client?: LiveClientKind;
    }) => Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      WorkspacesUnavailable,
      HttpServerRequest
    >;

    /**
     * Hands the room a person's fresh note after a check, and waits for it
     * (at most two seconds). Fails with `WorkspacesUnavailable` when the
     * room cannot be reached.
     */
    readonly check: (
      workspaceId: string,
      input: RoomCheck,
    ) => Effect.Effect<void, WorkspacesUnavailable>;

    /**
     * Tells the room about a write, in the background: it returns at once
     * and never fails. The room has two seconds; a failure is logged and
     * dropped, since the message or change is saved and the app catches up
     * at its next notice, reload or check.
     */
    readonly tell: (workspaceId: string, command: RoomCommand) => Effect.Effect<void>;

    /**
     * Who the room says is online now, for a message's `<!here>`, asked
     * before the send. It never fails: when the room cannot be asked, or
     * takes more than two seconds, it answers nobody (logged as a fixed
     * sentence), and the message is sent all the same.
     */
    readonly onlineUsers: (workspaceId: string) => Effect.Effect<ReadonlyArray<string>>;

    /**
     * Who the room says is online on the desktop app now, for suppressing
     * APNs pushes (`pushService.ts`). Same fail-open bounds as `onlineUsers`.
     */
    readonly desktopOnlineUsers: (workspaceId: string) => Effect.Effect<ReadonlyArray<string>>;

    /**
     * Counts one reaction request of `userId` (read from the session) in
     * the workspace's room, before the write, and answers whether it is
     * within `reactionToggleLimit` (`live/windowLimits.ts`). It never
     * fails: when the room cannot be asked, or takes more than a second,
     * it answers no (logged as a fixed sentence), and the route refuses
     * with 429 `ReactingTooFast`. Answering yes there would let a burst
     * that queues the room past the second, or gets it reported
     * overloaded, through uncounted: the very flood the limit stops. Only
     * a room on code from before the limit (a deploy in progress) lets
     * reactions through, and the transport answers yes for it.
     */
    readonly admitReaction: (workspaceId: string, userId: string) => Effect.Effect<boolean>;

    /**
     * Counts one link preview fetch in the workspace's room: a `page` the
     * server would read for a message of `userId` (its author, read from
     * our rows), or a `picture` the cache did not hold, for `userId`
     * reading it (from the session); answers whether it is within its
     * limit (`linkPreviewLimits` in `live/windowLimits.ts`). It never
     * fails: a room that cannot be asked, takes more than a second, or
     * runs code from before the limit answers no, and that page is not
     * read (no preview shows; the message is never refused), or that
     * picture not served. A preview is a nicety: refusing is the safe
     * side.
     */
    readonly admitLinkPreview: (
      workspaceId: string,
      userId: string,
      kind: LinkPreviewFetch,
    ) => Effect.Effect<boolean>;

    /**
     * Counts one start of a download of a Slack file left in Slack by the
     * lease's person (read from the session) in the workspace's room,
     * before Slack is read, and answers whether it may go: within
     * `slackDownloadStartLimit`, with no download of that file of theirs
     * on its way (`live/slackDownloadLimits.ts`). It never fails: a room
     * that cannot be asked, or takes more than a second, answers no, and
     * the route refuses with 429 `DownloadingTooFast`, for the reason
     * `admitReaction` gives. Only a room on code from before the limit
     * lets downloads through.
     */
    readonly admitSlackDownload: (
      workspaceId: string,
      lease: SlackDownloadLease,
    ) => Effect.Effect<boolean>;

    /**
     * Counts one ask of reads from Slack of `userId` (read from the
     * session) in the workspace's room, before anything is read, and
     * answers whether it is within `slackReadsLimit`
     * (`live/windowLimits.ts`). It never fails: a room that cannot be
     * asked, or takes more than a second, answers no, and the route
     * answers that nothing was checked, calling Slack for nobody. Only a
     * room on code from before the limit (a deploy in progress) lets the
     * ask through, as for reactions.
     */
    readonly admitSlackReads: (workspaceId: string, userId: string) => Effect.Effect<boolean>;

    /**
     * Counts `count` email invite sends in the workspace's room before sending.
     * Refuses with `false` when the room is unreachable or times out (fail
     * closed so an overloaded room cannot be bypassed to flood email); a room
     * on older code during a rolling deploy admits them via `cloudflareRooms`.
     */
    readonly admitEmailInvites: (workspaceId: string, count: number) => Effect.Effect<boolean>;

    /**
     * Ends an admitted download's lease, when its stream ended or was
     * cancelled, or when it failed before streaming. It needs no service
     * and never fails, so a stream's end can run it outside the request's
     * fiber; a failure or a wait past two seconds is logged as a fixed
     * sentence, and the lease then ends by itself.
     */
    readonly releaseSlackDownload: (
      workspaceId: string,
      lease: SlackDownloadLease,
    ) => Effect.Effect<void>;

    /**
     * Runs `work` after the current request, without delaying its answer:
     * what a write does for the rooms once it is saved (`tellRooms.ts`).
     * It returns at once and never fails; `work` has ten seconds, and
     * anything that goes wrong in it, a defect included, is logged as a
     * fixed sentence and dropped, so a committed write never answers 500
     * because of it. A server without rooms does not run it: there is
     * nobody to tell.
     */
    readonly inBackground: (work: Effect.Effect<void>) => Effect.Effect<void>;
  }
>()("@zeke/server/Rooms") {
  /**
   * For a server where live delivery is off. Connecting and checking answer
   * 503; telling does nothing.
   */
  static readonly unavailable = Rooms.of({
    connect: () => Effect.fail(liveUnavailable),
    check: () => Effect.fail(liveUnavailable),
    tell: () => Effect.void,
    onlineUsers: () => Effect.succeed([]),
    desktopOnlineUsers: () => Effect.succeed([]),
    admitReaction: () => Effect.succeed(true),
    admitLinkPreview: () => Effect.succeed(false),
    admitSlackDownload: () => Effect.succeed(true),
    admitSlackReads: () => Effect.succeed(true),
    admitEmailInvites: () => Effect.succeed(true),
    releaseSlackDownload: () => Effect.void,
    inBackground: () => Effect.void,
  });

  /** The rooms `transport` reaches, with the timeouts, the logging and the background work. */
  static readonly make = (transport: RoomTransport) =>
    Rooms.of({
      connect: (input) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest;
          const connectRequest = encodeConnectRequest({
            note: input.note,
            sessionId: input.sessionId,
            sessionExpiresAt: input.sessionExpiresAt,
            client: input.client ?? "desktop",
          });
          const forwarded = request.modify({
            headers: forwardedHeaders(request.headers, connectRequest),
          });
          return yield* transport.forward(input.workspaceId, forwarded).pipe(
            Effect.timeout(connectTimeout),
            Effect.catchCause(() =>
              Effect.logWarning("Opening a live connection in a room failed.").pipe(
                Effect.andThen(Effect.fail(liveUnavailable)),
              ),
            ),
          );
        }),

      check: (workspaceId, input) =>
        transport.check(workspaceId, input).pipe(
          Effect.timeout(checkTimeout),
          Effect.catchCause(() =>
            Effect.logWarning("Checking live connections in a room failed.").pipe(
              Effect.andThen(Effect.fail(liveUnavailable)),
            ),
          ),
        ),

      tell: (workspaceId, command) =>
        transport.inBackground(
          transport.tell(workspaceId, command).pipe(
            Effect.timeoutOption(tellTimeout),
            Effect.flatMap((told) =>
              Option.isNone(told)
                ? Effect.logWarning("Telling a room about a change failed: it timed out.")
                : Effect.void,
            ),
            Effect.catchCause(() => Effect.logWarning("Telling a room about a change failed.")),
          ),
        ),

      onlineUsers: (workspaceId) =>
        transport.online(workspaceId).pipe(
          Effect.timeoutOption(onlineTimeout),
          Effect.flatMap((answer) =>
            Option.isNone(answer)
              ? Effect.logWarning("Asking a room who is online failed: it timed out.").pipe(
                  Effect.as<ReadonlyArray<string>>([]),
                )
              : Effect.succeed(answer.value),
          ),
          Effect.catchCause(() =>
            Effect.logWarning("Asking a room who is online failed.").pipe(
              Effect.as<ReadonlyArray<string>>([]),
            ),
          ),
        ),

      desktopOnlineUsers: (workspaceId) =>
        transport.desktopOnline(workspaceId).pipe(
          Effect.timeoutOption(onlineTimeout),
          Effect.flatMap((answer) =>
            Option.isNone(answer)
              ? Effect.logWarning(
                  "Asking a room who is online on desktop failed: it timed out.",
                ).pipe(Effect.as<ReadonlyArray<string>>([]))
              : Effect.succeed(answer.value),
          ),
          Effect.catchCause(() =>
            Effect.logWarning("Asking a room who is online on desktop failed.").pipe(
              Effect.as<ReadonlyArray<string>>([]),
            ),
          ),
        ),

      admitReaction: (workspaceId, userId) =>
        admitWithTimeout(transport.admitReaction(workspaceId, userId), "a reaction"),

      admitLinkPreview: (workspaceId, userId, kind) =>
        admitWithTimeout(
          transport.admitLinkPreview(workspaceId, userId, kind),
          "a link preview's read",
        ),

      admitSlackDownload: (workspaceId, lease) =>
        admitWithTimeout(transport.admitSlackDownload(workspaceId, lease), "a Slack file download"),

      admitSlackReads: (workspaceId, userId) =>
        admitWithTimeout(
          transport.admitSlackReads(workspaceId, userId),
          "an ask of reads from Slack",
        ),

      admitEmailInvites: (workspaceId, count) =>
        admitWithTimeout(transport.admitEmailInvites(workspaceId, count), "email invites"),

      releaseSlackDownload: (workspaceId, lease) =>
        transport.releaseSlackDownload(workspaceId, lease).pipe(
          Effect.timeoutOption(releaseTimeout),
          Effect.flatMap((done) =>
            Option.isNone(done)
              ? Effect.logWarning("Ending a Slack file download in a room failed: it timed out.")
              : Effect.void,
          ),
          Effect.catchCause(() =>
            Effect.logWarning("Ending a Slack file download in a room failed."),
          ),
        ),

      inBackground: (work) =>
        transport.inBackground(
          work.pipe(
            Effect.timeoutOption(backgroundTimeout),
            Effect.flatMap((done) =>
              Option.isNone(done)
                ? Effect.logWarning("Live work after a write failed: it timed out.")
                : Effect.void,
            ),
            // A fixed sentence, never the cause: it could hold an id.
            Effect.catchCause(() => Effect.logWarning("Live work after a write failed.")),
          ),
        ),
    });
}
