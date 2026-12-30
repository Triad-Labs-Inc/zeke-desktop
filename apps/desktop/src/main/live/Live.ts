import {
  livePing,
  type LiveChannelMessage,
  type LiveMessageReacted,
  type LiveMessagesChanged,
  type LiveChannelNotifyChanged,
  type LiveChannelRead,
  type LiveChannelUnread,
  type LiveThreadFollow,
  type LiveThreadRead,
  type LiveNotice,
  type LiveThreadTypingNotice,
  type LiveTypingNotice,
  type LiveView,
  liveTypingExpirySeconds,
} from "@zeke/shared";
import {
  Clock,
  Context,
  Effect,
  Fiber,
  FiberMap,
  Layer,
  Option,
  Predicate,
  Random,
  Ref,
  Semaphore,
} from "effect";
import { Accounts } from "../accounts/Accounts.ts";
import { type ChannelKey, isSameChannel } from "../channelKey.ts";
import { Channels } from "../channels/Channels.ts";
import { makeFollowers } from "../followers.ts";
import { CustomEmoji } from "../customEmoji/CustomEmoji.ts";
import { Members } from "../members/Members.ts";
import { Slack } from "../slack/Slack.ts";
import { Messages } from "../messages/Messages.ts";
import { NotificationSettings } from "../notificationSettings/NotificationSettings.ts";
import { type MessageRead, Notifications } from "../notifications/Notifications.ts";
import { ServerApi } from "../ServerApi.ts";
import { Unread } from "../unread/Unread.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";
import { asPosition } from "../cache/messageRuns.ts";
import { makeCoalesced } from "../coalesced.ts";
import { type ConnectionHooks, makeConnectionRunner } from "./liveConnection.ts";
import {
  afterNetworkReturn,
  connectionDown,
  connectionKey,
  type ConnectionStatus,
  type LiveConnection,
  liveForView,
  networkReturnDelayMillis,
  networkReturnLimit,
  networkReturnPongMillis,
  networkReturnReadMillis,
  newConnection,
  presenceFromHello,
  recentOpens,
  reconnectingAfterMillis,
  startTyping,
  stopTyping,
  type WantedConnection,
  wantedConnections,
  withoutExpired,
  withoutKey,
  withoutTypersWhoPosted,
  withPresence,
} from "./liveLists.ts";
import { LiveSocket, type LiveSocketConnection } from "./LiveSocket.ts";
import type { HeardNotice } from "./noticeFollowers.ts";
import { makeOwnSignals } from "./ownSignals.ts";

