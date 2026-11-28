import {
  type LiveChannelMessage,
  type LiveClientMessage,
  type LiveNotice,
  type LiveTypingNotice,
  type LiveView,
  liveAwayAfterSeconds,
  livePing,
  liveSocketUrl,
  liveTypingExpirySeconds,
  liveTypingRepeatSeconds,
  NotSignedIn,
  readLiveNotice,
  WorkspaceNotFound,
  writeLiveClientMessage,
} from "@zeke/shared";
import {
  Clock,
  Context,
  Effect,
  Fiber,
  FiberHandle,
  FiberMap,
  Layer,
  Predicate,
  Queue,
  Random,
  Ref,
  Result,
  Semaphore,
} from "effect";
import { Accounts } from "../accounts/Accounts.ts";
import { describeFailure } from "../accounts/accountSessions.ts";
import type { ChannelKey } from "../channels/channelLists.ts";
import { Channels } from "../channels/Channels.ts";
import { Members } from "../members/Members.ts";
import { Messages } from "../messages/Messages.ts";
import { ServerApi } from "../ServerApi.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";
import {
  type CloseReaction,
  connectionDown,
  connectionKey,
  type ConnectionStatus,
  heartbeatMillis,
  checkDelayMillis,
  type LiveConnection,
  liveForView,
  newConnection,
  openWithinMillis,
  pauseBeforeReconnect,
  pongWithinMillis,
  presenceFromHello,
  reactionToClose,
  reconnectingAfterMillis,
  stableAfterMillis,
  startTyping,
  stopTyping,
  viewingSettleMillis,
  type WantedConnection,
  wantedConnections,
  withoutExpired,
  withoutTypersWhoPosted,
  withPresence,
} from "./liveLists.ts";
import { LiveSocket, type LiveSocketConnection } from "./LiveSocket.ts";

/**
 * The live connections: one WebSocket per signed-in account per workspace
 * in the rail, to that workspace's room (see `liveLists.ts` for the rules,
 * and `packages/shared/src/Live.ts` for what travels on them). It follows
 * the workspaces (`Workspaces.follow`) to know which connections to hold,
 * and the channel on screen (`Channels.follow`) for `Viewing` and typing.
 * It acts on what the room says through the other services, none of which
 * depends on it:
 *
 * - `ChannelMessage` → `Messages.channelAdvanced`, which fetches what is
 *   new in the channel on screen.
 * - `ChannelsChanged` → `Channels.refresh`; `MembersChanged` →
 *   `Members.refreshQuietly`, `Channels.refreshPeople`, and
 *   `Workspaces.reload` (the person's own role may be what changed). Only
 *   for the selected workspace; others load again when selected. A burst
 *   of notices starts at most one more load of each (`coalesced`).
 * - `Hello`, `Presence` and `Typing` are kept here, for the window.
 *
 * A notice is only a hint: every reconnect reloads what is on screen, and
 * the window still reloads when it gets focus, so a lost notice heals.
 *
 * Each connection is one fiber (`runConnection`) that opens a socket,
 * reads it until it ends, and decides what to do next. Calls into the
 * other services run in fibers of their own (`runApart`), so stopping a
 * connection never stops another service's work halfway. Every update a
 * connection's fiber makes names its `generation`, so a fiber that is being
 * stopped cannot touch the connection that replaced it.
 *
 * Nothing here logs a token, an id, a notice or a message: every log line
 * is a fixed sentence, with at most a failure's name.
 */

/** Hears about every change, to pass it on to the window. */
export class LiveListener extends Context.Service<
  LiveListener,
  { changed(view: LiveView): Effect.Effect<void> }
>()("@zeke/desktop/LiveListener") {}

export interface LiveSettings {
  /** From `serverAddress.ts`; `undefined` when this run has no server, and opens nothing. */
  readonly serverAddress: string | undefined;
}

/** A connection as `Live` keeps it, with the number of the fiber that runs it. */
interface RunningConnection extends LiveConnection {
  readonly generation: number;
}

interface LiveState {
  readonly connections: ReadonlyMap<string, RunningConnection>;
  /** The number of the last connection fiber started, to number the next one. */
  readonly lastGeneration: number;
  /** Tokens the server refused, not used again until the window's refresh. */
  readonly refusedTokens: ReadonlySet<string>;
  /** The connections that were open at least once this run: opening one again is a reconnect. */
  readonly everOpened: ReadonlySet<string>;
  /** Whether the person has not used the app for `liveAwayAfterSeconds`. */
  readonly away: boolean;
}

