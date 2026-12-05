import { canDeleteMessage, type MessagesViewEncoded, NotSignedIn } from "@zeke/shared";
import { Clock, Effect, Ref, Result, type Scope, Semaphore } from "effect";
import type { Accounts, SignedInSession } from "../accounts/Accounts.ts";
import { describeFailure } from "../accounts/accountSessions.ts";
import type { Cache } from "../cache/Cache.ts";
import type { UnsentMessage } from "../cache/unsentMessages.ts";
import { type ChannelKey, channelKeyText, isSameChannel } from "../channelKey.ts";
import type { ChannelOnScreen } from "../channels/channelLists.ts";
import type { Channels } from "../channels/Channels.ts";
import type { ServerApi } from "../ServerApi.ts";
import type { Unread } from "../unread/Unread.ts";
import type { Workspaces } from "../workspaces/Workspaces.ts";
import { keepLatestKnownOf } from "./latestKnown.ts";
import { followLinkPreviewSwitches, type LinkPreviewSwitches } from "./linkPreviewSwitches.ts";
import { keepDeletesOf } from "./messageDeletes.ts";
import { keepEditsOf } from "./messageEdits.ts";
import { keepLinkPreviewChangesOf } from "./messageLinkPreviews.ts";
import {
  type CatchUpStep,
  followChannel,
  messagesForView,
  startNewestLoad,
  withoutUnreachableReveal,
} from "./messageLists.ts";
import { keepReactionsOf } from "./messageReactions.ts";
import { reactionStateOf } from "./messagesReactionsAndPreviews.ts";
import type { MessagesState } from "./messagesState.ts";
import {
  dueRetentionChecks,
  type RetentionChecks,
  retentionCandidates,
} from "./retentionChecks.ts";
import {
  goneRowsOf,
  queueFull,
  sendQueueStatusOf,
  unsentCountsOf,
  unsentRowsFor,
} from "./sendQueue.ts";
import {
  settleThreadSeen,
  type ThreadMark,
  threadMarkKey,
  withThreadMarkAnswered,
  withThreadMarkFailed,
  withWatchedChanged,
} from "./threadSeen.ts";
import { messagePageSize } from "@zeke/shared";

/**
 * How many of a channel's saved deletes that did not reach Slack show when
 * it opens: the newest, enough for a person's own, bounded.
 */
const slackNotDeletedShown = 20;

/**
 * The view builder, thread-seen settlement and posting, channel/account/
 * workspace lifecycle followers, moderation checks, link-preview switch
 * handling, and retention checks for `Messages`. Built inside `Messages`
 * over its state.
 */