/**
 * The live connections: one WebSocket per account the server has
 * confirmed this run, per workspace in the rail, to that workspace's
 * room (see `liveLists.ts` for the rules, and
 * `packages/shared/src/Live.ts` for what travels on them). The work is
 * split in three files:
 *
 * - this one decides which connections to hold (`reconcile`, following
 *   `Workspaces.follow`), keeps what they report for the window
 *   (`publish`), and acts on what the rooms say;
 * - `liveConnection.ts` runs one connection's life: open, read, heartbeat,
 *   check, and what to do after it ends;
 * - `ownSignals.ts` sends what the person does: typing, away and back,
 *   and the channel they view (following `Channels.follow`), the last two
 *   again after every passed check.
 *
 * What the rooms say is acted on through the other services, none of
 * which depends on this one:
 *
 * - `ChannelMessage` → `Messages.channelAdvanced`, which notes how far the
 *   channel has got and fetches what is new in the channel on screen; and
 *   `Channels.refresh` when the person's list lacks the channel
 *   (`Channels.listChangedBy`): a conversation reaches the list, or comes
 *   back to it after being hidden, only so. A conversation of the list
 *   moves to its top with that message's preview
 *   (`Channels.bumpConversation`), read alone since no notice carries it
 *   (`conversationMoved`); the list loads again (coalesced) only when that
 *   read cannot say.
 *   The catch-up after an open or a passed check reloads the list for a
 *   channel the server listed that the list lacks. The notice goes to
 *   `Unread.channelMessage` too, which counts it as unread in any
 *   workspace, and to `Notifications.channelMessage`, which may show a
 *   desktop notification for it: only a live notice does, never what the
 *   catch-up finds.
 * - `MessagesChanged` (messages a channel had changed: an edit or a
 *   delete) → `Messages.messagesChanged`, which notes the channel's latest
 *   change and catches up the changes of the channel on screen (a deleted
 *   message leaves it there; a reaction's alone, `reactionOnly`, a moment
 *   later); `Unread`, which asks for the workspace's
 *   counts again when the change added or took away a mention, or a delete
 *   may have changed a count (`countsChanged`); and `Notifications`, which
 *   may show a mention an edit added, as for a new message. The
 *   catch-up's `channel-sequences` answer carries every channel's latest
 *   change too. Unless only a reaction changed, a conversation's change
 *   loads the person's list again (coalesced), so the DMs list never keeps
 *   an edited or deleted last entry's words.
 * - `MessageReacted` (someone else reacted to the person's message; only
 *   its author hears it) → `Notifications.messageReacted` alone: the
 *   change itself comes as the `MessagesChanged` everyone hears.
 * - `ChannelRead` (the person read a channel, maybe on another computer)
 *   → `Unread.channelRead`. The catch-up's `channel-sequences` answer
 *   goes to `Unread.sequencesRead`, the read state of every channel, and
 *   their notification settings.
 * - `ThreadRead` (the person opened a thread, maybe on another computer)
 *   → `Messages.threadRead`, which moves their seen position in it, so
 *   its "New" clears here too.
 * - `ThreadFollow` (the person followed or unfollowed a thread, maybe on
 *   another computer) → `Messages.threadFollowed`, so the open thread,
 *   the channel's summary and the cache follow at once.
 * - Every notice, and every catch-up after the connection opened or
 *   passed a check, also goes to those that follow them
 *   (`followNotices`: the followed threads and the Inbox, which keep the
 *   Threads view and the Inbox live), in the connection's fiber, so they
 *   must not wait.
 * - `ChannelNotifyChanged` (the person set a channel's notifications,
 *   maybe on another computer) → `Unread.channelNotifyChanged`.
 * - `NotificationSettingsChanged` (the person saved their account's
 *   notification settings) → `NotificationSettings.reload` of the
 *   connection's account; so does every open and passed check
 *   (`reloadAll`), since a notice can be lost.
 * - `ChannelsChanged` → `Channels.refresh` and
 *   `Channels.refreshPeopleQuietly` (who is in the channel on screen may
 *   be what changed), for the selected workspace only; others load again
 *   when selected.
 * - `MembersChanged` → `Workspaces.reload` of the connection's account,
 *   for any workspace (the person's own role may be what changed, and the
 *   rail shows every workspace), and, for the selected workspace,
 *   `Members.refreshQuietly`, `Channels.refreshPeopleQuietly` and
 *   `Channels.refresh` (a person of a conversation left or came back).
 * - `SlackChanged` → `Slack.refreshQuietly`, and `Channels.refresh` (a
 *   channel's Slack mark) unless the notice says no link changed
 *   (`linksChanged: false`; a notice without it, from an older room, may
 *   have changed one), for the selected workspace only; others load again
 *   when selected. `Channels.refresh` also follows the Zeke Sync bot
 *   (`Slack.followBot`): a change of its state in the connection, or an
 *   "Add Zeke Sync" that worked, reads the list's `botPosts` again.
 * - `CustomEmojiChanged` → `CustomEmoji.refreshQuietly`, for the selected
 *   workspace only. `SlackChanged` also reads the import's state again
 *   (`refreshImportQuietly`, only while Settings › Emoji shows it):
 *   whether Slack's emoji can be imported follows the person's own Slack
 *   account.
 * - `Hello`, `Presence`, `Typing` and `ThreadTyping` are kept here, for
 *   the window: typing in a thread apart from typing in the channel.
 *
 * A burst of notices starts at most one more load of each (`coalesced.ts`).
 *
 * A notice is only a hint, and one can be lost: sent before the socket
 * opened, or dropped on the way while the socket stays open. So every time
 * a socket opens (the first time included), and after every passed check,
 * everything a notice could have changed loads again, quietly
 * (`reloadAll`): for messages, the latest sequence of every channel of the
 * workspace in one request (`Messages.catchUpWorkspace`), so the app
 * learns which channels moved on without a request per channel. The
 * window still looks again when it gets focus. A lost notice is so put
 * right within a check interval at most.
 *
 * Each connection is one fiber that runs `liveConnection.ts`. Calls into
 * the other services run in fibers of their own (`runApart`, `coalesced`),
 * so stopping a connection never stops another service's work halfway.
 * Every update a connection's fiber makes names its `generation`, so a
 * fiber that is being stopped cannot touch the connection that replaced it.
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
  /** When its last try began, by the clock's milliseconds. */
  readonly triedAt: number;
  /** When its sockets opened lately, those of the fibers before included. */
  readonly opens: ReadonlyArray<number>;
  readonly failures: Ref.Ref<number>;
  /** The last socket that opened, and when anything last arrived on it. */
  readonly socket?: { readonly raw: LiveSocketConnection; readonly heard: Ref.Ref<number> };
}

interface LiveState {
  readonly connections: ReadonlyMap<string, RunningConnection>;
  /** The number of the last connection fiber started, to number the next one. */
  readonly lastGeneration: number;
  /** Tokens the server refused, not used again until the window's refresh. */
  readonly refusedTokens: ReadonlySet<string>;
}

