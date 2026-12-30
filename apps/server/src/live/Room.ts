import * as Cloudflare from "@alchemy.run/cloudflare";
import { liveCloseCodes, type LiveNotice, livePing, livePong, writeLiveNotice } from "@zeke/shared";
import { Clock, Effect, Option } from "effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { type MessageLimiter, readClientMessage } from "./clientMessages.ts";
import {
  admitCountInWindow,
  admitOf,
  emailInviteLimit,
  type LimitWindow,
  type LinkPreviewFetch,
  linkPreviewLimits,
  reactionLimit,
  slackReadsLimit,
} from "./windowLimits.ts";
import {
  admitSlackDownloadOf,
  noSlackDownloads,
  releaseSlackDownloadOf,
  type SlackDownloadLease,
} from "./slackDownloadLimits.ts";
import {
  connectionHeader,
  decodeConnectRequest,
  endedSessionKeyPrefix,
  memberKeyPrefix,
  staleNotesKeyPrefix,
  type RoomCheck,
  type RoomCommand,
  RoomConnection,
} from "./roomProtocol.ts";
import {
  applyCommand,
  check,
  closeConnection,
  connect,
  disconnect,
  expire,
  maxConnectionsPerPerson,
  nextAlarmAt,
  onlineUserIds,
  policyClosing,
  rebuildRoom,
  receive,
  type RoomOutcome,
  type RoomState,
  stateWrites,
  sweepIntervalMilliseconds,
} from "./roomRouting.ts";

/**
 * A workspace's room: one Durable Object per workspace, named by its id,
 * holding the WebSockets of everyone connected to it (see "Live delivery on
 * the server" in AGENTS.md). It stores no message and decides no access: it
 * routes short notices with the rules in `roomRouting.ts`, from routing
 * notes the Worker read from Postgres.
 *
 * It uses the hibernation API: between events the runtime may evict it from
 * memory while the WebSockets stay open, and construct it again for the
 * next event. So everything it needs survives in two places, and is read
 * back each time it is constructed:
 *
 * - each WebSocket's attachment: the connection (`RoomConnection`);
 * - the room's own storage: one routing note per connected person, under
 *   `memberKey`, since a channel list outgrows the attachment's 2,048
 *   bytes, recent read times before which a person's notes are stale
 *   under `staleNotesKey`, and sessions that signed out recently under
 *   `endedSessionKey`. A note is deleted when its person's last
 *   connection closes, a stale-notes time or an ended session when the
 *   alarm forgets it, and notes without a connection are dropped on
 *   construction (`rebuildRoom`).
 *
 * The short rate limits live in memory only, the connections', each person's
 * reaction requests', link preview fetches' and asks of reads from Slack
 * (`windowLimits.ts`) and Slack file downloads' (`slackDownloadLimits.ts`);
 * hibernation just resets them. The 1-hour per-workspace email invite window
 * is persisted in `roomState.storage` under `emailInviteWindowKey` so
 * hibernation never resets it. So does `sweptAt`, the time of the last sweep
 * for silent connections: each wake sweeps first.
 *
 * Only the Worker reaches a room: the upgrade it forwards, and the `tell`,
 * `check`, `onlineUsers`, `admitReaction`, `admitLinkPreview`,
 * `admitSlackDownload`, `admitSlackReads`, `admitEmailInvites` and
 * `releaseSlackDownload` RPC methods. Nothing here logs a message's text,
 * an id or a notice.
 */

/** A close code a WebSocket's `close` accepts, for echoing a close the client started. */
const echoableCloseCode = (code: number) =>
  code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000;

/**
 * `WebSocketRequestResponsePair`, a workerd global the server's TypeScript
 * settings do not declare: a request text and the response the runtime
 * sends to it by itself.
 */
declare const WebSocketRequestResponsePair: new (
  request: string,
  response: string,
) => NonNullable<
  Parameters<Cloudflare.DurableObjectState["Service"]["setWebSocketAutoResponse"]>[0]
>;

/** Durable storage key for this workspace's 1-hour email invite rate-limit window. */
const emailInviteWindowKey = "email-invite-window";

