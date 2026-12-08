import {
  type ChannelNotify,
  type ChannelSequences,
  type LiveChannelMessage,
  type LiveChannelUnread,
  type LiveMessagesChanged,
  NotSignedIn,
  type ShownPage,
  type UnreadView,
} from "@zeke/shared";
import { Context, Effect, Layer, Option, Ref, Result, Semaphore } from "effect";
import { Accounts } from "../accounts/Accounts.ts";
import { describeFailure } from "../accounts/accountSessions.ts";
import { type ChannelKey, channelKeyText, isSameChannel } from "../channelKey.ts";
import { Channels } from "../channels/Channels.ts";
import { makeCoalesced } from "../coalesced.ts";
import { ServerApi } from "../ServerApi.ts";
import { activeAccountIdOf } from "../workspaces/workspaceLists.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";
import {
  type OptimisticUnreadPosition,
  withMarkUnreadFailed,
  withOptimisticMarkUnread,
} from "./optimisticUnread.ts";
import {
  changeTouchesCounts,
  emptyUnread,
  heldNotifyOf,
  isNotifySettled,
  type HeldNotify,
  onlyWorkspaces,
  readStateOf,
  startSequencesRead,
  settleVisit,
  type UnreadState,
  unreadForView,
  type WithReload,
  watchedChannel,
  watchedThreadChannel,
  withChannelMessage,
  withChannelNotify,
  withChannelOnScreen,
  withFocus,
  withMarkedUnread,
  withMarkFailed,
  withNotifyFailed,
  withNotifyConfirmed,
  withNotifyPending,
  withNotifySaved,
  withoutChannels,
  withShownPage,
  withReadPosition,
  withSequencesAnswer,
  workspaceKey,
  type UnreadPosition,
} from "./unreadLists.ts";
import {
  arrivalOf,
  noOwnUnreadMarks,
  type OwnUnreadMarks,
  withOwnUnreadMark,
} from "./ownUnreadMarks.ts";

/**
 * Unread marks: which channels and conversations of each workspace in the
 * rail have messages the person has not read, and marking the channel on
 * screen read. The rules, and why, are at the top of `unreadLists.ts`;
 * this file holds the state, in memory only, and makes the calls.
 *
 * It follows the workspaces (`Workspaces.follow`, to drop the read state
 * of a workspace that left the rail) and the channel on screen and its
 * list (`Channels.follow`: a channel that leaves the list, left or hidden,
 * is dropped at once). `Live` feeds it, through its narrow calls, with
 * what the server says: every `channel-sequences` answer its catch-up
 * fetches (`sequencesRead`), and the `ChannelMessage` and `ChannelRead`
 * notices. It depends on none of `Live`, `Messages` or `Members`;
 * `Messages` follows it instead, through `followWatched`, to mark the open
 * thread seen by the same facts that mark a channel read. The
 * window's real focus comes from Electron's window events, through
 * `index.ts` (`windowFocusChanged`), never from the page; the page says
 * only what it shows: the channel's page, its open thread alone, or
 * another page such as Members (`shownPageChanged`), which only it knows.
 *
 * Calls to the server carry a `signed-in` account's token only. Marking
 * read posts one mark at a time per channel, so a burst of messages read
 * at once makes at most one more request (`makeCoalesced`). Marking a
 * message unread (`markUnread`, the window's "Mark unread") goes through
 * the same one-at-a-time post per channel, so it always reaches the server
 * after a read mark already out, and is never undone by it. A mark that
 * fails is undone and waits for the next trigger (`withMarkFailed`); asking
 * for a workspace's `channel-sequences` again, when something cannot be
 * counted exactly, is coalesced the same way per workspace, and a failed
 * one waits for the next notice or live check. Neither shows a notice. A
 * 401 asks `Accounts` to check the account, the one place that drops a
 * token.
 *
 * It also keeps the person's own notification setting of each channel
 * (`heldNotifyOf`), from the same answers and the `ChannelNotifyChanged`
 * notice, and changes it for the window (`setChannelNotify`): shown at
 * once, sent through `Channels.runChannelAction`, so it follows the channel
 * actions' rules (the workspace on screen only, a `signed-in` token, a
 * refusal shown in the channels' notice and what it says is gone taken
 * away), and put back if refused. One change per channel is out at a
 * time; a newer one waits and goes after it (`makeCoalesced`).
 *
 * Nothing here logs a token, an id or a notice: every log line is a fixed
 * sentence, with at most a failure's name.
 */