/**
 * How long a conversation's move in the list waits for its message, before
 * it moves without it and the list loads again for its preview.
 */
const entryReadTimeout = "3 seconds";

/** `channelId` in `connection`'s workspace, through its account. */
const channelOf = (connection: WantedConnection, channelId: string): ChannelKey => ({
  accountId: connection.accountId,
  workspaceId: connection.workspaceId,
  channelId,
});

const makeLive = ({ serverAddress }: LiveSettings) =>
  Effect.gen(function* () {
    const accounts = yield* Accounts;
    const workspaces = yield* Workspaces;
    const channels = yield* Channels;
    const members = yield* Members;
    const slack = yield* Slack;
    const messages = yield* Messages;
    const unread = yield* Unread;
    const notifications = yield* Notifications;
    const notificationSettings = yield* NotificationSettings;
    const server = yield* ServerApi;
    const liveSocket = yield* LiveSocket;
    const listener = yield* LiveListener;
    // Connections, timers and the work they start run in the layer's scope.
    const scope = yield* Effect.scope;

    const state = yield* Ref.make<LiveState>({
      connections: new Map(),
      lastGeneration: 0,
      refusedTokens: new Set(),
    });
    const ownSignals = yield* makeOwnSignals(channels);
    // Each runs in the connection's fiber, so it must not wait, and forks its work.
    const noticeFollowers = makeFollowers<HeardNotice>();
    const coalesced = yield* makeCoalesced(scope);

    const connectionFibers = yield* FiberMap.make<string>();
    const downTimers = yield* FiberMap.make<string>();
    const typingTimers = yield* FiberMap.make<string>();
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
     * Interrupts the fiber held under `key` in `map` right now, without
     * waiting for it to end. The fiber is taken first and interrupted by
     * itself, never by key: a fiber started later under the same key (the
     * connection restarted) must not be hit. Not waited for, because this
     * runs inside another service's change, which the fiber may be waiting
     * on.
     */
    const stopFiberOf = (map: FiberMap.FiberMap<string>, key: string) =>
      FiberMap.get(map, key).pipe(
        Effect.flatMap((fiber) =>
          Option.isSome(fiber)
            ? Effect.forkIn(Fiber.interrupt(fiber.value), scope).pipe(Effect.asVoid)
            : Effect.void,
        ),
      );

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
    /**
     * Loads the person's list again, quietly, when a notice about
     * `channelIds` of `running`'s workspace names one it lacks
     * (`Channels.listChangedBy`). Answers whether it did.
     */
    const reloadChannelsIfChangedBy = (
      running: RunningConnection,
      channelIds: ReadonlyArray<string>,
    ) =>
      Effect.gen(function* () {
        if (yield* channels.listChangedBy(running.accountId, running.workspaceId, channelIds)) {
          yield* reloadChannels;
          return true;
        }
        return false;
      });
    const reloadChannelPeople = coalesced("channel people", channels.refreshPeopleQuietly);
    const reloadMembers = coalesced("members", members.refreshQuietly);
    const reloadSlack = coalesced("slack", slack.refreshQuietly);
    const customEmoji = yield* CustomEmoji;
    const reloadCustomEmoji = coalesced("custom emoji", customEmoji.refreshQuietly);
    const reloadEmojiImport = coalesced("custom emoji import", customEmoji.refreshImportQuietly);
    // The channel list says where Zeke Sync may post (`botPosts`): read it
    // again when the bot changes, whatever a notice said of the links.
    yield* slack.followBot(reloadChannels);
    const reloadWorkspaces = (accountId: string) =>
      coalesced(`workspaces ${accountId}`, workspaces.reload(accountId));
    // A channel the server listed that the person's list lacks is a
    // conversation that reached them meanwhile (see `listChangedBy`). The
    // same answer carries the read state of every channel, for `Unread`.
    const catchUpMessages = (running: RunningConnection) =>
      coalesced(
        `messages ${running.key} ${running.generation}`,
        Effect.gen(function* () {
          // Numbered before it is sent, so `Unread` knows whether a channel
          // setting confirmed meanwhile is newer than what it read.
          const startedAt = yield* unread.startSequencesRead;
          const answer = yield* messages.catchUpWorkspace(
            { accountId: running.accountId, token: running.token },
            running.workspaceId,
          );
          if (answer === undefined) {
            return;
          }
          yield* noticeFollowers.tell({
            accountId: running.accountId,
            workspaceId: running.workspaceId,
            notice: "caught-up",
          });
          yield* Effect.all(
            [
              unread.sequencesRead(running.accountId, running.workspaceId, answer, startedAt),
              reloadChannelsIfChangedBy(
                running,
                answer.channels.map((channel) => channel.channelId),
              ),
            ],
            { discard: true },
          );
        }),
      );

    /**
     * Loads again everything a lost notice of `running`'s could have left
     * behind, each at most once more if a load is out already: the
     * account's workspaces (a role), the latest sequences of the
     * workspace's channels, and for the selected workspace what is on
     * screen. All of these show no notice.
     */
    const reloadAll = (running: RunningConnection) =>
      Effect.gen(function* () {
        yield* reloadWorkspaces(running.accountId);
        yield* notificationSettings.reload(running.accountId);
        yield* catchUpMessages(running);
        if (yield* isSelected(running)) {
          yield* Effect.all(
            [reloadChannels, reloadChannelPeople, reloadMembers, reloadSlack, reloadCustomEmoji],
            { discard: true },
          );
        }
      });

    /**
     * Marks the connection down with `status`, and starts the grace after
     * which the window says "Reconnecting…", unless it runs already. A
     * `stopped` connection starts none, and ends a running one: nothing
     * tries to reconnect it, so "Reconnecting…" would never go away.
     */
    const markDown = (running: RunningConnection, status: Exclude<ConnectionStatus, "open">) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        yield* updateConnection(running, (connection) => ({
          ...connectionDown(connection, status),
          triedAt: status === "opening" ? now : connection.triedAt,
        }));
        if (status === "stopped") {
          yield* FiberMap.remove(downTimers, running.key);
          return;
        }
        // The grace belongs to the key, not the fiber: a connection
        // restarted meanwhile is still down.
        yield* FiberMap.run(
          downTimers,
          running.key,
          Effect.sleep(reconnectingAfterMillis).pipe(
            Effect.andThen(
              Ref.update(state, (current) => {
                const connection = current.connections.get(running.key);
                if (
                  connection === undefined ||
                  connection.status === "open" ||
                  connection.status === "stopped"
                ) {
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

    /** Ends the typing of whoever posted in `channelId` since they started, now that it landed. */
    const endTypingOfPosters = (running: RunningConnection, channelId: string) =>
      Effect.gen(function* () {
        const newestPosts = yield* messages.newestPostsIn(channelOf(running, channelId));
        if (newestPosts === undefined) {
          return;
        }
        yield* updateConnection(running, (connection) => ({
          ...connection,
          typing: withoutTypersWhoPosted(connection.typing, channelId, newestPosts),
        }));
      });

    const typingNotice = (
      running: RunningConnection,
      notice: LiveTypingNotice | LiveThreadTypingNotice,
    ) =>
      Effect.gen(function* () {
        // An account id is the person's Better Auth user id, the id the
        // room names people by: this is the person typing on another of
        // their computers.
        if (notice.userId === running.accountId) {
          return;
        }
        const place = {
          channelId: notice.channelId,
          parentMessageId: Predicate.isTagged(notice, "ThreadTyping")
            ? notice.parentMessageId
            : null,
        };
        const timerKey = `${running.key} ${notice.channelId} ${place.parentMessageId ?? ""} ${notice.userId}`;
        if (!notice.typing) {
          yield* updateConnection(running, (connection) => ({
            ...connection,
            typing: stopTyping(connection.typing, place, notice.userId),
          }));
          yield* FiberMap.remove(typingTimers, timerKey);
          return;
        }
        const now = yield* Clock.currentTimeMillis;
        // Not the channel on screen: only time or `typing: false` ends it.
        const since =
          (yield* messages.newestLoadedIn(channelOf(running, notice.channelId))) ??
          asPosition(Number.POSITIVE_INFINITY);
        yield* updateConnection(running, (connection) => ({
          ...connection,
          typing: startTyping(connection.typing, place, notice.userId, now, since),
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

    /**
     * A conversation of the list got the entry `notice` names: moves it up
     * with that entry's preview, from the message itself, and loads the
     * whole list (coalesced) only when that cannot be told for certain. The
     * message is the one `caughtUp` brought to the channel on screen, else
     * `page`, the read `Notifications` shares.
     *
     * A notice that says nothing of its message (`inMainList` missing) is an
     * older server's, or a line that is no message: people added, whom only
     * the list names, a doc card or a Slack link. It loads the list.
     */
    const conversationMoved = (
      running: RunningConnection,
      key: ChannelKey,
      notice: LiveChannelMessage,
      caughtUp: Effect.Effect<void>,
      page: MessageRead,
    ) =>
      Effect.gen(function* () {
        if (!(yield* channels.lacksEntry(key, notice.sequence))) {
          return;
        }
        const read = Effect.gen(function* () {
          const onScreen = yield* channels.onScreen;
          if (onScreen !== undefined && isSameChannel(onScreen, key)) {
            yield* caughtUp;
            const held = yield* messages.heldMessage(key, notice.sequence);
            if (held !== undefined) {
              return held;
            }
          }
          const { messages: found } = yield* page;
          return found.find((message) => message.sequence === notice.sequence);
        });
        const message =
          notice.inMainList === undefined
            ? undefined
            : yield* read.pipe(
                Effect.timeout(entryReadTimeout),
                Effect.orElseSucceed(() => undefined),
              );
        // Hidden while it was read: only the list says whether it comes back.
        if (yield* reloadChannelsIfChangedBy(running, [key.channelId])) {
          return;
        }
        // Deleted since, its preview is an earlier entry's, which only the list knows.
        const isThere =
          message !== undefined && (message.deletedAt === undefined || message.deletedAt === null);
        if (yield* channels.bumpConversation(key, notice.sequence, isThere ? message : undefined)) {
          yield* reloadChannels;
        }
      });

    const channelMessage = (running: RunningConnection, notice: LiveChannelMessage) => {
      const key = channelOf(running, notice.channelId);
      // In the background, so the socket keeps being read meanwhile.
      // `Messages` notes the number for any channel, and fetches only for
      // the one on screen. A message in a channel the list lacks (a
      // conversation someone else just started, or one the person hid)
      // loads the list again: that is the only notice of it. One in a
      // conversation of the list moves it to the top (`conversationMoved`).
      const work = Effect.gen(function* () {
        // In a fiber of its own, started by whoever needs the message first,
        // so one that stops waiting does not take it from the other.
        const reading = yield* Effect.cached(
          Effect.forkIn(
            server.listMessagesAfter(running.token, key.workspaceId, key.channelId, {
              after: notice.sequence - 1,
              limit: 1,
            }),
            scope,
          ),
        );
        const page = Effect.flatMap(reading, Fiber.join);
        const catchingUp = yield* Effect.forkIn(
          messages.channelAdvanced(
            key,
            notice.position === undefined ? undefined : asPosition(notice.position),
          ),
          scope,
        );
        const caughtUp = Fiber.join(catchingUp);
        yield* Effect.all(
          [
            unread.channelMessage(key, notice),
            notifications.channelMessage(key, notice, page),
            caughtUp.pipe(Effect.andThen(endTypingOfPosters(running, notice.channelId))),
            reloadChannelsIfChangedBy(running, [notice.channelId]).pipe(
              Effect.flatMap((reloaded) =>
                reloaded ? Effect.void : conversationMoved(running, key, notice, caughtUp, page),
              ),
            ),
            // A live message from someone only in Slack (`authorUserId === null`)
            // may introduce a new Slack-only participant into this channel's picker.
            notice.authorUserId === null
              ? channels
                  .isPeopleHeldFor(key)
                  .pipe(Effect.flatMap((held) => (held ? reloadChannelPeople : Effect.void)))
              : Effect.void,
          ],
          { concurrency: "unbounded", discard: true },
        );
      });
      return Effect.forkIn(work, scope).pipe(Effect.asVoid);
    };

    /** Messages of a channel changed (an edit, a delete): in the background, as above. */
    const messagesChanged = (running: RunningConnection, notice: LiveMessagesChanged) => {
      const key = channelOf(running, notice.channelId);
      return Effect.forkIn(
        Effect.all(
          [
            unread.messagesChanged(key, notice),
            notifications.messagesChanged(key, notice),
            messages.messagesChanged(
              key,
              notice.change,
              notice.reactionOnly === true,
              notice.copied === true,
            ),
            // An edit or a delete may be a conversation's last entry (the
            // notice does not say which message an edit changed): the DMs
            // list must not keep its old words. A reaction changes none.
            notice.reactionOnly === true
              ? Effect.void
              : channels
                  .isConversationOnScreen(key)
                  .pipe(
                    Effect.flatMap((conversation) => (conversation ? reloadChannels : Effect.void)),
                  ),
          ],
          { concurrency: "unbounded", discard: true },
        ),
        scope,
      ).pipe(Effect.asVoid);
    };

    /**
     * Someone else reacted to the person's message (only the author hears
     * it): for `Notifications` alone, in the background, as above. The
     * change itself comes as the `MessagesChanged` everyone hears, in
     * either order: this changes no message, count or badge.
     */
    const messageReacted = (running: RunningConnection, notice: LiveMessageReacted) =>
      Effect.forkIn(
        notifications.messageReacted(channelOf(running, notice.channelId), notice),
        scope,
      ).pipe(Effect.asVoid);

    /** The person read a channel, maybe on another computer: in the background, as above. */
    const channelRead = (running: RunningConnection, notice: LiveChannelRead) =>
      Effect.forkIn(
        unread.channelRead(channelOf(running, notice.channelId), notice.lastReadSequence),
        scope,
      ).pipe(Effect.asVoid);

    /** The person marked a channel unread, maybe on another computer: in the background, as above. */
    const channelUnread = (running: RunningConnection, notice: LiveChannelUnread) =>
      Effect.forkIn(unread.channelUnread(channelOf(running, notice.channelId), notice), scope).pipe(
        Effect.asVoid,
      );

    /** The person saw a thread, maybe on another computer: in the background, as above. */
    const threadRead = (running: RunningConnection, notice: LiveThreadRead) =>
      Effect.forkIn(
        messages.threadRead(
          channelOf(running, notice.channelId),
          notice.parentMessageId,
          notice.lastSeenSequence,
        ),
        scope,
      ).pipe(Effect.asVoid);

    /** The person followed or unfollowed a thread, maybe on another computer: in the background, as above. */
    const threadFollow = (running: RunningConnection, notice: LiveThreadFollow) =>
      Effect.forkIn(
        messages.threadFollowed(
          channelOf(running, notice.channelId),
          notice.parentMessageId,
          notice.following,
          notice.lastSeenSequence,
        ),
        scope,
      ).pipe(Effect.asVoid);

    /** The person set a channel's notifications, maybe on another computer: in the background, as above. */
    const channelNotifyChanged = (running: RunningConnection, notice: LiveChannelNotifyChanged) =>
      Effect.forkIn(
        unread.channelNotifyChanged(channelOf(running, notice.channelId), notice.setting),
        scope,
      ).pipe(Effect.asVoid);

    const handleNotice = (running: RunningConnection, notice: LiveNotice) =>
      Effect.gen(function* () {
        yield* noticeFollowers.tell({
          accountId: running.accountId,
          workspaceId: running.workspaceId,
          notice,
        });
        if (Predicate.isTagged(notice, "Hello")) {
          // Replaces what was known: the room sends one again after every
          // passed check, so a `Presence` change lost meanwhile heals.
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
        if (Predicate.isTagged(notice, "Typing") || Predicate.isTagged(notice, "ThreadTyping")) {
          yield* typingNotice(running, notice);
          return;
        }
        if (Predicate.isTagged(notice, "ChannelMessage")) {
          yield* channelMessage(running, notice);
          return;
        }
        if (Predicate.isTagged(notice, "MessagesChanged")) {
          yield* messagesChanged(running, notice);
          return;
        }
        if (Predicate.isTagged(notice, "MessageReacted")) {
          yield* messageReacted(running, notice);
          return;
        }
        if (Predicate.isTagged(notice, "ChannelRead")) {
          yield* channelRead(running, notice);
          return;
        }
        if (Predicate.isTagged(notice, "ChannelUnread")) {
          yield* channelUnread(running, notice);
          return;
        }
        if (Predicate.isTagged(notice, "ThreadRead")) {
          yield* threadRead(running, notice);
          return;
        }
        if (Predicate.isTagged(notice, "ThreadFollow")) {
          yield* threadFollow(running, notice);
          return;
        }
        if (Predicate.isTagged(notice, "ChannelNotifyChanged")) {
          yield* channelNotifyChanged(running, notice);
          return;
        }
        if (Predicate.isTagged(notice, "NotificationSettingsChanged")) {
          // Returns at once: the load is coalesced per account, so a notice
          // heard in each of the account's workspaces makes at most two.
          yield* notificationSettings.reload(running.accountId);
          return;
        }
        if (Predicate.isTagged(notice, "ChannelsChanged")) {
          if (yield* isSelected(running)) {
            yield* reloadChannels;
            yield* reloadChannelPeople;
          }
          return;
        }
        if (Predicate.isTagged(notice, "CustomEmojiChanged")) {
          if (yield* isSelected(running)) {
            yield* reloadCustomEmoji;
          }
          return;
        }
        if (Predicate.isTagged(notice, "SlackChanged")) {
          if (yield* isSelected(running)) {
            yield* reloadSlack;
            yield* reloadEmojiImport;
            // A channel linked, unlinked or renamed in Slack: its Slack mark.
            if (notice.linksChanged !== false) {
              yield* reloadChannels;
            }
            // Linking/unlinking or matching a Slack person changes the channel's Slack-only people.
            yield* reloadChannelPeople;
          }
          return;
        }
        if (Predicate.isTagged(notice, "MembersChanged")) {
          yield* reloadWorkspaces(running.accountId);
          if (yield* isSelected(running)) {
            yield* reloadMembers;
            yield* reloadChannelPeople;
            // Someone of a conversation may have left or come back
            // (`isInWorkspace` in the list).
            yield* reloadChannels;
          }
        }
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
          yield* accounts.liveSessions,
          (yield* Ref.get(state)).refusedTokens,
        );
        return wanted.some(
          (connection) => connection.key === running.key && connection.token === running.token,
        );
      });

    /** How `running`'s fiber reports to this file. */
    const hooksFor = (running: RunningConnection): ConnectionHooks => ({
      failures: running.failures,
      down: (status) => markDown(running, status),
      opened: (socket, heard) =>
        Effect.gen(function* () {
          yield* ownSignals.opened(running.key, socket);
          yield* FiberMap.remove(downTimers, running.key);
          const now = yield* Clock.currentTimeMillis;
          yield* updateConnection(running, (connection) => ({
            ...connection,
            status: "open",
            downForLong: false,
            opens: [...recentOpens(connection.opens, now), now],
            socket: { raw: socket, heard },
          }));
          // Every open, the first one included: a notice sent before this
          // socket opened was never heard, and the screen's first loads
          // may have run before the change it was about.
          yield* reloadAll(running);
        }),
      heard: (notice) => handleNotice(running, notice),
      // A notice lost while the socket stays open leaves no other trace,
      // so each passed check loads again what any notice could change; and
      // the room may have dropped a state message, so it hears them again.
      checked: Effect.andThen(ownSignals.reassert(running.key), reloadAll(running)),
      refused: refuse(running),
      stillWanted: stillWanted(running),
    });

    /**
     * Starts the fiber of `wanted` as a new generation, in place of any
     * fiber of the same key (`FiberMap.run` interrupts that one);
     * `previous` keeps the window's "Reconnecting…" as it was. The pauses
     * start as after `failedTries` tries.
     */
    const startConnection = (
      { key, accountId, workspaceId, token }: WantedConnection,
      address: string,
      previous: RunningConnection | undefined,
      failedTries = 0,
    ) =>
      Effect.gen(function* () {
        const wanted = { key, accountId, workspaceId, token };
        const triedAt = yield* Clock.currentTimeMillis;
        const failures = yield* Ref.make(failedTries);
        const running = yield* Ref.modify(state, (current) => {
          const generation = current.lastGeneration + 1;
          const connection: RunningConnection = {
            ...newConnection(wanted),
            downForLong: previous?.downForLong ?? false,
            generation,
            triedAt,
            opens: previous?.opens ?? [],
            failures,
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
        const runConnection = makeConnectionRunner({ server, liveSocket, address });
        // Started on its own, so the change that asked for it is not held up.
        yield* FiberMap.run(
          connectionFibers,
          wanted.key,
          runConnection({ workspaceId, token }, hooksFor(running)),
          { startImmediately: false },
        );
      });

    /**
     * Brings the connections in line with the workspaces of the accounts
     * that may hold them (`Accounts.liveSessions`: signed in, or checked
     * again after the server confirmed them this run): restarts those
     * wanted with another token (a new sign-in),
     * stops those no longer wanted, and starts the missing ones. It never
     * waits for the server.
     */
    const reconcile = Effect.gen(function* () {
      if (serverAddress === undefined) {
        return;
      }
      const current = yield* Ref.get(state);
      const wanted = wantedConnections(
        yield* workspaces.view,
        yield* accounts.liveSessions,
        current.refusedTokens,
      );
      for (const [key, connection] of current.connections) {
        const entry = wanted.find((candidate) => candidate.key === key);
        if (entry?.token === connection.token) {
          continue;
        }
        if (entry !== undefined) {
          // The same connection with a new token: the new fiber replaces
          // the old one under the key.
          yield* startConnection(entry, serverAddress, undefined);
          continue;
        }
        yield* Ref.update(state, (latest) => ({
          ...latest,
          connections: withoutKey(latest.connections, key),
        }));
        yield* stopFiberOf(connectionFibers, key);
        yield* stopFiberOf(downTimers, key);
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
      // An account the server could not be reached for is checked again
      // now rather than at its next pause; once signed in, its connections
      // open through `reconcile`, which follows the workspaces.
      yield* Effect.forkIn(accounts.checkUnreachableAccounts, scope);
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

    /**
     * Pings `connection`'s open socket and starts the connection again if
     * nothing arrives in time, unless it closed or was replaced meanwhile.
     * A return reported later starts the wait again (`pings`): after a wake
     * the first ping goes out before there is a network.
     */
    const restartUnlessAnswers = (connection: RunningConnection, address: string) =>
      Effect.gen(function* () {
        const { socket } = connection;
        if (socket === undefined) {
          return;
        }
        const pingedAt = yield* Clock.currentTimeMillis;
        yield* socket.raw.sendText(livePing);
        yield* Effect.sleep(networkReturnPongMillis);
        yield* Effect.sleep(networkReturnReadMillis);
        if ((yield* Ref.get(socket.heard)) >= pingedAt) {
          return;
        }
        yield* Effect.gen(function* () {
          const current = (yield* Ref.get(state)).connections.get(connection.key);
          if (current?.status === "open" && current.socket === socket) {
            const now = yield* Clock.currentTimeMillis;
            yield* startConnection(
              current,
              address,
              current,
              recentOpens(current.opens, now).length,
            );
          }
        }).pipe(Semaphore.withPermit(reconcileLock));
      });

    const pings = yield* FiberMap.make<string>();

    const actOnNetworkReturn = (reportedAt: number) =>
      Effect.gen(function* () {
        yield* Effect.forkIn(accounts.checkUnreachableAccounts, scope);
        if (serverAddress === undefined) {
          return;
        }
        const now = yield* Clock.currentTimeMillis;
        for (const connection of (yield* Ref.get(state)).connections.values()) {
          const next = afterNetworkReturn(connection, reportedAt, now);
          // Tries that failed for want of a network no longer count; sockets that opened do.
          const opened = recentOpens(connection.opens, now).length;
          if (next === "restart") {
            yield* startConnection(connection, serverAddress, connection, opened);
          } else if (next === "keep-trying") {
            yield* Ref.update(connection.failures, (failures) => Math.min(failures, opened));
          } else if (next === "ping") {
            yield* FiberMap.run(
              pings,
              connection.key,
              restartUnlessAnswers(connection, serverAddress),
            );
          }
        }
      }).pipe(Semaphore.withPermit(reconcileLock));

    // When the app last acted on the network's return, oldest first, and
    // whether it is about to: a return reported meanwhile is that one, and
    // `reportedAt` the last of them.
    const networkReturns = yield* Ref.make<{
      readonly acted: ReadonlyArray<number>;
      readonly pending: boolean;
      readonly reportedAt: number;
    }>({ acted: [], pending: false, reportedAt: 0 });

    const networkReturned = Effect.gen(function* () {
      const random = yield* Random.next;
      const now = yield* Clock.currentTimeMillis;
      const delay = yield* Ref.modify(networkReturns, (current) =>
        current.pending
          ? ([undefined, { ...current, reportedAt: now }] as const)
          : ([
              networkReturnDelayMillis(current.acted, now, random),
              { ...current, pending: true, reportedAt: now },
            ] as const),
      );
      if (delay === undefined) {
        return;
      }
      yield* Effect.sleep(delay).pipe(
        Effect.andThen(Clock.currentTimeMillis),
        Effect.flatMap((actedAt) =>
          Ref.modify(networkReturns, ({ acted, reportedAt }) => [
            reportedAt,
            {
              acted: [...acted, actedAt].slice(-networkReturnLimit),
              pending: false,
              reportedAt,
            },
          ]),
        ),
        Effect.flatMap(actOnNetworkReturn),
        Effect.forkIn(scope),
      );
    });

    /** Follows the channel on screen: the view, and the person's signals about it. */
    const channelsChanged = Effect.gen(function* () {
      yield* publish;
      yield* ownSignals.channelOnScreenChanged;
    });

    yield* workspaces.follow(reconcile);
    yield* channels.follow(channelsChanged);
    yield* messages.followOpenThread(ownSignals.openThreadChanged);
    yield* reconcile;

    return Live.of({
      view,
      refresh,
      networkReturned,
      reportUse: ownSignals.reportUse,
      reportTyping: (accountId, workspaceId, channelId, parentMessageId, typing) =>
        ownSignals.reportTyping({ accountId, workspaceId, channelId }, parentMessageId, typing),
      followNotices: noticeFollowers.follow,
    });
  });

export class Live extends Context.Service<
  Live,
  {
    readonly view: Effect.Effect<LiveView>;
    /**
     * The window got focus: connections waiting before their next try, or
     * stopped (after a refusal, or closed by the room to make room for
     * another), try again now, unreachable accounts are checked again,
     * and the connections are brought in line with the workspaces.
     */
    readonly refresh: Effect.Effect<void>;
    /**
     * The network came back, or the computer woke: within a moment,
     * connections waiting or stuck before opening try again with the
     * shortest pauses, open ones are asked whether they still answer
     * (`afterNetworkReturn`), and unreachable accounts are checked again.
     * It answers at once; reports that come together count as one.
     */
    readonly networkReturned: Effect.Effect<void>;
    /**
     * The person used the app (a click or a key press): `Active` if they
     * were away, and `Away` again after `liveAwayAfterSeconds` without use.
     */
    readonly reportUse: Effect.Effect<void>;
    /**
     * The person is typing in the channel on screen (`typing`), in its own
     * text box or, with `parentMessageId`, in that thread's; or emptied
     * the box or sent the message. The room hears `typing: true` at most
     * once every `liveTypingRepeatSeconds`, and `typing: false` once.
     */
    reportTyping(
      accountId: string,
      workspaceId: string,
      channelId: string,
      parentMessageId: string | null,
      typing: boolean,
    ): Effect.Effect<void>;
    /**
     * Runs `follower` with every notice heard and every catch-up done
     * (`HeardNotice`), in the connection's fiber: it must not wait, and
     * forks its work.
     */
    followNotices(follower: (heard: HeardNotice) => Effect.Effect<void>): Effect.Effect<void>;
  }
>()("@zeke/desktop/Live") {
  static readonly layer = (settings: LiveSettings) => Layer.effect(Live, makeLive(settings));
}