export const makeMessagesLifecycle = (deps: {
  readonly state: Ref.Ref<MessagesState>;
  readonly accounts: Accounts["Service"];
  readonly channels: Channels["Service"];
  readonly cache: Cache["Service"];
  readonly server: ServerApi["Service"];
  readonly publishView: (view: MessagesViewEncoded) => Effect.Effect<void>;
  readonly unread: Unread["Service"];
  readonly workspaces: Workspaces["Service"];
  readonly scope: Scope.Scope;
  readonly coalesced: (name: string, work: Effect.Effect<void>) => Effect.Effect<void>;
  readonly checkAccountsLater: Effect.Effect<void>;
  readonly queueShownIn: (
    current: MessagesState,
    accountId: string,
    queue: ReadonlyArray<UnsentMessage>,
  ) => ReadonlyArray<UnsentMessage>;
  readonly isTokenDoubted: (token: string) => boolean;
  readonly isPaused: (key: { readonly accountId: string; readonly workspaceId: string }) => boolean;
  readonly hasSavedNotShown: (clientMessageId: string) => boolean;
  readonly failedOnce: () => ReadonlySet<string>;
  readonly settleSavedSends: Effect.Effect<void>;
  readonly endEmptyPauses: Effect.Effect<void>;
  readonly forgetLeftAnswers: Effect.Effect<void>;
  readonly reconcileAccounts: (
    listed: ReadonlyArray<{ readonly id: string }>,
    kept: ReadonlySet<string>,
    sessions: ReadonlyArray<SignedInSession>,
  ) => Effect.Effect<void>;
  readonly runCheck: (step: CatchUpStep | undefined) => Effect.Effect<void>;
  readonly stopCachedPasses: (isGone: (key: string) => boolean) => Effect.Effect<void>;
}) =>
  Effect.gen(function* () {
    const {
      state,
      accounts,
      channels,
      cache,
      server,
      publishView,
      unread,
      workspaces,
      scope,
      coalesced,
      checkAccountsLater,
      queueShownIn,
      isTokenDoubted,
      isPaused,
      hasSavedNotShown,
      failedOnce,
      settleSavedSends,
      endEmptyPauses,
      forgetLeftAnswers,
      reconcileAccounts,
      runCheck,
      stopCachedPasses,
    } = deps;

    // Changes of channel run one at a time, so the last applies the newest
    // channel. Nothing that holds it calls another service's actions.
    const followLock = yield* Semaphore.make(1);
    // The newest mark of each thread waiting for its post, by
    // `threadMarkKey` (the rules of marking are in `threadSeen.ts`).
    const pendingThreadPosts = new Map<string, ThreadMark>();
    // Whether the person may delete others' messages in the channel on
    // screen (named by `channelKeyText`): their role in its workspace and the
    // channel's kind pass `canDeleteMessage` for a message they did not
    // write. Read from what `Workspaces` and `Channels` already hold, again
    // whenever either changes (`refreshModeration`), never with a request.
    // With it, whether a message from Slack may be changed there from Zeke:
    // `false` once the list says the channel is not synced with Slack.
    // And `slackModerated`: they moderate (`moderates`) and the channel is
    // synced with Slack, where their delete of another's message goes to
    // Slack first, on the server, and a message from Slack is theirs to
    // delete too.
    let moderation:
      | {
          readonly key: string;
          readonly moderates: boolean;
          readonly slackWritable: boolean;
          readonly slackModerated: boolean;
        }
      | undefined;

    /** Whether the person may delete others' messages in `key`, as last read (`moderation`). */
    const moderatesIn = (key: ChannelKey) =>
      moderation !== undefined && moderation.key === channelKeyText(key) && moderation.moderates;

    /**
     * Whether a message from Slack may be changed from Zeke in `key`: not
     * once the channel's list says it is no longer synced with Slack (its
     * link turned off, its Slack channel closed); unknown (a list read from
     * the cache) leaves it to the server.
     */
    const slackWritableIn = (key: ChannelKey) =>
      moderation === undefined ||
      moderation.key !== channelKeyText(key) ||
      moderation.slackWritable;

    /** Whether the person moderates `key` and it is synced with Slack (`moderation`). */
    const slackModeratedIn = (key: ChannelKey) =>
      moderation !== undefined &&
      moderation.key === channelKeyText(key) &&
      moderation.slackModerated;

    /**
     * Reads again whether the person may delete others' messages in the
     * channel on screen (see `moderation`), from the role `Workspaces` holds
     * and the channel's kind in the list `Channels` holds (a channel only
     * viewed is a channel); unknown counts as no. Returns whether it changed.
     */
    const refreshModeration = Effect.gen(function* () {
      const target = (yield* Ref.get(state)).channel?.target;
      if (target === undefined) {
        const changed = moderation !== undefined;
        moderation = undefined;
        return changed;
      }
      const role = (yield* workspaces.view).accounts
        .find((account) => account.accountId === target.accountId)
        ?.workspaces.find((workspace) => workspace.id === target.workspaceId)?.role;
      const listed = (yield* channels.view).workspace;
      const onList =
        listed !== null &&
        listed.accountId === target.accountId &&
        listed.workspaceId === target.workspaceId
          ? (listed.channels.find((channel) => channel.id === target.channelId) ??
            (listed.viewedChannel?.id === target.channelId ? listed.viewedChannel : undefined))
          : undefined;
      // In a channel synced with Slack a moderator's delete goes to Slack
      // first (`slackModeratorDeleteRefusals` when Slack or Zeke cannot).
      const synced =
        onList?.slack === undefined
          ? undefined
          : onList.slack !== null && onList.slack.synced !== false;
      const moderates =
        role !== undefined &&
        onList !== undefined &&
        canDeleteMessage({
          isAuthor: false,
          role,
          kind: onList.conversation === null ? "channel" : "conversation",
        });
      const slackModerated = moderates && synced === true;
      const key = channelKeyText(target);
      const slackWritable = synced !== false;
      const changed =
        moderation?.key !== key ||
        moderation.moderates !== moderates ||
        moderation.slackWritable !== slackWritable ||
        moderation.slackModerated !== slackModerated;
      moderation = { key, moderates, slackWritable, slackModerated };
      return changed;
    });

    // The messages in the view are stored already encoded (see
    // `messageLists.ts`), so the view is built without encoding thousands of
    // messages again after every change.
    const view: Effect.Effect<MessagesViewEncoded> = Effect.gen(function* () {
      const current = yield* Ref.get(state);
      const unsent = yield* cache.allUnsent;
      const { accounts: listed } = yield* accounts.view;
      const target = current.channel?.target;
      let channel: MessagesViewEncoded["channel"] = null;
      if (target !== undefined) {
        const queue = queueShownIn(
          current,
          target.accountId,
          unsent.filter((entry) => entry.accountId === target.accountId),
        );
        const authorName = listed.find((account) => account.id === target.accountId)?.name ?? "";
        // Waiting for the account's sign-in to be confirmed: being checked,
        // or refused with a 401 and not confirmed again yet.
        const unconfirmed =
          (target.token === undefined && target.accountChecking) ||
          (target.token !== undefined &&
            (current.refusedTokens.has(target.token) || isTokenDoubted(target.token)));
        // Offline: the last send got no answer, or the account could not be
        // confirmed with the server (not while its check is still out).
        const offline =
          current.offline.has(target.accountId) ||
          (target.token === undefined && !target.accountChecking);
        channel = messagesForView(current, {
          rows: unsentRowsFor(queue, target, current.sending, failedOnce(), authorName),
          moderates: moderatesIn(target),
          slackWritable: slackWritableIn(target),
          slackModerated: slackModeratedIn(target),
          // The workspace's "Show link previews" off: no message shows one.
          linkPreviewsOff:
            (yield* workspaces.view).accounts
              .find((account) => account.accountId === target.accountId)
              ?.workspaces.find((workspace) => workspace.id === target.workspaceId)
              ?.linkPreviews === false,
          sendQueueStatus: sendQueueStatusOf({
            offline,
            unconfirmed,
            queueUnread: yield* cache.queueUnread(target.accountId),
          }),
          // Editing and deleting need the server: the same facts, without the queue's.
          editAvailability: unconfirmed ? "unconfirmed" : offline ? "offline" : "available",
          queueFull: queueFull(queue, target),
          savedOnComputer: !(yield* cache.unsentNotSaved).has(target.accountId),
          // A pause ends once nothing waits there (`endEmptyPauses`).
          sendingPaused: isPaused(target),
        });
      }
      // A queue kept for an account that lost its sign-in is never shown
      // until that account signs in again.
      const shown = new Set(
        listed.filter((account) => account.status !== "signed-out").map((account) => account.id),
      );
      const uncheckedAccounts: Array<string> = [];
      for (const account of listed) {
        if (yield* cache.queueUnread(account.id)) {
          uncheckedAccounts.push(account.id);
        }
      }
      return {
        _tag: "MessagesView",
        channel,
        // A saved send waiting to be shown is sent: no count, no warning.
        unsentCounts: unsentCountsOf(
          unsent.filter((entry) => !hasSavedNotShown(entry.clientMessageId)),
        ),
        goneUnsent: goneRowsOf(unsent, shown, yield* channels.listOnScreen),
        uncheckedAccounts,
        notice: current.notice,
      };
    });

    /**
     * Settles the open thread (`settleThreadSeen`: a mark due now is shown),
     * tells the window, and posts the mark. Every change that reaches the
     * window passes here. `watched` is read just before the state changes: should it
     * change in between, `Unread` runs `followWatched` after, which settles
     * again, so a stale read only delays a mark by that one change.
     */
    const settleAndPublish: Effect.Effect<void> = Effect.gen(function* () {
      const watched = yield* unread.watched;
      const mark = yield* Ref.modify(state, (current) => {
        // A target whose message did not come with the newest messages is not waited for.
        const settled = settleThreadSeen(withoutUnreachableReveal(current), watched);
        return [settled.mark, settled.state] as const;
      });
      yield* publishView(yield* view);
      if (mark !== undefined) {
        const markKey = threadMarkKey(mark.key, mark.parentMessageId);
        const waiting = pendingThreadPosts.get(markKey);
        if (waiting === undefined || waiting.sequence < mark.sequence) {
          pendingThreadPosts.set(markKey, mark);
        }
        yield* coalesced(`thread ${markKey}`, postThreadMark(markKey));
      }
    });

    // Every change goes through these, which tell the window.
    const modifyState = <A>(modify: (current: MessagesState) => readonly [A, MessagesState]) =>
      Ref.modify(state, modify).pipe(Effect.tap(() => settleAndPublish));
    const updateState = (update: (current: MessagesState) => MessagesState) =>
      modifyState((current) => [undefined, update(current)] as const);
    const setNotice = (notice: string | null) => updateState((current) => ({ ...current, notice }));

    /** Posts the newest mark waiting for `markKey`, if any (see `threadSeen.ts`). */
    const postThreadMark = (markKey: string) =>
      Effect.gen(function* () {
        const mark = pendingThreadPosts.get(markKey);
        pendingThreadPosts.delete(markKey);
        if (mark === undefined) {
          return;
        }
        const session = (yield* accounts.signedInSessions).find(
          (candidate) => candidate.accountId === mark.key.accountId,
        );
        const answer =
          session === undefined
            ? undefined
            : yield* server
                .markThreadRead(
                  session.token,
                  mark.key.workspaceId,
                  mark.key.channelId,
                  mark.parentMessageId,
                  mark.sequence,
                )
                .pipe(Effect.result);
        if (answer === undefined || Result.isFailure(answer)) {
          if (answer !== undefined) {
            yield* Effect.logWarning(
              `Marking a thread seen failed: ${describeFailure(answer.failure)}`,
            );
            if (answer.failure instanceof NotSignedIn) {
              yield* checkAccountsLater;
            }
          }
          // Undone, and not posted again until the next trigger. A newer mark
          // of the same thread that waited for this post is dropped, and its
          // shown mark with it (`withThreadMarkFailed`): it never reached the
          // server either.
          pendingThreadPosts.delete(markKey);
          yield* updateState((current) => withThreadMarkFailed(current, mark));
          return;
        }
        const { lastSeenSequence } = answer.success;
        yield* cache.saveThreadSeen(mark.key, mark.parentMessageId, lastSeenSequence);
        yield* updateState((current) => withThreadMarkAnswered(current, mark, lastSeenSequence));
      });

    /**
     * Reads the channel on screen again with a fresh newest page, which
     * replaces its run in the state too, when `runDropped` says the cache
     * dropped its run (a link preview switch turned back on, "Keep
     * messages"). Nothing when no channel is on screen.
     */
    const reloadOnScreenIf = (runDropped: (target: ChannelOnScreen) => boolean) =>
      Effect.gen(function* () {
        const target = (yield* Ref.get(state)).channel?.target;
        if (target === undefined || !runDropped(target)) {
          return;
        }
        const load = yield* modifyState(startNewestLoad);
        if (load !== undefined) {
          yield* Effect.forkIn(runCheck({ kind: "newest", ...load, fresh: true }), scope);
        }
      });

    /**
     * The workspaces' "Show link previews" switches as last seen
     * (`linkPreviewSwitches.ts`). A workspace whose switch turns back on
     * drops every cached run of its channels (`Cache.emptyRun`: the next
     * open loads each channel from the server, with its previews) and reads
     * the channel on screen again with a fresh newest page, which replaces
     * its run. Rare (an owner or admin's switch), and the simplest way to be
     * sure no message keeps a read made while it was off. Returns whether a
     * switch moved, which the window must hear (a message's previews are
     * left out of the view while off).
     *
     * A load answered with a read made while the switch was off can still
     * save a channel's run after this drop (one out at that moment): its
     * messages then show no preview until they next change. Accepted: it
     * needs a load in flight across an owner's switch.
     */
    let linkPreviewSwitches: LinkPreviewSwitches | undefined;
    const followSwitches = Effect.gen(function* () {
      const { accounts: listed } = yield* workspaces.view;
      const { switches, turnedOn, changed } = followLinkPreviewSwitches(
        linkPreviewSwitches,
        listed,
      );
      linkPreviewSwitches = switches;
      if (turnedOn.length === 0) {
        return changed;
      }
      for (const { accountId, workspaceId } of turnedOn) {
        for (const channel of yield* cache.channels(accountId, workspaceId)) {
          yield* cache.emptyRun({ accountId, workspaceId, channelId: channel.id });
        }
      }
      yield* reloadOnScreenIf((target) =>
        turnedOn.some(
          (workspace) =>
            workspace.accountId === target.accountId &&
            workspace.workspaceId === target.workspaceId,
        ),
      );
      return changed;
    });

    /**
     * "Keep messages": the workspaces due a check (`retentionChecks.ts`)
     * have every cached run that still holds a message past what its
     * channel keeps dropped (`Cache.dropRunsPastRetention`), so that text
     * leaves the disk although the catch-up of changes has not reached it
     * (offline, or closed since the server deleted it). The channel on
     * screen, when its run went, reads a fresh newest page, which replaces
     * its run in the state too, as for a link preview switch turned back on.
     * Coalesced: the triggers are every change of the workspaces and of the
     * channels.
     */
    let retentionChecks: RetentionChecks = new Map();
    const holdToRetention = Effect.gen(function* () {
      const { accounts: listed } = yield* workspaces.view;
      const channelsShown = (yield* channels.view).workspace;
      const now = yield* Clock.currentTimeMillis;
      const { due, checks } = dueRetentionChecks(
        retentionChecks,
        retentionCandidates(listed, channelsShown),
        now,
      );
      retentionChecks = checks;
      for (const { accountId, workspaceId } of due) {
        const dropped = yield* cache.dropRunsPastRetention(accountId, workspaceId, now);
        yield* reloadOnScreenIf(
          (target) =>
            target.accountId === accountId &&
            target.workspaceId === workspaceId &&
            dropped.includes(target.channelId),
        );
      }
    });
    const checkRetention = coalesced("retention", holdToRetention);

    /** The list on screen the window was last told of (see `channelChanged`). */
    let lastListKey = "";

    /**
     * Follows the channel on screen. `Channels` runs it inside each of its
     * changes, which are many, so it tells the window only when something
     * changed, and the load it starts runs in the background.
     */
    const channelChanged = Effect.gen(function* () {
      const onScreen = yield* channels.onScreen;
      // Only another channel opens from the cache; this runs under the lock,
      // so the state cannot change before `followChannel` reads it.
      const shown = (yield* Ref.get(state)).channel?.target;
      const opens =
        onScreen !== undefined && (shown === undefined || !isSameChannel(shown, onScreen));
      const cached = opens ? yield* cache.newestMessages(onScreen, messagePageSize) : undefined;
      const cachedNotDeleted = opens
        ? yield* cache.slackNotDeleted(onScreen, slackNotDeletedShown)
        : [];
      const [started, changed] = yield* Ref.modify(state, (current) => {
        const [load, next] = followChannel(current, onScreen, cached, cachedNotDeleted);
        return [[load, next !== current] as const, next];
      });
      // "Messages not sent" shows the refused messages of the conversations
      // out of the list on screen, so a change of the list is news for the
      // window too.
      const list = yield* channels.listOnScreen;
      const listKey =
        list === undefined
          ? ""
          : JSON.stringify([list.accountId, list.workspaceId, list.channelIds]);
      const listChanged = listKey !== lastListKey;
      lastListKey = listKey;
      const rightsChanged = yield* refreshModeration;
      if (changed) {
        // A channel that left the screen: its saved sends leave the queue.
        yield* settleSavedSends;
      }
      if (changed || listChanged || rightsChanged) {
        yield* settleAndPublish;
      }
      if (started !== undefined) {
        yield* Effect.forkIn(runCheck(started), scope);
      }
      yield* checkRetention;
    }).pipe(Semaphore.withPermit(followLock));

    /**
     * Follows the accounts. What is noted about an account that is gone or
     * signed out (each channel's latest sequence) is forgotten, so it does
     * not grow with every account that ever signed in this run. Every listed
     * account has its queue read (the cache reads it from the file once),
     * signed out ones too: Settings' Accounts section counts a queue kept for an
     * account that lost its sign-in, which Remove deletes; nothing of it is
     * shown in a channel, or sent, without a `signed-in` session. A token
     * refused with a 401 that `Accounts` has since confirmed may send by
     * itself again, once (`followRefusals`). Each `signed-in` account sends what waits: an account
     * confirmed again is a connection back. It runs inside the accounts'
     * change, so it only starts the sending, and tells the window (the
     * names and statuses in the view may have changed).
     */
    const accountsChanged = Effect.gen(function* () {
      const { accounts: listed } = yield* accounts.view;
      const kept = new Set(
        listed.filter((account) => account.status !== "signed-out").map((account) => account.id),
      );
      yield* Ref.update(state, (current) => {
        const latest = keepLatestKnownOf(current, kept);
        const edits = keepEditsOf(latest.edits, kept);
        const deletes = keepDeletesOf(latest.deletes, kept);
        const reactions = keepReactionsOf(reactionStateOf(latest), kept);
        const linkPreviewChanges = keepLinkPreviewChangesOf(latest.linkPreviewChanges, kept);
        return edits === latest.edits &&
          deletes === latest.deletes &&
          reactions.wishes === latest.reactionWishes &&
          reactions.failures === latest.reactionFailures &&
          linkPreviewChanges === latest.linkPreviewChanges
          ? latest
          : {
              ...latest,
              edits,
              deletes,
              linkPreviewChanges,
              reactionWishes: reactions.wishes,
              reactionFailures: reactions.failures,
            };
      });
      // The passes of cached changes of an account signed out or removed.
      yield* stopCachedPasses((key) => !kept.has(key.slice(0, key.indexOf(" "))));
      for (const account of listed) {
        yield* cache.unsentMessages(account.id);
      }
      const sessions = yield* accounts.signedInSessions;
      yield* reconcileAccounts(listed, kept, sessions);
      yield* settleAndPublish;
    });

    /** Registers all upstream followers and runs the initial synchronization. */
    const start = Effect.gen(function* () {
      // The channel looked at changed (focus, the page shown): a trigger, so a
      // failed mark may go again, and the open thread may be due a mark. The
      // settle runs in its own fiber: this runs inside `Unread`'s change.
      yield* unread.followWatched(
        Effect.forkIn(updateState(withWatchedChanged), scope).pipe(Effect.asVoid),
      );
      // The person's role may change (`Workspaces` reloads its list when the
      // room says the members changed): whether they may delete others'
      // messages follows. In its own fiber: this runs inside `Workspaces`' change.
      yield* workspaces.follow(
        Effect.forkIn(
          Effect.gen(function* () {
            const rightsChanged = yield* refreshModeration;
            const switchesChanged = yield* followSwitches;
            if (rightsChanged || switchesChanged) {
              yield* settleAndPublish;
            }
            yield* checkRetention;
          }),
          scope,
        ).pipe(Effect.asVoid),
      );
      // What the switches are now, from the workspaces read so far (the cache's).
      yield* followSwitches;
      // Follow every change of the channel on screen from now on, starting with the current one.
      yield* channels.follow(channelChanged);
      yield* channelChanged;
      yield* accounts.follow(accountsChanged);
      // Every change of a queue, whoever made it (a channel left, an account
      // forgotten, a write that failed), reaches the window.
      yield* cache.followUnsent(
        forgetLeftAnswers.pipe(Effect.andThen(endEmptyPauses), Effect.andThen(settleAndPublish)),
      );
      // The queues saved by an earlier run, and what can be sent at once.
      yield* accountsChanged;
    });

    return {
      view,
      settleAndPublish,
      modifyState,
      updateState,
      setNotice,
      moderatesIn,
      slackModeratedIn,
      start,
    };
  });

export type MessagesLifecycle = Effect.Success<ReturnType<typeof makeMessagesLifecycle>>;