/** How the open part of a connection ended. */
type OpenEnd =
  | { readonly kind: "closed"; readonly code: number }
  | { readonly kind: "lost" }
  | { readonly kind: "refused" }
  | { readonly kind: "access-ended" };

/** How one try went: the socket never opened, or it opened and ended after `upMillis`. */
type TryOutcome =
  | { readonly kind: "not-opened" }
  | { readonly kind: "ended"; readonly end: OpenEnd; readonly upMillis: number };

const reactionToEnd = (end: OpenEnd): CloseReaction => {
  if (end.kind === "closed") {
    return reactionToClose(end.code);
  }
  if (end.kind === "refused") {
    return "session-ended";
  }
  if (end.kind === "access-ended") {
    return "access-ended";
  }
  return "reconnect-later";
};

/** Sends `message` on `socket`. One the shared Schema refuses is a bug: it is logged, not sent. */
const sendOn = (socket: LiveSocketConnection, message: LiveClientMessage) =>
  Effect.try({
    try: () => writeLiveClientMessage(message),
    catch: () => "not encoded" as const,
  }).pipe(
    Effect.flatMap((text) => socket.send(text)),
    Effect.catch(() => Effect.logWarning("A live message could not be encoded; nothing was sent.")),
  );

/**
 * Sends `ping` every `heartbeatMillis`, and ends as `lost` when nothing
 * arrives within `pongWithinMillis` after it. A sleeping laptop or a
 * dead network closes nothing, and a close the server starts can reach
 * the app late, so this is how the app notices.
 */
const heartbeat = (socket: LiveSocketConnection, heard: Ref.Ref<number>): Effect.Effect<OpenEnd> =>
  Effect.gen(function* () {
    for (;;) {
      yield* Effect.sleep(heartbeatMillis);
      const pingedAt = yield* Clock.currentTimeMillis;
      yield* socket.send(livePing);
      yield* Effect.sleep(pongWithinMillis);
      if ((yield* Ref.get(heard)) < pingedAt) {
        return { kind: "lost" } as const;
      }
    }
  });

/**
 * The shortest time between two `typing: true` of different channels, or
 * after a `typing: false`: someone who empties and refills the box quickly
 * must not exceed the room's message limit.
 */
const typingRestartMillis = 1000;

const isSameChannel = (left: ChannelKey, right: ChannelKey) =>
  left.accountId === right.accountId &&
  left.workspaceId === right.workspaceId &&
  left.channelId === right.channelId;

const withoutKey = <V>(map: ReadonlyMap<string, V>, key: string): ReadonlyMap<string, V> => {
  const next = new Map(map);
  next.delete(key);
  return next;
};