/** Safely decodes a persisted {@link LimitWindow} from Durable Object storage. */
const decodeLimitWindow = (value: unknown): LimitWindow | undefined => {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const startedAt: unknown = Reflect.get(value, "startedAt");
  const taken: unknown = Reflect.get(value, "taken");
  if (
    typeof startedAt === "number" &&
    Number.isFinite(startedAt) &&
    typeof taken === "number" &&
    Number.isInteger(taken) &&
    taken >= 0
  ) {
    return { startedAt, taken };
  }
  return undefined;
};

/** The connection id a socket's attachment names, if it is readable. */
const connectionIdOf = (socket: Cloudflare.WebSocket) =>
  socket.getAttachment(RoomConnection).pipe(
    Effect.map((attachment) => attachment.connectionId),
    Effect.option,
  );

export default class Room extends Cloudflare.DurableObject<Room>()(
  "Room",
  Effect.gen(function* () {
    const roomState = yield* Cloudflare.DurableObjectState;

    // Runs each time the object is constructed, a wake from hibernation
    // included, under the runtime's concurrency gate. Returning it unrun is
    // Alchemy's shape for a Durable Object.
    // @effect-diagnostics-next-line returnEffectInGen:off
    return Effect.gen(function* () {
      const sockets = new Map<string, Cloudflare.WebSocket>();
      // Reverse lookup from live WebSocket to its connection id so incoming
      // client messages skip `deserializeAttachment` + Schema decoding.
      const socketIds = new WeakMap<object, string>();
      const limiters = new Map<string, MessageLimiter>();
      const reactionWindows = new Map<string, LimitWindow>();
      const linkPreviewWindows: Record<LinkPreviewFetch, Map<string, LimitWindow>> = {
        page: new Map(),
        picture: new Map(),
      };
      const slackDownloads = noSlackDownloads();
      const slackReadsWindows = new Map<string, LimitWindow>();
      // Loaded once under the runtime's concurrency gate so concurrent
      // `admitEmailInvites` calls on wake never race on `storage.get`.
      let emailInviteWindow = decodeLimitWindow(yield* roomState.storage.get(emailInviteWindowKey));

      // `ping` is answered by the runtime itself, without waking the room.
      yield* roomState.setWebSocketAutoResponse(
        new WebSocketRequestResponsePair(livePing, livePong),
      );

      // Rebuild the state from the attachments and the stored notes,
      // stale-notes times and ended sessions. Storage values are decoded by `rebuildRoom`, not trusted.
      const stored = new Map<string, unknown>([
        ...(yield* roomState.storage.list({ prefix: memberKeyPrefix })),
        ...(yield* roomState.storage.list({ prefix: staleNotesKeyPrefix })),
        ...(yield* roomState.storage.list({ prefix: endedSessionKeyPrefix })),
      ]);
      const openSockets = yield* roomState.getWebSockets();
      const attachments: Array<RoomConnection | undefined> = [];
      for (const socket of openSockets) {
        const attachment = yield* socket.getAttachment(RoomConnection).pipe(Effect.option);
        attachments.push(Option.getOrUndefined(attachment));
      }
      const rebuilt = rebuildRoom(attachments, stored);
      const toClose = new Set(rebuilt.socketsToClose);
      for (const [index, socket] of openSockets.entries()) {
        const attachment = attachments[index];
        if (toClose.has(index) || attachment === undefined) {
          // Unreadable, or its note was lost: the app reconnects, which
          // reads everything again.
          yield* socket
            .close(liveCloseCodes.checkAgain, "check again")
            .pipe(Effect.catchDefect(() => Effect.void));
        } else {
          sockets.set(attachment.connectionId, socket);
          socketIds.set(socket.ws, attachment.connectionId);
        }
      }
      for (const key of rebuilt.staleKeys) {
        yield* roomState.storage.delete(key);
      }
      let state: RoomState = rebuilt.state;
      if (state.connections.size > 0) {
        // Only a room that was evicted and woke up again starts with open
        // connections, so this line is how to see hibernation work.
        yield* Effect.logDebug(`A room woke up with ${state.connections.size} open connections.`);
      }

      // When the room last looked for silent connections (see `sweep`).
      let sweptAt = yield* Clock.currentTimeMillis;
      let armedAt = yield* roomState.storage.getAlarm();

      /**
       * Sets the alarm for the next deadline, or deletes it when there is none,
       * skipping redundant storage writes when the alarm time has not changed.
       * Clamps deadlines already due to now (at least `1`) because workerd
       * rejects `setAlarm` times `<= 0`.
       */
      const armAlarm = (exact: boolean) =>
        Effect.gen(function* () {
          const alarmAt = nextAlarmAt(state, sweptAt);
          if (alarmAt === undefined) {
            if (armedAt !== null) {
              yield* roomState.storage.deleteAlarm();
              armedAt = null;
            }
          } else {
            const target = Math.max(alarmAt, yield* Clock.currentTimeMillis, 1);
            if (exact || armedAt === null || target !== armedAt) {
              yield* roomState.storage.setAlarm(target);
              armedAt = target;
            }
          }
        });

      /**
       * Makes `outcome` real: stores what changed (`stateWrites`), sends
       * the notices, closes the connections, and sets the alarm for the
       * next deadline when the state changed.
       */
      const applyOutcome = (outcome: RoomOutcome) =>
        Effect.gen(function* () {
          const before = state;
          state = outcome.state;
          const writes = stateWrites(before, state);
          for (const { key, value } of writes.put) {
            yield* roomState.storage.put(key, value);
          }
          for (const key of writes.delete) {
            yield* roomState.storage.delete(key);
          }
          for (const connection of writes.attachments) {
            yield* (
              sockets.get(connection.connectionId)?.setAttachment(RoomConnection, connection) ??
              Effect.void
            ).pipe(Effect.ignore);
          }
          // Most broadcasts share one notice object across all recipients;
          // encode each distinct notice reference once per outcome.
          let lastNotice: LiveNotice | undefined;
          let lastEncoded = "";
          let encodedCache: Map<LiveNotice, string> | undefined;
          for (const delivery of outcome.deliveries) {
            const socket = sockets.get(delivery.connectionId);
            if (socket !== undefined) {
              let encoded: string;
              if (delivery.notice === lastNotice) {
                encoded = lastEncoded;
              } else {
                const cached = encodedCache?.get(delivery.notice);
                if (cached !== undefined) {
                  encoded = cached;
                } else {
                  encoded = writeLiveNotice(delivery.notice);
                  if (lastNotice !== undefined) {
                    encodedCache ??= new Map([[lastNotice, lastEncoded]]);
                    encodedCache.set(delivery.notice, encoded);
                  }
                }
                lastNotice = delivery.notice;
                lastEncoded = encoded;
              }
              // A socket closing at this moment throws; it is gone either way.
              yield* socket.send(encoded).pipe(Effect.catchDefect(() => Effect.void));
            }
          }
          for (const closing of outcome.closings) {
            const socket = sockets.get(closing.connectionId);
            sockets.delete(closing.connectionId);
            limiters.delete(closing.connectionId);
            if (socket !== undefined) {
              socketIds.delete(socket.ws);
              yield* socket
                .close(closing.code, closing.reason)
                .pipe(Effect.catchDefect(() => Effect.void));
            }
          }
          if (state !== before) {
            yield* armAlarm(false);
          }
        });

      /** When each open socket last pinged, by connection id, as the runtime noted it. */
      const lastPings = Effect.gen(function* () {
        const pings = new Map<string, number>();
        for (const [connectionId, socket] of sockets) {
          const pingedAt = yield* roomState.getWebSocketAutoResponseTimestamp(socket.ws);
          if (pingedAt !== null) {
            pings.set(connectionId, pingedAt.getTime());
          }
        }
        return pings;
      });

      /**
       * Closes what is due now: connections past a deadline, and those
       * whose app stopped pinging (`expire`), so presence stops showing
       * a sleeping laptop as online.
       */
      const sweep = Effect.gen(function* () {
        const pings = yield* lastPings;
        const now = yield* Clock.currentTimeMillis;
        sweptAt = now;
        yield* applyOutcome(expire(state, pings, now));
      });

      // A wake from hibernation can come long after the last sweep.
      if (state.connections.size > 0 || state.staleNotes.size > 0 || state.endedSessions.size > 0) {
        yield* sweep;
      }

      const resolveConnectionId = (socket: Cloudflare.WebSocket) => {
        const known = socketIds.get(socket.ws);
        return known !== undefined ? Effect.succeed(Option.some(known)) : connectionIdOf(socket);
      };

      /** The connection closed by itself: forget it. */
      const forget = (socket: Cloudflare.WebSocket) =>
        Effect.gen(function* () {
          const connectionId = yield* resolveConnectionId(socket);
          socketIds.delete(socket.ws);
          if (Option.isSome(connectionId)) {
            sockets.delete(connectionId.value);
            limiters.delete(connectionId.value);
            yield* applyOutcome(
              disconnect(state, connectionId.value, yield* Clock.currentTimeMillis),
            );
          }
        });

      return {
        /** The upgrade the Worker forwards, with the connecting person's note. */
        fetch: Effect.gen(function* () {
          const request = yield* HttpServerRequest;
          const connectRequest = decodeConnectRequest(request.headers[connectionHeader] ?? "");
          if (Option.isNone(connectRequest)) {
            return HttpServerResponse.text("Bad request", { status: 400 });
          }
          const { note, sessionId, sessionExpiresAt, client } = connectRequest.value;
          // Sweep before connecting only when a sweep is overdue or this person
          // is at `maxConnectionsPerPerson` so silent sockets make room first
          // without turning reconnect storms into O(N^2) sweeps.
          const atLimit = () => {
            let userConnections = 0;
            for (const existing of state.connections.values()) {
              if (existing.userId === note.userId) {
                userConnections += 1;
              }
            }
            return userConnections >= maxConnectionsPerPerson;
          };
          const beforeUpgrade = yield* Clock.currentTimeMillis;
          if (
            atLimit() ||
            (state.connections.size > 0 && beforeUpgrade - sweptAt >= sweepIntervalMilliseconds)
          ) {
            yield* sweep;
          }
          const [response, socket] = yield* Cloudflare.upgrade();
          // Still at the limit after the sweep: `connect` needs the silent ones.
          const pings = atLimit() ? yield* lastPings : undefined;
          // Read only now, after the waits above: a guest end date or a
          // session expiry that passed during them refuses the connection.
          const now = yield* Clock.currentTimeMillis;
          const connection: RoomConnection = {
            connectionId: crypto.randomUUID(),
            userId: note.userId,
            sessionId,
            sessionExpiresAt,
            connectedAt: now,
            checkedAt: now,
            viewing: null,
            presence: "online",
            client,
          };
          sockets.set(connection.connectionId, socket);
          socketIds.set(socket.ws, connection.connectionId);
          yield* applyOutcome(connect(state, { connection, member: note }, now, pings));
          return response;
        }),

        /** A command from the Worker after a write. */
        tell: (command: RoomCommand) =>
          Effect.gen(function* () {
            yield* applyOutcome(applyCommand(state, command, yield* Clock.currentTimeMillis));
          }),

        /** Who is online now, for a message's `<!here>`; it changes nothing. */
        onlineUsers: () =>
          Effect.gen(function* () {
            return onlineUserIds(state, yield* Clock.currentTimeMillis);
          }),

        /**
         * Whether one more reaction request of `userId` is within their
         * limit (`windowLimits.ts`); counts it. Asked by the Worker
         * before the write, with a user id read from the session.
         */
        admitReaction: (userId: string) =>
          Effect.gen(function* () {
            return admitOf(reactionWindows, userId, yield* Clock.currentTimeMillis, reactionLimit);
          }),

        /**
         * Whether one more link preview fetch of `kind` for `userId` is
         * within their limit (`windowLimits.ts`); counts it. Asked by the
         * Worker before a page read (the message's author, read from our
         * rows) or a picture's fetch the cache missed (the reader, from
         * the session).
         */
        admitLinkPreview: (userId: string, kind: LinkPreviewFetch) =>
          Effect.gen(function* () {
            return admitOf(
              linkPreviewWindows[kind],
              userId,
              yield* Clock.currentTimeMillis,
              linkPreviewLimits[kind],
            );
          }),

        /**
         * Whether one more download of a Slack file may start for the
         * lease's person (`slackDownloadLimits.ts`); counts it, and holds
         * the lease when it may. Asked by the Worker before reading Slack,
         * with a user id read from the session.
         */
        admitSlackDownload: (lease: SlackDownloadLease) =>
          Effect.gen(function* () {
            return admitSlackDownloadOf(slackDownloads, lease, yield* Clock.currentTimeMillis);
          }),

        /**
         * Whether one more ask of reads from Slack of `userId` is within
         * their limit (`windowLimits.ts`); counts it. Asked by the Worker
         * before anything is read, with a user id read from the session.
         */
        admitSlackReads: (userId: string) =>
          Effect.gen(function* () {
            return admitOf(
              slackReadsWindows,
              userId,
              yield* Clock.currentTimeMillis,
              slackReadsLimit,
            );
          }),

        /**
         * Whether `count` email invite sends fit within this workspace's
         * fixed 1-hour window (`emailInviteLimit` in `windowLimits.ts`),
         * persisted in Durable Object storage so hibernation never resets it.
         */
        admitEmailInvites: (count: number) =>
          Effect.gen(function* () {
            const before = emailInviteWindow;
            const admitted = admitCountInWindow(
              before,
              yield* Clock.currentTimeMillis,
              emailInviteLimit,
              count,
            );
            emailInviteWindow = admitted.window;
            if (admitted.window !== before) {
              if (admitted.window === undefined) {
                yield* roomState.storage.delete(emailInviteWindowKey);
              } else {
                yield* roomState.storage.put(emailInviteWindowKey, admitted.window);
              }
            }
            return admitted.allowed;
          }),

        /** Ends a download's lease: its stream ended or was cancelled. */
        releaseSlackDownload: (lease: SlackDownloadLease) =>
          Effect.sync(() => releaseSlackDownloadOf(slackDownloads, lease)),

        /** The check route's fresh note for one person and session. */
        check: (input: RoomCheck) =>
          Effect.gen(function* () {
            yield* applyOutcome(check(state, input, yield* Clock.currentTimeMillis));
          }),

        /** A deadline came, or it is time to look for silent connections. */
        alarm: () =>
          Effect.gen(function* () {
            // The alarm that just fired is spent.
            armedAt = null;
            yield* sweep;
            // Always, even when nothing changed: the alarm that just fired
            // is spent, and the next sweep needs one.
            yield* armAlarm(true);
          }),

        webSocketMessage: Effect.fn(function* (
          socket: Cloudflare.WebSocket,
          message: string | ArrayBuffer,
        ) {
          const now = yield* Clock.currentTimeMillis;
          const connectionId = yield* resolveConnectionId(socket);
          if (Option.isNone(connectionId) || !state.connections.has(connectionId.value)) {
            // A connection the room already closed or cannot read.
            yield* socket
              .close(liveCloseCodes.checkAgain, "check again")
              .pipe(Effect.catchDefect(() => Effect.void));
            return;
          }
          const id = connectionId.value;
          const read = readClientMessage(limiters.get(id), message, now);
          limiters.set(id, read.limiter);
          if (read.verdict.kind === "close") {
            yield* applyOutcome(closeConnection(state, policyClosing(id), now));
          } else if (read.verdict.kind === "receive") {
            yield* applyOutcome(
              receive(
                state,
                {
                  connectionId: id,
                  message: read.verdict.message,
                  typingAllowed: read.verdict.typingAllowed,
                },
                now,
              ),
            );
          }
        }),

        webSocketClose: Effect.fn(function* (
          socket: Cloudflare.WebSocket,
          code: number,
          reason: string,
        ) {
          yield* forget(socket);
          // Complete the closing handshake the client started.
          yield* socket
            .close(echoableCloseCode(code), reason)
            .pipe(Effect.catchDefect(() => Effect.void));
        }),

        webSocketError: Effect.fn(function* (socket: Cloudflare.WebSocket) {
          // The runtime closes the socket after this handler.
          yield* forget(socket);
        }),
      };
    });
  }),
) {}