/** Hears about every change, to pass it on to the window. */
export class UnreadListener extends Context.Service<
  UnreadListener,
  { changed(view: UnreadView): Effect.Effect<void> }
>()("@zeke/desktop/UnreadListener") {}

/** The channel list on screen as `Channels.listOnScreen` gave it last. */
interface ListSeen {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly channelIds: ReadonlyArray<string>;
}

const makeUnread = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const workspaces = yield* Workspaces;
  const channels = yield* Channels;
  const server = yield* ServerApi;
  const listener = yield* UnreadListener;
  // Marks and reloads run in the layer's scope.
  const scope = yield* Effect.scope;
  const coalesced = yield* makeCoalesced(scope);

  const state = yield* Ref.make<UnreadState>(emptyUnread);
  // Changes are made one at a time, so a settle and its publish see the
  // state they made, and the window never gets an older view last.
  const lock = yield* Semaphore.make(1);
  const lastPublished = yield* Ref.make("");
  const followers = yield* Ref.make<ReadonlyArray<Effect.Effect<void>>>([]);
  const watchedFollowers = yield* Ref.make<ReadonlyArray<Effect.Effect<void>>>([]);
  /** The channel being looked at when the watched followers were last told, as `channelKeyText`. */
  let lastWatched = "";
  /**
   * The mark to post for each channel waiting for one, by `channelKeyText`:
   * the latest sequence read, or the message to mark unread from.
   */
  const pendingMarks = new Map<
    string,
    | { readonly kind: "read"; readonly key: ChannelKey; readonly sequence: number }
    | {
        readonly kind: "unread";
        readonly key: ChannelKey;
        readonly messageId: string;
        readonly markId: string;
      }
  >();
  /** The marks unread posted from here, waiting for their answer and echo (`ownUnreadMarks.ts`). */
  const ownMarks = yield* Ref.make<OwnUnreadMarks>(noOwnUnreadMarks);
  /**
   * The setting being sent for each channel, by `channelKeyText`, and
   * whether the room's echo of it, arriving before the answer, asked for
   * the workspace's answer already: a change of this computer's reloads
   * once, whichever of the echo and the answer comes first.
   */
  const notifiesOut = new Map<
    string,
    { readonly setting: ChannelNotify; readonly reloaded: boolean }
  >();
  /** The latest notification setting to send for each channel, by `channelKeyText`. */
  const pendingNotifies = new Map<
    string,
    { readonly key: ChannelKey; readonly setting: ChannelNotify }
  >();
  let listSeen: ListSeen | undefined;

  const view = Ref.get(state).pipe(Effect.map(unreadForView));

  /** Tells the window, when the view changed. */
  const publish = Effect.gen(function* () {
    const current = yield* view;
    const text = JSON.stringify(current);
    const changed = yield* Ref.modify(lastPublished, (last) => [last !== text, text] as const);
    if (changed) {
      yield* listener.changed(current);
      for (const follower of yield* Ref.get(followers)) {
        yield* follower;
      }
    }
  });

  /** Tells the watched followers, when the channel being looked at changed. */
  const tellWatched = Effect.gen(function* () {
    const current = yield* Ref.get(state);
    const text = [watchedChannel(current), watchedThreadChannel(current)]
      .map((watched) => (watched === undefined ? "" : channelKeyText(watched)))
      .join(" | ");
    if (text === lastWatched) {
      return;
    }
    lastWatched = text;
    for (const follower of yield* Ref.get(watchedFollowers)) {
      yield* follower;
    }
  });

  const checkAccountsLater = Effect.forkIn(accounts.checkAccounts, scope).pipe(Effect.asVoid);

  /** The account's `signed-in` token, if it has one. */
  const tokenOf = (accountId: string) =>
    Effect.map(
      accounts.signedInSessions,
      (sessions) => sessions.find((session) => session.accountId === accountId)?.token,
    );

  /**
   * Applies `update`, settles the channel on screen, tells the window, and
   * answers what `update` answered beside the state.
   */
  function change<A>(
    update: (current: UnreadState) => readonly [A, UnreadState],
  ): Effect.Effect<A> {
    return Effect.gen(function* () {
      const answer = yield* Ref.modify(state, update);
      yield* settle;
      yield* publish;
      yield* tellWatched;
      return answer;
    }).pipe(Semaphore.withPermit(lock));
  }

  /** {@link change} for an update that answers only the state. */
  const changeState = (update: (current: UnreadState) => UnreadState) =>
    change((current) => [undefined, update(current)] as const);

  /**
   * Computes a state update inside `lock` (for example after reading the
   * latest `workspaces.view`) and applies it atomically with `settle` and
   * `publish`, skipping when `compute` returns `undefined`.
   */
  const changeStateWhen = (
    compute: Effect.Effect<((current: UnreadState) => UnreadState) | undefined>,
  ) =>
    Effect.gen(function* () {
      const update = yield* compute;
      if (update === undefined) {
        return;
      }
      yield* Ref.update(state, update);
      yield* settle;
      yield* publish;
      yield* tellWatched;
    }).pipe(Semaphore.withPermit(lock));

  /** {@link change} for an update that may need the workspace's answer again, which it then asks for. */
  const changeAndReload = (key: ChannelKey, update: (current: UnreadState) => WithReload) =>
    Effect.gen(function* () {
      const needsReload = yield* change((current) => {
        const next = update(current);
        return [next.needsReload, next.state] as const;
      });
      if (needsReload) {
        yield* reload(key.accountId, key.workspaceId);
      }
    });

  /** Posts the newest read position waiting for `markKey`, if any. */
  const postMark = (markKey: string) =>
    Effect.gen(function* () {
      const pending = pendingMarks.get(markKey);
      pendingMarks.delete(markKey);
      if (pending === undefined) {
        return;
      }
      if (pending.kind === "unread") {
        yield* postUnread(pending.key, pending.messageId, pending.markId);
        return;
      }
      const token = yield* tokenOf(pending.key.accountId);
      if (token === undefined) {
        // Signed out or being checked: undone, posted again at the next trigger.
        yield* changeState((current) => withMarkFailed(current, pending.key));
        return;
      }
      const answer = yield* server
        .markChannelRead(token, pending.key.workspaceId, pending.key.channelId, pending.sequence)
        .pipe(Effect.result);
      if (Result.isFailure(answer)) {
        yield* Effect.logWarning(
          `Marking a channel read failed: ${describeFailure(answer.failure)}`,
        );
        if (answer.failure instanceof NotSignedIn) {
          yield* checkAccountsLater;
        }
        // A newer read mark of the same channel waits for the next trigger
        // too; a mark unread still goes.
        if (pendingMarks.get(markKey)?.kind === "read") {
          pendingMarks.delete(markKey);
        }
        yield* changeState((current) => withMarkFailed(current, pending.key));
        return;
      }
      yield* changeAndReload(pending.key, (current) =>
        withReadPosition(current, pending.key, answer.success.lastReadSequence),
      );
    });

  /**
   * Takes a mark unread of channel `key`, the server's answer to one posted
   * here or the room's `ChannelUnread` notice, by its `markId`
   * (`ownUnreadMarks.ts`): the second arrival of a mark posted here is
   * dropped, the first is taken without starting a hold, and a notice of
   * a mark from another computer holds the channel if it is on screen.
   */
  const takeUnread = (
    key: ChannelKey,
    markId: string,
    position: UnreadPosition,
    from: "answer" | "notice",
  ) =>
    Effect.gen(function* () {
      const arrival = yield* Ref.modify(ownMarks, (marks) => arrivalOf(marks, markId));
      if (arrival === "repeat") {
        return;
      }
      const startsHold = arrival === "elsewhere" && from === "notice";
      yield* changeAndReload(key, (current) =>
        withMarkedUnread(current, key, position, startsHold, markId),
      );
    });

  /**
   * Posts "mark unread from `messageId`" for channel `key`, as mark
   * `markId`. The answer goes through {@link takeUnread}, as the room's echo
   * of it does; a failure rolls back the optimistic unread state and ends the
   * hold, so the channel returns to its previous read state, and is logged in
   * a fixed sentence.
   */
  const postUnread = (key: ChannelKey, messageId: string, markId: string) =>
    Effect.gen(function* () {
      const token = yield* tokenOf(key.accountId);
      if (token === undefined) {
        yield* changeAndReload(key, (current) => withMarkUnreadFailed(current, key, markId));
        return;
      }
      yield* Ref.update(ownMarks, (marks) => withOwnUnreadMark(marks, markId));
      const answer = yield* server
        .markChannelUnread(token, key.workspaceId, key.channelId, messageId, markId)
        .pipe(Effect.result);
      if (Result.isFailure(answer)) {
        yield* Effect.logWarning(
          `Marking a channel unread failed: ${describeFailure(answer.failure)}`,
        );
        if (answer.failure instanceof NotSignedIn) {
          yield* checkAccountsLater;
        }
        yield* changeAndReload(key, (current) => withMarkUnreadFailed(current, key, markId));
        return;
      }
      yield* takeUnread(key, markId, answer.success, "answer");
    });

  /**
   * The window's "Mark unread" on message `messageId` of channel `key`:
   * only for the channel on screen, one the person is in (it has read
   * state). Applies `optimistic` (if known from loaded messages) and holds
   * the visit unread at once, so the sidebar count and "NEW" line appear
   * immediately while the mark is out; replaces any waiting mark.
   */
  const markUnread = (key: ChannelKey, messageId: string, optimistic?: OptimisticUnreadPosition) =>
    Effect.gen(function* () {
      const onScreen = yield* channels.onScreen;
      if (onScreen === undefined || !isSameChannel(onScreen, key)) {
        yield* Effect.logWarning(
          "The window marked unread a channel that is not on screen or not joined; nothing was done.",
        );
        return;
      }
      const markKey = channelKeyText(key);
      const markId = yield* Effect.sync(() => crypto.randomUUID());
      const queued = yield* Effect.gen(function* () {
        const current = yield* Ref.get(state);
        if (readStateOf(current, key) === undefined) {
          return false;
        }
        yield* Ref.set(state, withOptimisticMarkUnread(current, key, markId, optimistic));
        pendingMarks.set(markKey, { kind: "unread", key, messageId, markId });
        yield* settle;
        yield* publish;
        yield* tellWatched;
        return true;
      }).pipe(Semaphore.withPermit(lock));
      if (!queued) {
        yield* Effect.logWarning(
          "The window marked unread a channel that is not on screen or not joined; nothing was done.",
        );
        return;
      }
      yield* coalesced(`mark ${markKey}`, postMark(markKey));
    });

  /**
   * Settles the channel on screen (`settleVisit`): decides its "NEW" line
   * and marks it read, when it can be. Nothing while the account has no
   * `signed-in` token, so nothing is shown read that could not be posted;
   * the change that signs it in settles again. Runs inside {@link change}.
   */
  const settle = Effect.gen(function* () {
    const onScreen = yield* channels.onScreen;
    if (onScreen === undefined || onScreen.token === undefined) {
      return;
    }
    const mark = yield* Ref.modify(state, (current) => {
      const settled = settleVisit(current);
      return [settled.mark, settled.state] as const;
    });
    if (mark === undefined) {
      return;
    }
    const markKey = channelKeyText(mark.key);
    const waiting = pendingMarks.get(markKey);
    pendingMarks.set(markKey, {
      kind: "read",
      key: mark.key,
      sequence: Math.max(mark.sequence, waiting?.kind === "read" ? waiting.sequence : 0),
    });
    yield* coalesced(`mark ${markKey}`, postMark(markKey));
  });

  /**
   * Asks the server again for the read state of a workspace, with the
   * account's `signed-in` token; at most one more request while one is out.
   */
  const reload = (accountId: string, workspaceId: string): Effect.Effect<void> =>
    coalesced(
      `sequences ${workspaceKey(accountId, workspaceId)}`,
      Effect.gen(function* () {
        const token = yield* tokenOf(accountId);
        if (token === undefined) {
          return;
        }
        const startedAt = yield* startSequences;
        const answer = yield* server.listChannelSequences(token, workspaceId).pipe(Effect.result);
        if (Result.isFailure(answer)) {
          yield* Effect.logWarning(
            `Loading the channels' read state failed: ${describeFailure(answer.failure)}`,
          );
          if (answer.failure instanceof NotSignedIn) {
            yield* checkAccountsLater;
          }
          return;
        }
        yield* sequencesRead(accountId, workspaceId, answer.success, startedAt);
      }),
    );

  /** The number of a `channel-sequences` request about to start (`startSequencesRead`). */
  const startSequences = Ref.modify(state, startSequencesRead);

  const sequencesRead = (
    accountId: string,
    workspaceId: string,
    answer: ChannelSequences,
    startedAt: number,
  ) =>
    changeStateWhen(
      Effect.gen(function* () {
        // Check active account + rail membership inside `lock` so an in-flight
        // catch-up from a previous account can never re-insert unread counts
        // after `workspacesChanged` has switched accounts and pruned them.
        const workspacesView = yield* workspaces.view;
        const activeAccountId = activeAccountIdOf(workspacesView);
        const inRail =
          activeAccountId === accountId &&
          workspacesView.accounts.some(
            (list) =>
              list.accountId === accountId &&
              list.workspaces.some((workspace) => workspace.id === workspaceId),
          );
        if (!inRail) {
          return undefined;
        }
        return (current) =>
          withSequencesAnswer(current, accountId, workspaceId, answer.channels, startedAt);
      }),
    );

  /** Sends the newest notification setting waiting for `notifyKey`, if any. */
  const postNotify = (notifyKey: string) =>
    Effect.gen(function* () {
      const pending = pendingNotifies.get(notifyKey);
      pendingNotifies.delete(notifyKey);
      if (pending === undefined) {
        return;
      }
      const { key, setting } = pending;
      notifiesOut.set(notifyKey, { setting, reloaded: false });
      const answer = yield* channels.runChannelAction(
        key.accountId,
        key.workspaceId,
        key.channelId,
        (token) => server.setChannelNotify(token, key.workspaceId, key.channelId, setting),
      );
      const out = notifiesOut.get(notifyKey);
      notifiesOut.delete(notifyKey);
      if (Option.isNone(answer)) {
        // `Channels` showed why and logged it.
        yield* changeState((current) => withNotifyFailed(current, key, setting));
        return;
      }
      yield* changeState((current) =>
        withNotifyConfirmed(
          withNotifySaved(current, key, setting, answer.value.setting),
          key.accountId,
          key.workspaceId,
        ),
      );
      // The room's echo of this very change may have come first and asked
      // for the workspace's answer already: one reload per change.
      if (out?.reloaded !== true) {
        yield* reloadAfterNotifyChange(key);
      }
    });

  /**
   * After a change of a channel's setting the server confirmed (its answer
   * to a save, or the room's notice): asks for the workspace's answer
   * again, coalesced. An answer whose request started before the change
   * (a catch-up, a live check, still out) brings no setting
   * (`withNotifyConfirmed`, `withSequencesAnswer`), so it cannot put the
   * old one back; this one, started after, brings the server's, and lists
   * a channel joined since the last answer with its setting.
   */
  const reloadAfterNotifyChange = (key: ChannelKey) => reload(key.accountId, key.workspaceId);

  /**
   * The window chose `setting` for channel `key`: shown at once, then sent,
   * only while `key` is in the list on screen (a late click does nothing).
   */
  const setChannelNotify = (key: ChannelKey, setting: ChannelNotify) =>
    Effect.gen(function* () {
      const list = yield* channels.listOnScreen;
      if (
        list === undefined ||
        list.accountId !== key.accountId ||
        list.workspaceId !== key.workspaceId ||
        !list.channelIds.includes(key.channelId)
      ) {
        yield* Effect.logWarning(
          "The window set notifications for a channel that is not on screen; nothing was done.",
        );
        return;
      }
      yield* changeState((current) => withNotifyPending(current, key, setting));
      const notifyKey = channelKeyText(key);
      pendingNotifies.set(notifyKey, { key, setting });
      yield* coalesced(`notify ${notifyKey}`, postNotify(notifyKey));
    });

  /** Drops the read state of every workspace no longer in the active account's rail. */
  const workspacesChanged = changeStateWhen(
    Effect.gen(function* () {
      const workspacesView = yield* workspaces.view;
      const activeAccountId = activeAccountIdOf(workspacesView);
      const keep = new Set(
        activeAccountId === null
          ? []
          : workspacesView.accounts
              .filter((list) => list.accountId === activeAccountId)
              .flatMap((list) =>
                list.workspaces.map((workspace) => workspaceKey(list.accountId, workspace.id)),
              ),
      );
      return (current) => onlyWorkspaces(current, keep);
    }),
  );

  /**
   * The channels that left or entered the list on screen, in the same
   * workspace: left, hidden or gone (`removed`), or joined / restored after a
   * failed optimistic hide or leave (`added`). Only a change of a list seen
   * before counts, so a list still loading, or a cached one older than the
   * server's answer, drops nothing it never held. Runs under `lock`.
   */
  const listChanges = Effect.gen(function* () {
    const list = yield* channels.listOnScreen;
    const before = listSeen;
    listSeen = list;
    if (
      list === undefined ||
      before === undefined ||
      before.accountId !== list.accountId ||
      before.workspaceId !== list.workspaceId
    ) {
      return undefined;
    }
    const now = new Set(list.channelIds);
    const prev = new Set(before.channelIds);
    return {
      accountId: list.accountId,
      workspaceId: list.workspaceId,
      removed: before.channelIds.filter((id) => !now.has(id)),
      added: list.channelIds.filter((id) => !prev.has(id)),
    };
  });

  /** Follows the channel on screen and its list, and settles it. */
  const channelsChanged = Effect.gen(function* () {
    const reloadTarget = yield* Effect.gen(function* () {
      const onScreen = yield* channels.onScreen;
      const diff = yield* listChanges;
      const current = yield* Ref.get(state);
      const next = withChannelOnScreen(current, onScreen);
      const trimmed =
        diff === undefined || diff.removed.length === 0
          ? next
          : withoutChannels(next, diff.accountId, diff.workspaceId, diff.removed);
      yield* Ref.set(state, trimmed);
      yield* settle;
      yield* publish;
      yield* tellWatched;
      const missingAdded =
        diff !== undefined &&
        trimmed.workspaces.has(workspaceKey(diff.accountId, diff.workspaceId)) &&
        diff.added.some(
          (channelId) =>
            readStateOf(trimmed, {
              accountId: diff.accountId,
              workspaceId: diff.workspaceId,
              channelId,
            }) === undefined,
        );
      return missingAdded && diff !== undefined
        ? { accountId: diff.accountId, workspaceId: diff.workspaceId }
        : undefined;
    }).pipe(Semaphore.withPermit(lock));
    if (reloadTarget !== undefined) {
      yield* reload(reloadTarget.accountId, reloadTarget.workspaceId);
    }
  });

  // Run inside the followed services' changes, so the work goes to its
  // own fiber: it never holds up the change that ran it.
  yield* workspaces.follow(coalesced("workspaces", workspacesChanged));
  yield* channels.follow(Effect.forkIn(channelsChanged, scope).pipe(Effect.asVoid));
  yield* workspacesChanged;
  yield* channelsChanged;

  return Unread.of({
    view,
    watched: Ref.get(state).pipe(Effect.map(watchedChannel)),
    watchedThread: Ref.get(state).pipe(Effect.map(watchedThreadChannel)),
    follow: (follower) => Ref.update(followers, (current) => [...current, follower]),
    followWatched: (follower) => Ref.update(watchedFollowers, (current) => [...current, follower]),
    startSequencesRead: startSequences,
    sequencesRead,
    // An account id is the person's user id: their own messages never count.
    channelMessage: (key, notice) =>
      changeAndReload(key, (current) => withChannelMessage(current, key, notice, key.accountId)),
    // The workspace's answer is asked again, coalesced, when the change
    // may have changed an unread or mention count (`changeTouchesCounts`).
    messagesChanged: (key, notice) =>
      Effect.gen(function* () {
        if (changeTouchesCounts(yield* Ref.get(state), key, notice, key.accountId)) {
          yield* reload(key.accountId, key.workspaceId);
        }
      }),
    channelRead: (key, lastReadSequence) =>
      changeAndReload(key, (current) => withReadPosition(current, key, lastReadSequence)),
    channelUnread: (key, notice) => takeUnread(key, notice.markId, notice, "notice"),
    markUnread,
    channelNotifyChanged: (key, setting) =>
      Effect.gen(function* () {
        const notifyKey = channelKeyText(key);
        const out = notifiesOut.get(notifyKey);
        // The room's echo of a change this computer is sending, before its
        // answer: this asks for the workspace's answer, and the answer
        // then does not (`postNotify`).
        const echoOfOneOut = out !== undefined && out.setting === setting;
        if (echoOfOneOut) {
          notifiesOut.set(notifyKey, { setting, reloaded: true });
        }
        // The room's echo of a change this computer made and saw answered
        // (the save's answer reloaded already): the setting held matches
        // and nothing is pending, so it asks for no second answer.
        const echoed =
          (echoOfOneOut && out.reloaded) ||
          (!echoOfOneOut &&
            isNotifySettled(yield* Ref.get(state), key, setting) &&
            !pendingNotifies.has(notifyKey));
        yield* changeState((current) =>
          withNotifyConfirmed(
            withChannelNotify(current, key, setting),
            key.accountId,
            key.workspaceId,
          ),
        );
        if (!echoed) {
          yield* reloadAfterNotifyChange(key);
        }
      }),
    notifyOf: (key) => Ref.get(state).pipe(Effect.map((current) => heldNotifyOf(current, key))),
    setChannelNotify,
    reloadCounts: reload,
    windowFocusChanged: (focused) => changeState((current) => withFocus(current, focused)),
    shownPageChanged: (page) => changeState((current) => withShownPage(current, page)),
  });
});