const makeLive = ({ serverAddress }: LiveSettings) =>
  Effect.gen(function* () {
    const accounts = yield* Accounts;
    const workspaces = yield* Workspaces;
    const channels = yield* Channels;
    const members = yield* Members;
    const messages = yield* Messages;
    const server = yield* ServerApi;
    const liveSocket = yield* LiveSocket;
    const listener = yield* LiveListener;
    // Connections, timers and the work they start run in the layer's scope.
    const scope = yield* Effect.scope;

    const state = yield* Ref.make<LiveState>({
      connections: new Map(),
      lastGeneration: 0,
      refusedTokens: new Set(),
      everOpened: new Set(),
      away: false,
    });
    /** The open sockets, by connection key. */
    const sockets = yield* Ref.make<ReadonlyMap<string, LiveSocketConnection>>(new Map());
    /** The channel each open socket last told the room it views. */
    const viewingSent = yield* Ref.make<ReadonlyMap<string, string | null>>(new Map());
    /** Where this app last said the person is typing, and when it last said `true`. */
    const typingOut = yield* Ref.make<{
      readonly key: ChannelKey | undefined;
      readonly lastTrueAt: number;
    }>({ key: undefined, lastTrueAt: Number.NEGATIVE_INFINITY });
    /** The reloads running, and whether one more was asked for meanwhile. */
    const reloads = yield* Ref.make<ReadonlyMap<string, "running" | "again">>(new Map());

    const connectionFibers = yield* FiberMap.make<string>();
    const downTimers = yield* FiberMap.make<string>();
    const typingTimers = yield* FiberMap.make<string>();
    const awayTimer = yield* FiberHandle.make();
    const viewingTimer = yield* FiberHandle.make();
    // Connections are started and stopped one change at a time.
    const reconcileLock = yield* Semaphore.make(1);
    // Views are sent one at a time, so the window never gets an older one last.
    const publishLock = yield* Semaphore.make(1);
    const lastPublished = yield* Ref.make("");

    const view: Effect.Effect<LiveView> = Effect.gen(function* () {
      const workspacesView = yield* workspaces.view;
      const selected = workspacesView.selected;
      if (selected === null) {
        return { _tag: "LiveView", workspace: null };
      }
      const role = workspacesView.accounts
        .find((list) => list.accountId === selected.accountId)
        ?.workspaces.find((workspace) => workspace.id === selected.workspaceId)?.role;
      const onScreen = yield* channels.onScreen;
      const connection = (yield* Ref.get(state)).connections.get(
        connectionKey(selected.accountId, selected.workspaceId),
      );
      return {
        _tag: "LiveView",
        workspace: liveForView(connection, {
          isGuest: role === "guest",
          channelOnScreen:
            onScreen !== undefined &&
            onScreen.accountId === selected.accountId &&
            onScreen.workspaceId === selected.workspaceId
              ? onScreen.channelId
              : undefined,
        }),
      };
    });

    /**
     * Tells the window, when the view changed. Most changes are about
     * workspaces not on screen, so the same view is not sent again.
     */
    const publish = Effect.gen(function* () {
      const current = yield* view;
      const text = JSON.stringify(current);
      const changed = yield* Ref.modify(lastPublished, (last) => [last !== text, text] as const);
      if (changed) {
        yield* listener.changed(current);
      }
    }).pipe(Semaphore.withPermit(publishLock));

    /**
     * Changes the connection `running` runs, while it is still the same
     * fiber's, and tells the window.
     */
    const updateConnection = (
      running: RunningConnection,
      update: (connection: RunningConnection) => RunningConnection,
    ) =>
      Ref.update(state, (current) => {
        const connection = current.connections.get(running.key);
        if (connection?.generation !== running.generation) {
          return current;
        }
        return {
          ...current,
          connections: new Map(current.connections).set(running.key, update(connection)),
        };
      }).pipe(Effect.andThen(publish));

    /**
     * Runs `effect`, another service's work, in a fiber of its own and waits
     * for it: when the connection that waits is stopped, the work still
     * finishes.
     */
    const runApart = <A>(effect: Effect.Effect<A>) =>
      Effect.forkIn(effect, scope).pipe(Effect.flatMap(Fiber.join));

    /**
     * Runs `work` in the background, unless it runs already under `name`;
     * then it runs once more after it, however many times it was asked
     * meanwhile. A burst of notices starts at most two loads.
     */
    const coalesced = (name: string, work: Effect.Effect<void>) =>
      Effect.gen(function* () {
        const start = yield* Ref.modify(reloads, (current) =>
          current.has(name)
            ? ([false, new Map(current).set(name, "again")] as const)
            : ([true, new Map(current).set(name, "running")] as const),
        );
        if (!start) {
          return;
        }
        const loop = Effect.gen(function* () {
          for (;;) {
            yield* work;
            const again = yield* Ref.modify(reloads, (current) =>
              current.get(name) === "again"
                ? ([true, new Map(current).set(name, "running")] as const)
                : ([false, withoutKey(current, name)] as const),
            );
            if (!again) {
              return;
            }
          }
        });
        yield* Effect.forkIn(loop, scope);
      });

    /** Whether `connection` is for the workspace on screen. */
    const isSelected = (connection: WantedConnection) =>
      workspaces.view.pipe(
        Effect.map(
          ({ selected }) =>
            selected?.accountId === connection.accountId &&
            selected.workspaceId === connection.workspaceId,
        ),
      );

    const reloadChannels = coalesced("channels", channels.refresh);
    const reloadPeople = coalesced(
      "members",
      Effect.all([members.refreshQuietly, channels.refreshPeople], { discard: true }),
    );
    const reloadMessages = coalesced("messages", messages.refresh);

    const sendToEveryOpen = (message: LiveClientMessage) =>
      Effect.gen(function* () {
        for (const socket of (yield* Ref.get(sockets)).values()) {
          yield* sendOn(socket, message);
        }
      });

    /**
     * Marks the connection down with `status`, and starts the grace after
     * which the window says "Reconnecting…", unless it runs already.
     */
    const markDown = (running: RunningConnection, status: Exclude<ConnectionStatus, "open">) =>
      Effect.gen(function* () {
        yield* updateConnection(running, (connection) => connectionDown(connection, status));
        // The grace belongs to the key, not the fiber: a connection
        // restarted meanwhile is still down.
        yield* FiberMap.run(
          downTimers,
          running.key,
          Effect.sleep(reconnectingAfterMillis).pipe(
            Effect.andThen(
              Ref.update(state, (current) => {
                const connection = current.connections.get(running.key);
                if (connection === undefined || connection.status === "open") {
                  return current;
                }
                return {
                  ...current,
                  connections: new Map(current.connections).set(running.key, {
                    ...connection,
                    downForLong: true,
                  }),
                };
              }),
            ),
            Effect.andThen(publish),
          ),
          { onlyIfMissing: true },
        );
      });

    /** The public channel the person views without having joined it, if any, and where. */
    const viewingWanted = Effect.gen(function* () {
      const shown = (yield* channels.view).workspace;
      const viewed = shown?.viewedChannel ?? null;
      if (shown === null || viewed === null || viewed.id !== shown.selectedChannelId) {
        return undefined;
      }
      return { key: connectionKey(shown.accountId, shown.workspaceId), channelId: viewed.id };
    });

    /**
     * Tells each open connection's room which channel the person views
     * without having joined it (`null` for none), when that changed since
     * it last said. Only such a channel needs it: the room already sends
     * the notices of the channels the person is in.
     */
    const syncViewing = Effect.gen(function* () {
      const wanted = yield* viewingWanted;
      for (const [key, socket] of yield* Ref.get(sockets)) {
        const channelId = wanted?.key === key ? wanted.channelId : null;
        if (((yield* Ref.get(viewingSent)).get(key) ?? null) !== channelId) {
          yield* sendOn(socket, { _tag: "Viewing", channelId });
          yield* Ref.update(viewingSent, (current) => new Map(current).set(key, channelId));
        }
      }
    });

    /** Says `typing: false` where this app last said `true`, if it did. */
    const stopTypingOut = Effect.gen(function* () {
      const out = yield* Ref.get(typingOut);
      if (out.key === undefined) {
        return;
      }
      const { key } = out;
      yield* Ref.set(typingOut, { ...out, key: undefined });
      const socket = (yield* Ref.get(sockets)).get(connectionKey(key.accountId, key.workspaceId));
      if (socket !== undefined) {
        yield* sendOn(socket, { _tag: "Typing", channelId: key.channelId, typing: false });
      }
    });

    /**
     * The newest message the app holds in `channelId` of `connection`'s
     * workspace, when that is the channel on screen; Infinity otherwise.
     */
    const newestLoadedIn = (connection: WantedConnection, channelId: string) =>
      messages.view.pipe(
        Effect.map(({ channel }) =>
          channel !== null &&
          channel.accountId === connection.accountId &&
          channel.workspaceId === connection.workspaceId &&
          channel.channelId === channelId
            ? (channel.messages.at(-1)?.sequence ?? 0)
            : Number.POSITIVE_INFINITY,
        ),
      );

    /** Ends the typing of whoever posted in `channelId` since they started, now that it landed. */
    const endTypingOfPosters = (running: RunningConnection, channelId: string) =>
      Effect.gen(function* () {
        const { channel } = yield* messages.view;
        if (
          channel === null ||
          channel.accountId !== running.accountId ||
          channel.workspaceId !== running.workspaceId ||
          channel.channelId !== channelId
        ) {
          return;
        }
        yield* updateConnection(running, (connection) => ({
          ...connection,
          typing: withoutTypersWhoPosted(connection.typing, channelId, channel.messages),
        }));
      });

    const typingNotice = (running: RunningConnection, notice: LiveTypingNotice) =>
      Effect.gen(function* () {
        if (notice.userId === running.accountId) {
          // The person typing on another of their computers.
          return;
        }
        const timerKey = `${running.key} ${notice.channelId} ${notice.userId}`;
        if (!notice.typing) {
          yield* updateConnection(running, (connection) => ({
            ...connection,
            typing: stopTyping(connection.typing, notice.channelId, notice.userId),
          }));
          yield* FiberMap.remove(typingTimers, timerKey);
          return;
        }
        const now = yield* Clock.currentTimeMillis;
        const since = yield* newestLoadedIn(running, notice.channelId);
        yield* updateConnection(running, (connection) => ({
          ...connection,
          typing: startTyping(connection.typing, notice.channelId, notice.userId, now, since),
        }));
        // Each new `typing: true` replaces the timer, so it ends after the last one.
        yield* FiberMap.run(
          typingTimers,
          timerKey,
          Effect.sleep(liveTypingExpirySeconds * 1000).pipe(
            Effect.andThen(Clock.currentTimeMillis),
            Effect.flatMap((at) =>
              updateConnection(running, (connection) => ({
                ...connection,
                typing: withoutExpired(connection.typing, at),
              })),
            ),
          ),
        );
      });

    const channelMessage = (running: RunningConnection, notice: LiveChannelMessage) => {
      const key = {
        accountId: running.accountId,
        workspaceId: running.workspaceId,
        channelId: notice.channelId,
      };
      // In the background, so the socket keeps being read meanwhile.
      // `Messages` ignores a channel that is not on screen.
      return Effect.forkIn(
        messages
          .channelAdvanced(key, notice.sequence)
          .pipe(Effect.andThen(endTypingOfPosters(running, notice.channelId))),
        scope,
      ).pipe(Effect.asVoid);
    };

    const handleNotice = (running: RunningConnection, notice: LiveNotice) =>
      Effect.gen(function* () {
        if (Predicate.isTagged(notice, "Hello")) {
          yield* updateConnection(running, (connection) => ({
            ...connection,
            presence: presenceFromHello(notice),
          }));
          return;
        }
        if (Predicate.isTagged(notice, "Presence")) {
          yield* updateConnection(running, (connection) => ({
            ...connection,
            presence: withPresence(
              connection.presence ?? new Map(),
              notice.userId,
              notice.presence,
            ),
          }));
          return;
        }
        if (Predicate.isTagged(notice, "Typing")) {
          yield* typingNotice(running, notice);
          return;
        }
        if (Predicate.isTagged(notice, "ChannelMessage")) {
          yield* channelMessage(running, notice);
          return;
        }
        if (Predicate.isTagged(notice, "ChannelsChanged")) {
          if (yield* isSelected(running)) {
            yield* reloadChannels;
          }
          return;
        }
        if (Predicate.isTagged(notice, "MembersChanged")) {
          yield* coalesced(`workspaces ${running.accountId}`, workspaces.reload(running.accountId));
          if (yield* isSelected(running)) {
            yield* reloadPeople;
          }
        }
      });

    /** Reads the socket until it closes, keeping `heard` at the time anything last arrived. */
    const readSocket = (
      running: RunningConnection,
      socket: LiveSocketConnection,
      heard: Ref.Ref<number>,
    ): Effect.Effect<OpenEnd> =>
      Effect.gen(function* () {
        for (;;) {
          const event = yield* Queue.take(socket.events);
          if (event.kind === "closed") {
            return { kind: "closed", code: event.code } as const;
          }
          if (event.kind === "message") {
            yield* Ref.set(heard, yield* Clock.currentTimeMillis);
            // `pong`, and kinds this version does not know, read as nothing.
            const notice = readLiveNotice(event.text);
            if (notice !== undefined) {
              yield* handleNotice(running, notice);
            }
          }
        }
      });

    /**
     * Calls the check route every `checkDelayMillis` (the room closes a
     * connection not checked for `liveCheckDeadlineSeconds`). Ends when the
     * answer says the session or the person's access ended.
     */
    const checkRegularly = (running: RunningConnection): Effect.Effect<OpenEnd> =>
      Effect.gen(function* () {
        for (;;) {
          yield* Effect.sleep(checkDelayMillis(yield* Random.next));
          const answer = yield* server
            .checkLive(running.token, running.workspaceId)
            .pipe(Effect.result);
          if (Result.isSuccess(answer)) {
            continue;
          }
          const failure = answer.failure;
          yield* Effect.logWarning(
            `Checking a live connection failed: ${describeFailure(failure)}`,
          );
          if (failure instanceof NotSignedIn) {
            return { kind: "refused" } as const;
          }
          if (failure instanceof WorkspaceNotFound) {
            return { kind: "access-ended" } as const;
          }
        }
      });

    /**
     * What to do now that `running`'s socket is open: keep it where the
     * other parts can send on it, tell the room what the person is doing,
     * and after a reconnect, reload what is on screen, since notices were
     * missed meanwhile.
     */
    const opened = (running: RunningConnection, socket: LiveSocketConnection) =>
      Effect.gen(function* () {
        const { key } = running;
        yield* Effect.acquireRelease(
          Ref.update(sockets, (current) => new Map(current).set(key, socket)),
          () =>
            Effect.all(
              [
                Ref.update(sockets, (current) =>
                  current.get(key) === socket ? withoutKey(current, key) : current,
                ),
                Ref.update(viewingSent, (current) => withoutKey(current, key)),
              ],
              { discard: true },
            ),
        );
        yield* FiberMap.remove(downTimers, key);
        const reconnected = yield* Ref.modify(
          state,
          (current) =>
            [
              current.everOpened.has(key),
              { ...current, everOpened: new Set(current.everOpened).add(key) },
            ] as const,
        );
        yield* updateConnection(running, (connection) => ({
          ...connection,
          status: "open",
          downForLong: false,
        }));
        // A new connection counts as online.
        if ((yield* Ref.get(state)).away) {
          yield* sendOn(socket, { _tag: "Away" });
        }
        yield* syncViewing;
        if (reconnected && (yield* isSelected(running))) {
          yield* reloadChannels;
          yield* reloadPeople;
          yield* reloadMessages;
        }
      });

    /** One try: opens a socket, and reads it until it ends. Its scope closes the socket. */
    const tryOnce = (running: RunningConnection, address: string): Effect.Effect<TryOutcome> =>
      Effect.scoped(
        Effect.gen(function* () {
          const socket = yield* liveSocket.open(
            liveSocketUrl(address, running.workspaceId),
            running.token,
          );
          const first = yield* Queue.take(socket.events).pipe(
            Effect.timeoutOrElse({
              duration: openWithinMillis,
              orElse: () => Effect.undefined,
            }),
          );
          if (first?.kind !== "open") {
            return { kind: "not-opened" } as const;
          }
          const openedAt = yield* Clock.currentTimeMillis;
          yield* opened(running, socket);
          const heard = yield* Ref.make(openedAt);
          const end = yield* Effect.raceAll([
            readSocket(running, socket, heard),
            heartbeat(socket, heard),
            checkRegularly(running),
          ]);
          const upMillis = (yield* Clock.currentTimeMillis) - openedAt;
          return { kind: "ended", end, upMillis } as const;
        }),
      );

    /**
     * Why a socket did not open. A WebSocket's error says nothing about the
     * server's answer to the handshake, so the check route is asked: it
     * answers with the usual statuses, in the same order of checks.
     */
    const whyNotOpened = (running: RunningConnection) =>
      Effect.gen(function* () {
        const answer = yield* server
          .checkLive(running.token, running.workspaceId)
          .pipe(Effect.result);
        if (Result.isSuccess(answer)) {
          yield* Effect.logWarning("A live connection did not open, though its check worked.");
          return "reconnect-later" as const;
        }
        const failure = answer.failure;
        yield* Effect.logWarning(
          `A live connection did not open; its check failed: ${describeFailure(failure)}`,
        );
        if (failure instanceof NotSignedIn) {
          return "session-ended" as const;
        }
        if (failure instanceof WorkspaceNotFound) {
          return "access-ended" as const;
        }
        return "reconnect-later" as const;
      });

    /**
     * The server refused `running`'s token: it is not used again by itself,
     * and `Accounts` checks it again (see `liveLists.ts`).
     */
    const refuse = (running: RunningConnection) =>
      Effect.gen(function* () {
        yield* Effect.logWarning("The server refused a live connection's session.");
        yield* Ref.update(state, (current) => ({
          ...current,
          refusedTokens: new Set(current.refusedTokens).add(running.token),
        }));
        yield* markDown(running, "stopped");
        yield* Effect.forkIn(accounts.checkAccounts, scope);
      });

    /**
     * The room said the person's access ended. Loads the workspaces again to
     * be sure, and answers whether the connection is still wanted after it.
     * For the workspace on screen the channels are loaded first, so an
     * answer that it is gone shows "You are no longer in …".
     */
    const stillWanted = (running: RunningConnection) =>
      Effect.gen(function* () {
        yield* Effect.logInfo("The room said a workspace is no longer reachable; checking.");
        if (yield* isSelected(running)) {
          yield* runApart(channels.refresh);
        }
        yield* runApart(workspaces.reload(running.accountId));
        const wanted = wantedConnections(
          yield* workspaces.view,
          yield* accounts.signedInSessions,
          (yield* Ref.get(state)).refusedTokens,
        );
        return wanted.some(
          (connection) => connection.key === running.key && connection.token === running.token,
        );
      });

    /** The fiber of one connection: tries, and decides after each how long to wait. */
    const runConnection = (running: RunningConnection, address: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        // Failed tries in a row, for the pause.
        let attempt = 0;
        for (;;) {
          yield* markDown(running, "opening");
          const outcome = yield* tryOnce(running, address);
          let reaction: CloseReaction;
          if (outcome.kind === "not-opened") {
            reaction = yield* whyNotOpened(running);
          } else {
            if (outcome.upMillis >= stableAfterMillis) {
              attempt = 0;
            }
            reaction = reactionToEnd(outcome.end);
          }
          if (reaction === "session-ended") {
            yield* refuse(running);
            return;
          }
          if (reaction === "access-ended") {
            yield* markDown(running, "stopped");
            if (!(yield* stillWanted(running))) {
              return;
            }
            reaction = "reconnect-later";
          }
          const pause = pauseBeforeReconnect(reaction, attempt, yield* Random.next);
          attempt += 1;
          yield* markDown(running, "waiting");
          yield* Effect.sleep(pause);
        }
      });

    /**
     * Starts the fiber of `wanted` as a new generation, in place of any
     * fiber of the same key; `previous` keeps the window's
     * "Reconnecting…" as it was.
     */
    const startConnection = (
      { key, accountId, workspaceId, token }: WantedConnection,
      address: string,
      previous: LiveConnection | undefined,
    ) =>
      Effect.gen(function* () {
        const wanted = { key, accountId, workspaceId, token };
        const running = yield* Ref.modify(state, (current) => {
          const generation = current.lastGeneration + 1;
          const connection: RunningConnection = {
            ...newConnection(wanted),
            downForLong: previous?.downForLong ?? false,
            generation,
          };
          return [
            connection,
            {
              ...current,
              lastGeneration: generation,
              connections: new Map(current.connections).set(wanted.key, connection),
            },
          ] as const;
        });
        // Started on its own, so the change that asked for it is not held up.
        yield* FiberMap.run(connectionFibers, wanted.key, runConnection(running, address), {
          startImmediately: false,
        });
      });

    /**
     * Brings the connections in line with the workspaces of the signed-in
     * accounts: stops those no longer wanted (or wanted with another
     * token) and starts the missing ones. It never waits for the server.
     */
    const reconcile = Effect.gen(function* () {
      if (serverAddress === undefined) {
        return;
      }
      const current = yield* Ref.get(state);
      const wanted = wantedConnections(
        yield* workspaces.view,
        yield* accounts.signedInSessions,
        current.refusedTokens,
      );
      for (const [key, connection] of current.connections) {
        if (!wanted.some((entry) => entry.key === key && entry.token === connection.token)) {
          yield* Ref.update(state, (latest) => ({
            ...latest,
            connections: withoutKey(latest.connections, key),
          }));
          // Not waited for: this runs inside another service's change.
          yield* Effect.forkIn(
            Effect.all([FiberMap.remove(connectionFibers, key), FiberMap.remove(downTimers, key)], {
              discard: true,
            }),
            scope,
          );
        }
      }
      for (const entry of wanted) {
        if (!(yield* Ref.get(state)).connections.has(entry.key)) {
          yield* startConnection(entry, serverAddress, undefined);
        }
      }
      yield* publish;
    }).pipe(Semaphore.withPermit(reconcileLock));

    const refresh = Effect.gen(function* () {
      // The window got focus: the person is back. A refused token may be
      // tried again, and a connection waiting out its pause tries now.
      yield* Ref.update(state, (current) => ({ ...current, refusedTokens: new Set<string>() }));
      if (serverAddress !== undefined) {
        yield* Effect.gen(function* () {
          for (const connection of (yield* Ref.get(state)).connections.values()) {
            if (connection.status === "waiting" || connection.status === "stopped") {
              yield* startConnection(connection, serverAddress, connection);
            }
          }
        }).pipe(Semaphore.withPermit(reconcileLock));
      }
      yield* reconcile;
    });

    const goAway = Effect.gen(function* () {
      const changed = yield* Ref.modify(
        state,
        (current) => [!current.away, { ...current, away: true }] as const,
      );
      if (changed) {
        yield* sendToEveryOpen({ _tag: "Away" });
      }
    });

    const restartAwayTimer = FiberHandle.run(
      awayTimer,
      Effect.sleep(liveAwayAfterSeconds * 1000).pipe(Effect.andThen(goAway)),
    ).pipe(Effect.asVoid);

    const reportUse = Effect.gen(function* () {
      const wasAway = yield* Ref.modify(
        state,
        (current) => [current.away, { ...current, away: false }] as const,
      );
      if (wasAway) {
        yield* sendToEveryOpen({ _tag: "Active" });
      }
      yield* restartAwayTimer;
    });

    const reportTyping = (key: ChannelKey, typing: boolean) =>
      Effect.gen(function* () {
        if (!typing) {
          yield* stopTypingOut;
          return;
        }
        const onScreen = yield* channels.onScreen;
        if (onScreen === undefined || !isSameChannel(onScreen, key)) {
          yield* Effect.logWarning(
            "The window said the person types in a channel that is not on screen; nothing was sent.",
          );
          return;
        }
        const now = yield* Clock.currentTimeMillis;
        const out = yield* Ref.get(typingOut);
        const gap =
          out.key !== undefined && isSameChannel(out.key, key)
            ? liveTypingRepeatSeconds * 1000
            : typingRestartMillis;
        if (now - out.lastTrueAt < gap) {
          return;
        }
        if (out.key !== undefined && !isSameChannel(out.key, key)) {
          yield* stopTypingOut;
        }
        const socket = (yield* Ref.get(sockets)).get(connectionKey(key.accountId, key.workspaceId));
        if (socket === undefined) {
          return;
        }
        yield* sendOn(socket, { _tag: "Typing", channelId: key.channelId, typing: true });
        yield* Ref.set(typingOut, { key, lastTrueAt: now });
      });

    /** Follows the channel on screen: the view, `Viewing` once it settles, and typing. */
    const channelsChanged = Effect.gen(function* () {
      yield* publish;
      yield* FiberHandle.run(
        viewingTimer,
        Effect.sleep(viewingSettleMillis).pipe(Effect.andThen(syncViewing)),
      );
      const out = yield* Ref.get(typingOut);
      const onScreen = yield* channels.onScreen;
      if (out.key !== undefined && (onScreen === undefined || !isSameChannel(out.key, onScreen))) {
        yield* stopTypingOut;
      }
    });

    yield* workspaces.follow(reconcile);
    yield* channels.follow(channelsChanged);
    yield* reconcile;
    // Opening the app counts as using it.
    yield* restartAwayTimer;

    return Live.of({
      view,
      refresh,
      reportUse,
      reportTyping: (accountId, workspaceId, channelId, typing) =>
        reportTyping({ accountId, workspaceId, channelId }, typing),
    });
  });

export class Live extends Context.Service<
  Live,
  {
    readonly view: Effect.Effect<LiveView>;
    /**
     * The window got focus: connections waiting before their next try, or
     * stopped after a refusal, try again now, and the connections are
     * brought in line with the workspaces.
     */
    readonly refresh: Effect.Effect<void>;
    /**
     * The person used the app (a click or a key press): `Active` if they
     * were away, and `Away` again after `liveAwayAfterSeconds` without use.
     */
    readonly reportUse: Effect.Effect<void>;
    /**
     * The person is typing in the channel on screen (`typing`), or emptied
     * the box or sent the message. The room hears `typing: true` at most
     * once every `liveTypingRepeatSeconds`, and `typing: false` once.
     */
    reportTyping(
      accountId: string,
      workspaceId: string,
      channelId: string,
      typing: boolean,
    ): Effect.Effect<void>;
  }
>()("@zeke/desktop/Live") {
  static readonly layer = (settings: LiveSettings) => Layer.effect(Live, makeLive(settings));
}