export class Unread extends Context.Service<
  Unread,
  {
    readonly view: Effect.Effect<UnreadView>;
    /**
     * The channel the person is looking at (`watchedChannel`): on screen,
     * its page shown, the window focused. For `Notifications`, which shows
     * nothing for a message there, by the same facts that mark it read.
     */
    readonly watched: Effect.Effect<ChannelKey | undefined>;
    /**
     * The channel whose open thread the person is looking at
     * (`watchedThreadChannel`): as {@link watched}, or with the thread
     * shown alone (Home's Threads view). For `Messages`, which marks the
     * open thread seen by it.
     */
    readonly watchedThread: Effect.Effect<ChannelKey | undefined>;
    /**
     * Runs `follower` after every change of the view, right after the
     * window is told: for `Notifications`, which keeps the Dock's badge.
     * It runs inside the change, so it must not wait; it forks its work.
     */
    follow(follower: Effect.Effect<void>): Effect.Effect<void>;
    /**
     * Runs `follower` whenever {@link watched} changes: for `Messages`,
     * which marks the open thread seen by the same facts. It runs inside
     * the change, so it must not wait; it forks its work.
     */
    followWatched(follower: Effect.Effect<void>): Effect.Effect<void>;
    /**
     * For `Live`: the number of a `channel-sequences` request it is about
     * to send (`startSequencesRead`), which goes with its answer to
     * `sequencesRead`.
     */
    readonly startSequencesRead: Effect.Effect<number>;
    /**
     * For `Live`: a `channel-sequences` answer for `workspaceId` through
     * `accountId`, as the catch-up fetched it, with the number its request
     * started at. It replaces the workspace's read state, except where
     * what is held is newer (`withSequencesAnswer`).
     */
    sequencesRead(
      accountId: string,
      workspaceId: string,
      answer: ChannelSequences,
      startedAt: number,
    ): Effect.Effect<void>;
    /** For `Live`: the room said channel `key` has a new message. */
    channelMessage(key: ChannelKey, notice: LiveChannelMessage): Effect.Effect<void>;
    /**
     * For `Live`: messages of channel `key` changed (an edit or a delete).
     * When the change added a mention that may be the person's, took one
     * away, or deleted a message a count may have counted, the workspace's
     * counts are asked again (`changeTouchesCounts`).
     */
    messagesChanged(key: ChannelKey, notice: LiveMessagesChanged): Effect.Effect<void>;
    /** For `Live`: the person read channel `key` up to `lastReadSequence`, maybe elsewhere. */
    channelRead(key: ChannelKey, lastReadSequence: number): Effect.Effect<void>;
    /**
     * For `Live`: the person marked channel `key` unread, here or
     * elsewhere: its position moves back, with the server's counts
     * (`withMarkedUnread`), unless it is the echo of a mark posted here
     * whose answer was taken already (`ownUnreadMarks.ts`).
     */
    channelUnread(key: ChannelKey, notice: LiveChannelUnread): Effect.Effect<void>;
    /**
     * For the window: "Mark unread" on message `messageId` of channel `key`,
     * the channel on screen. It stays unread there until the person leaves
     * it or sends a message in it (`holdUnread` in `unreadLists.ts`).
     */
    markUnread(
      key: ChannelKey,
      messageId: string,
      optimistic?: OptimisticUnreadPosition,
    ): Effect.Effect<void>;
    /** For `Live`: the person's own setting for channel `key` is now `setting`, maybe set elsewhere. */
    channelNotifyChanged(key: ChannelKey, setting: ChannelNotify): Effect.Effect<void>;
    /**
     * For `Notifications`: what is known of the person's own setting for
     * channel `key`, a change not yet answered included (`HeldNotify`).
     */
    notifyOf(key: ChannelKey): Effect.Effect<HeldNotify>;
    /**
     * For the window: sets the person's own setting for channel `key` of
     * the list on screen, shown at once and put back if the server refuses
     * (the channels' notice then says why).
     */
    setChannelNotify(key: ChannelKey, setting: ChannelNotify): Effect.Effect<void>;
    /**
     * For `SlackReads`: asks the server again for the workspace's read
     * state, coalesced, after a read in Slack moved some of its read
     * positions (the `ChannelRead` notices do it too, while the live
     * connection is up).
     */
    reloadCounts(accountId: string, workspaceId: string): Effect.Effect<void>;
    /**
     * For `index.ts`: whether one of the app's windows has focus, from
     * Electron's own window events. With focus, and the channel's page
     * shown, the channel on screen is marked read.
     */
    windowFocusChanged(focused: boolean): Effect.Effect<void>;
    /**
     * For the window: what it shows (`ShownPage`): the channel's page,
     * its open thread alone, or another page (Members) of the workspace.
     * Only the window knows which page it shows; it cannot claim focus
     * with it.
     */
    shownPageChanged(page: ShownPage): Effect.Effect<void>;
  }
>()("@zeke/desktop/Unread") {
  static readonly layer = Layer.effect(Unread, makeUnread);
}
