import {
  type ChannelView,
  type LiveChannelMessage,
  type LiveMessageReacted,
  type LiveMessagesChanged,
  type Message,
  type MessagePage,
  NotSignedIn,
  type SavedItem,
} from "@zeke/shared";
import { Clock, Context, DateTime, Deferred, Effect, Layer, Ref, Result, Semaphore } from "effect";
import { Accounts } from "../accounts/Accounts.ts";
import { describeFailure } from "../accounts/accountSessions.ts";
import { Cache } from "../cache/Cache.ts";
import { type ChannelKey, isSameChannel } from "../channelKey.ts";
import { fromChannelList } from "../channels/channelLists.ts";
import { Channels } from "../channels/Channels.ts";
import { makeCoalesced } from "../coalesced.ts";
import {
  type NotificationContent,
  notificationContent,
  type NotifyPlace,
  type NotifyRule,
  savedReminderNotificationContent,
  shouldNotifyForSavedReminder,
} from "@zeke/shared/notificationRules";
import {
  isNotificationsPaused,
  type NotificationSettingsValues,
} from "@zeke/shared/notifySettings";
import { slackAuthorNameOf } from "../messages/messageViews.ts";
import { NotificationSettings } from "../notificationSettings/NotificationSettings.ts";
import { makeMessageOpener, type OpenOutcome } from "./openMessage.ts";
import { type ChannelsCallFailure, ServerApi } from "../ServerApi.ts";
import { Unread } from "../unread/Unread.ts";
import { activeAccountIdOf } from "../workspaces/workspaceLists.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";
import {
  badgeCount,
  badgeText,
  channelsToAsk,
  isNoted,
  hasReactorNotified,
  type NotificationTarget,
  type NotifiedReactors,
  nothingInRead,
  type Noted,
  type NotifyFacts,
  notifyDecision,
  noPlacesLoads,
  type PlacesLoads,
  placeOfChannel,
  openReactionGroup,
  type ReactedMessage,
  type ReactionMemoryFacts,
  type ReadAsNothing,
  reactionContent,
  type ReactionGroups,
  reactionGroupKey,
  reactionGroupMillis,
  reactorNameIn,
  stillReacted,
  withNoted,
  withoutReactionGroup,
  wasReadAsNothing,
  withReadAsNothing,
  withReaction,
  withReactorNotified,
} from "./notificationRules.ts";

/**
 * Desktop notifications and the Dock's badge, decided in the main process
 * while the app runs; nothing is shown while it is closed. The rules, and
 * why, are at the top of `notificationRules.ts`; this file gathers the
 * facts and makes the calls.
 *
 * `Live` hands it each live `ChannelMessage` notice (`channelMessage`),
 * and each live `MessagesChanged` that says an edit newly mentioned
 * someone (`messagesChanged`), which goes through the same decision as a
 * mention in a new message, only ever as a mention, and each live `MessageReacted`
 * (`messageReacted`: someone else reacted to the person's message, which
 * only the author's connections hear), by the reaction's own rule; it
 * depends on neither `Live` nor the room. The person's settings decide
 * which notify, and how: the account's from `NotificationSettings`, and
 * the channel's own from `Unread` (`Unread.notifyOf`), both already in
 * memory, so they cost no request. What a catch-up finds never
 * comes here. The person's focus on a channel comes from `Unread`
 * (`Unread.watched`), the same facts that mark a channel read.
 *
 * Requests, never for sending or loading a channel:
 *
 * - a channel's kind and name come from what the app holds: the list on
 *   screen (`Channels.view`), else the local cache's saved list of that
 *   workspace (`Cache.channels`), else one `GET channels` for the
 *   workspace, kept in memory per account and workspace (`lookUp`). Both a
 *   notice that may notify and the Dock's badge (a channel with unread
 *   counts whose kind is not known) can send it; how often is
 *   `channelsToAsk`'s rule. Names learned for a workspace not on screen
 *   are kept as they were and can be stale (a rename) until the next
 *   lookup of that workspace.
 * - the message itself, one `messages?after=<sequence - 1>&limit=1` per
 *   notice that passed every other check (`Live.ts` shares that read with
 *   the DMs list), for its text and the server's `mentionsReader`; for a reaction, for its text, that it is still the
 *   person's and still there, that the reaction is still on it, the
 *   reactor's name (its reactions name up to ten people) and, for a
 *   reply, its thread, at most once per message per minute, one read out
 *   per message (the reactions after it within the minute are shown from
 *   that read: `openReactionGroup`; a read with nothing to notify is
 *   remembered for the minute: `withReadAsNothing`), and never for a
 *   reactor who already notified of that message (`withReactorNotified`).
 *   A read that fails is not tried again.
 *
 * A reactor the message's reactions do not name (past ten) is "Someone".
 * Reactions to one message within a minute make one notification, kept
 * in memory per account, channel and message (`withReaction`): the first
 * shows at once, each one after it within the minute replaces it in place
 * (the same notification id, so the system shows one), silently. Nothing
 * about a reaction touches the Dock's badge or unread counts.
 *
 * Every call carries a `signed-in` account's token; a 401 asks `Accounts`
 * to check the account. A click brings the window forward and selects the
 * account's workspace and the channel through `Workspaces.select` and
 * `Channels.select`, the services' own actions; then, for a plain reply,
 * opens its thread (`Messages.openThread`), and in every case asks the
 * window once to show the channel's page and, for any other message, to
 * bring it into view (`Messages.revealMessage`). A channel not in the list
 * yet waits for the list (the server's answer after the switch) up to
 * `openWaitMillis` (`openMessage.ts`); one that never comes (a conversation hidden
 * meanwhile) leaves the app where it is, and so does a selection the
 * person makes meanwhile.
 *
 * A known gap: with every window closed (macOS keeps the app running),
 * bringing the window forward does nothing; macOS activating the app may
 * open one through `index.ts`'s `activate`, which has not been seen.
 *
 * Nothing here logs a message's text, a name or an id: every log line is a
 * fixed sentence, with at most a failure's name.
 */

/** What the system offers: Electron's `Notification`, the Dock and the window. */
export class Notifier extends Context.Service<
  Notifier,
  {
    /**
     * Shows a notification, with the system's default sound unless
     * `silent`, and runs `onClick` when the person clicks it. Never fails:
     * a system that cannot show one, or that the person refused, shows
     * nothing.
     */
    show(
      content: NotificationContent,
      options: {
        readonly silent: boolean;
        /**
         * The notification's id: one shown with the id of one still shown
         * replaces it, so the system shows one. Missing: a new id.
         */
        readonly id?: string | undefined;
      },
      onClick: Effect.Effect<void>,
    ): Effect.Effect<void>;
    /** Sets the Dock's badge on macOS (`""` clears it); nothing elsewhere. */
    setBadge(text: string): Effect.Effect<void>;
    /** Brings the app's window forward: restored if minimised, shown and focused. */
    readonly bringWindowForward: Effect.Effect<void>;
  }
>()("@zeke/desktop/Notifier") {}

/** A read of the one-message page of a notice (`ServerApi.listMessagesAfter`). */
export type MessageRead = Effect.Effect<MessagePage, ChannelsCallFailure>;

/** A read of a message that had no answer: no token, a failed call, or stopped. */
const readFailed = "read-failed";

/** What a read of a message found: the message, none (gone), or no answer. */
type ReadAnswer = Message | undefined | typeof readFailed;

/** What is known of one workspace's places: the places, and its `GET channels`. */
interface PlaceMemory {
  readonly places: Map<string, NotifyPlace>;
  loads: PlacesLoads;
}

const placesKey = (accountId: string, workspaceId: string) =>
  JSON.stringify([accountId, workspaceId]);

const readFactsOf = (message: Message) => ({
  authorUserId: message.author?.userId ?? null,
  // A doc card has no event, but like a history line it never notifies.
  isHistoryLine: message.event !== null || message.docShared !== undefined,
  mentionsReader: message.mentionsReader,
  mentionChange: message.mentionChange ?? null,
});

/** Where a click on the notification of `message` takes the person: a plain reply opens its thread. */
const targetOf = (key: ChannelKey, message: Message): NotificationTarget => ({
  key,
  messageId: message.id,
  threadParentId:
    message.reply !== null && !message.reply.alsoInChannel ? message.reply.parentMessageId : null,
});

const makeNotifications = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const workspaces = yield* Workspaces;
  const channels = yield* Channels;
  const unread = yield* Unread;
  const settings = yield* NotificationSettings;
  const cache = yield* Cache;
  const server = yield* ServerApi;
  const notifier = yield* Notifier;
  // Reads, clicks and the badge run in the layer's scope.
  const scope = yield* Effect.scope;

  const noted = yield* Ref.make<Noted>(new Map());
  // The changes already decided, per channel: an edit's mention is noted
  // by its change number, apart from new messages, whose sequence the
  // edited message already took.
  const notedChanges = yield* Ref.make<Noted>(new Map());
  // The reactions already decided, per channel, by their change number.
  // Kept apart from edits' so a burst of reactions cannot push an edit's
  // change number out of the per-channel limit (`notedPerChannel`) and
  // let the room's repeat of that edit notify twice.
  const notedReactions = yield* Ref.make<Noted>(new Map());
  // Reactions to one message within a minute make one notification.
  const reactionGroups = yield* Ref.make<ReactionGroups>(new Map());
  // Who already notified of which message, for the run (bounded per account).
  const notifiedReactors = yield* Ref.make<NotifiedReactors>(new Map());
  // Saved reminders already notified (bounded), keyed by (account, workspace, id, remindedAt),
  // so duplicate room notices never re-fire the same reminder with sound.
  const notedReminders = new Set<string>();
  const maxNotedReminders = 500;
  // The messages, or reactors' reactions, read within the minute as nothing to notify.
  const readAsNothing = yield* Ref.make<ReadAsNothing>(new Map());
  // The one read out per message (`reactionGroupKey`), for the notices
  // that wait for it; changed only under `reactionLock`.
  const readsOut = new Map<string, Deferred.Deferred<ReadAnswer>>();
  const reactionLock = yield* Semaphore.make(1);
  const memory = new Map<string, PlaceMemory>();
  // Lookups one at a time per workspace, so two notices of a channel nobody
  // knows make one request, while a slow lookup for one account never blocks
  // another account after an account switch.
  const placesLocks = new Map<string, Semaphore.Semaphore>();
  const placesLockOf = (accountId: string, workspaceId: string) => {
    const key = placesKey(accountId, workspaceId);
    let lock = placesLocks.get(key);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      placesLocks.set(key, lock);
    }
    return lock;
  };
  const badgeLock = yield* Semaphore.make(1);
  // The badge is worked out at most once more while a run is out, per account.
  const coalesced = yield* makeCoalesced(scope);
  let lastBadge = "";
  let badgeAccountId: string | null | undefined = undefined;
  const opener = yield* makeMessageOpener;

  /** Logs `sentence` with the failure's name, and asks `Accounts` to check the account on a 401. */
  const callFailed = (sentence: string, failure: Parameters<typeof describeFailure>[0]) =>
    Effect.gen(function* () {
      yield* Effect.logWarning(`${sentence}: ${describeFailure(failure)}`);
      if (failure instanceof NotSignedIn) {
        yield* Effect.forkIn(accounts.checkAccounts, scope);
      }
    });

  /** The account's `signed-in` token, if it has one. */
  const tokenOf = (accountId: string) =>
    Effect.map(
      accounts.signedInSessions,
      (sessions) => sessions.find((session) => session.accountId === accountId)?.token,
    );

  const memoryOf = (accountId: string, workspaceId: string) => {
    const key = placesKey(accountId, workspaceId);
    const known = memory.get(key);
    if (known !== undefined) {
      return known;
    }
    const fresh: PlaceMemory = { places: new Map(), loads: noPlacesLoads };
    memory.set(key, fresh);
    return fresh;
  };

  const remember = (accountId: string, workspaceId: string, list: ReadonlyArray<ChannelView>) => {
    const { places } = memoryOf(accountId, workspaceId);
    for (const channel of list) {
      places.set(channel.id, placeOfChannel(channel));
    }
  };

  const knownPlace = (key: ChannelKey) =>
    memory.get(placesKey(key.accountId, key.workspaceId))?.places.get(key.channelId);

  /** Takes the places of the list on screen, the freshest the app holds. */
  const rememberScreen = Effect.gen(function* () {
    const shown = (yield* channels.view).workspace;
    if (shown === null) {
      return;
    }
    remember(shown.accountId, shown.workspaceId, [
      ...shown.channels,
      ...(shown.viewedChannel === null ? [] : [shown.viewedChannel]),
    ]);
  });

  /**
   * Makes sure the places of `channelIds` in a workspace are known, if the
   * app can know them: the list on screen, then the cache's saved list,
   * then one `GET channels` when `channelsToAsk` allows it (`fromNotice`
   * for a notice, not the badge).
   */
  const lookUp = (
    accountId: string,
    workspaceId: string,
    channelIds: ReadonlyArray<string>,
    fromNotice: boolean,
  ) =>
    Effect.gen(function* () {
      const lacking = () =>
        channelIds.filter(
          (channelId) => knownPlace({ accountId, workspaceId, channelId }) === undefined,
        );
      yield* rememberScreen;
      if (lacking().length === 0) {
        return;
      }
      remember(accountId, workspaceId, yield* cache.channels(accountId, workspaceId));
      const place = memoryOf(accountId, workspaceId);
      const now = yield* Clock.currentTimeMillis;
      if (channelsToAsk(place.loads, lacking(), fromNotice, now).length === 0) {
        return;
      }
      const token = yield* tokenOf(accountId);
      if (token === undefined) {
        return;
      }
      if (activeAccountIdOf(yield* workspaces.view) !== accountId) {
        return;
      }
      const answer = yield* server.listChannels(token, workspaceId).pipe(Effect.result);
      if (Result.isFailure(answer)) {
        // What was known stays; another try waits for the gap.
        place.loads = { ...place.loads, last: { at: now, failed: true } };
        yield* callFailed("Loading the channels for a notification failed", answer.failure);
        return;
      }
      remember(accountId, workspaceId, fromChannelList(answer.success, accountId).list);
      const listed = new Set(
        fromChannelList(answer.success, accountId).list.map((channel) => channel.id),
      );
      place.loads = {
        missingAfterLoad: new Set(channelIds.filter((channelId) => !listed.has(channelId))),
        last: { at: now, failed: false },
      };
    }).pipe(Semaphore.withPermit(placesLockOf(accountId, workspaceId)));

  /**
   * Reads message `sequence` of `key` (the one `messageId` names, when the
   * notice named it), with the account's `signed-in` token; `undefined` if
   * it cannot, or if that message is deleted. The `after` page skips the
   * messages deleted and dropped, so its one row can be the next message:
   * one at another sequence, or another id, is not the message asked for,
   * which is gone, and nothing notifies. A notification already shown for
   * a message deleted since is left as it is.
   */
  /**
   * The message of `sequence` (and `messageId`, when given), `undefined`
   * when the server's answer holds no such message (gone, or deleted), or
   * {@link readFailed} when there was no answer. `page` is the same read
   * when the caller shares one.
   */
  const readMessage = (
    key: ChannelKey,
    sequence: number,
    messageId: string | undefined,
    page?: MessageRead,
  ) =>
    Effect.gen(function* () {
      const token = yield* tokenOf(key.accountId);
      if (token === undefined) {
        return readFailed;
      }
      const answer = yield* (
        page ??
        server.listMessagesAfter(token, key.workspaceId, key.channelId, {
          after: sequence - 1,
          limit: 1,
        })
      ).pipe(Effect.result);
      if (Result.isFailure(answer)) {
        yield* callFailed("Reading a message for a notification failed", answer.failure);
        return readFailed;
      }
      return answer.success.messages.find(
        (message) =>
          message.sequence === sequence &&
          (messageId === undefined || message.id === messageId) &&
          (message.deletedAt === undefined || message.deletedAt === null),
      );
    });

  const isWatched = (key: ChannelKey) =>
    Effect.map(unread.watched, (watched) => watched !== undefined && isSameChannel(watched, key));

  /** A notification was clicked: see the top of this file. */
  const open = (target: NotificationTarget) =>
    Effect.gen(function* () {
      yield* notifier.bringWindowForward;
      return yield* opener.open(target);
    });

  /** The name of `key`'s workspace, as the rail knows it. */
  const workspaceNameOf = (key: ChannelKey) =>
    Effect.map(
      workspaces.view,
      (view) =>
        view.accounts
          .find((list) => list.accountId === key.accountId)
          ?.workspaces.find((workspace) => workspace.id === key.workspaceId)?.name ?? "",
    );

  /** Whether `accountId` is the currently active account. */
  const isActiveAccount = (accountId: string) =>
    Effect.map(workspaces.view, (view) => activeAccountIdOf(view) === accountId);

  /** Shows the notification of `message`, read for the notice of `key`, as `settings` say. */
  const show = (
    key: ChannelKey,
    place: NotifyPlace,
    message: Message,
    { showMessage, playSound }: NotificationSettingsValues,
  ) =>
    Effect.gen(function* () {
      if (!(yield* isActiveAccount(key.accountId))) {
        return;
      }
      const target = targetOf(key, message);
      const workspaceName = yield* workspaceNameOf(key);
      yield* notifier.show(
        notificationContent({
          place,
          workspaceName,
          // Someone only in Slack has no member: their Slack name.
          authorName:
            message.author?.name ??
            (message.slackAuthor === undefined || message.slackAuthor === null
              ? null
              : slackAuthorNameOf(message.slackAuthor)),
          sentByAgent: message.sentByAgent ?? null,
          text: message.text,
          mentions: message.mentions,
          showMessage,
          mentionsReader: message.mentionsReader,
        }),
        { silent: !playSound },
        Effect.forkIn(open(target), scope).pipe(Effect.asVoid),
      );
    });

  /**
   * The person's two settings for `key`, both in memory (the account's,
   * and the channel's own), and the rule they make; `undefined` until both
   * are known, as a muted channel would look like any other (see the top
   * of `notificationRules.ts`).
   */
  const ruleOf = (key: ChannelKey) =>
    Effect.gen(function* () {
      const accountSettings = yield* settings.settingsOf(key.accountId);
      const held = yield* unread.notifyOf(key);
      if (accountSettings === undefined || held.kind === "workspace-not-known") {
        return undefined;
      }
      const rule: NotifyRule = {
        notifyAbout: accountSettings.notifyAbout,
        channel: held.kind === "held" ? held.setting : "not-in-channel",
        reactions: accountSettings.notifyReactions,
        // Against the clock now, every time: a pause ends by itself.
        paused: isNotificationsPaused(accountSettings.pausedUntil, yield* Clock.currentTimeMillis),
      };
      return { rule, values: accountSettings };
    });

  /**
   * What is remembered of the reactions to message `messageId` of `key`,
   * for `reactorUserId`'s, at `now`.
   */
  const recall = (key: ChannelKey, messageId: string, reactorUserId: string, now: number) =>
    Effect.gen(function* () {
      const groups = yield* Ref.get(reactionGroups);
      const notified = yield* Ref.get(notifiedReactors);
      const remembered: ReactionMemoryFacts = {
        reactorNotified: hasReactorNotified(notified, key, messageId, reactorUserId),
        readAsNothing: wasReadAsNothing(
          yield* Ref.get(readAsNothing),
          key,
          messageId,
          reactorUserId,
          now,
        ),
        groupOpen: openReactionGroup(groups, reactionGroupKey(key, messageId), now) !== undefined,
      };
      return remembered;
    });

  /**
   * Takes a reaction to the person's message in, at `now`, and shows, or
   * replaces, its notification: one per message per minute
   * (`withReaction`). `message` is what a new group keeps; `reactorName`
   * the reactor's name, when known. A replacement is silent: the first one
   * already sounded, and a reaction that changes nothing in the group
   * shows nothing. The reactor is remembered as having notified of the
   * message, for good. A new group is forgotten after its minute, so the
   * text it kept lives no longer. Run under `reactionLock`, with the
   * decision, so two reactions decided at once show in the order they
   * were taken in: the last shown is the whole group.
   */
  const takeInReaction = (
    key: ChannelKey,
    place: NotifyPlace,
    message: ReactedMessage,
    reaction: {
      readonly reactorUserId: string;
      readonly reactorName: string | null;
      readonly emoji: string;
    },
    { showMessage, playSound }: NotificationSettingsValues,
    now: number,
  ) =>
    Effect.gen(function* () {
      if (!(yield* isActiveAccount(key.accountId))) {
        return;
      }
      const workspaceName = yield* workspaceNameOf(key);
      const groupKey = reactionGroupKey(key, message.target.messageId);
      const newId = yield* Effect.sync(() => crypto.randomUUID());
      const { group, replaces, changed } = yield* Ref.modify(reactionGroups, (current) => {
        const outcome = withReaction(current, groupKey, reaction, now, newId, message);
        return [outcome, outcome.groups] as const;
      });
      yield* Ref.update(notifiedReactors, (current) =>
        withReactorNotified(current, key, message.target.messageId, reaction.reactorUserId),
      );
      if (!changed) {
        return;
      }
      if (!replaces) {
        yield* Effect.forkIn(
          Effect.sleep(reactionGroupMillis).pipe(
            Effect.andThen(
              Ref.update(reactionGroups, (current) =>
                withoutReactionGroup(current, groupKey, group.id),
              ),
            ),
          ),
          scope,
        );
      }
      yield* notifier.show(
        reactionContent({ showMessage, place, workspaceName, group }),
        { silent: !playSound || replaces, id: group.id },
        Effect.forkIn(open(group.message.target), scope).pipe(Effect.asVoid),
      );
    });

  /**
   * The rest of a reaction's decision, once its place is known (`facts`):
   * what is remembered of the message decides first, under `reactionLock`
   * (a reactor who already notified of it, or a read within the minute
   * that found nothing to notify, ends it; a group still open shows the
   * reaction from what it kept, with no read); else the message is read,
   * outside the lock, one read out per message: a notice of the same
   * message meanwhile waits for that read and decides with it. Each then
   * decides again under the lock with the read, the settings and the focus
   * as they are then, so nothing changes between a decision and its
   * notification, and a read that found nothing to notify is remembered
   * for the minute (`withReadAsNothing`).
   */
  const decideReaction = (
    key: ChannelKey,
    place: NotifyPlace,
    notice: {
      readonly sequence: number;
      readonly messageId: string;
      readonly reaction: { readonly reactorUserId: string; readonly emoji: string };
    },
    facts: NotifyFacts,
  ) =>
    Effect.gen(function* () {
      const { reaction, messageId } = notice;
      const groupKey = reactionGroupKey(key, messageId);
      const decided = yield* Effect.gen(function* () {
        const known = yield* ruleOf(key);
        if (known === undefined) {
          return undefined;
        }
        const now = yield* Clock.currentTimeMillis;
        const answer = notifyDecision(known.rule, {
          ...facts,
          watched: yield* isWatched(key),
          reactionMemory: yield* recall(key, messageId, reaction.reactorUserId, now),
        });
        if (answer === "read-it") {
          const out = readsOut.get(groupKey);
          if (out !== undefined) {
            return { reads: false, answer: out };
          }
          const answerOfRead = yield* Deferred.make<ReadAnswer>();
          readsOut.set(groupKey, answerOfRead);
          return { reads: true, answer: answerOfRead };
        }
        const openGroup = openReactionGroup(yield* Ref.get(reactionGroups), groupKey, now);
        if (answer === "notify" && openGroup !== undefined) {
          // The group's first reactor is named already: this one is not needed.
          yield* takeInReaction(
            key,
            place,
            openGroup.message,
            { ...reaction, reactorName: null },
            known.values,
            now,
          );
        }
        return undefined;
      }).pipe(Semaphore.withPermit(reactionLock));
      if (decided === undefined) {
        return;
      }
      const { reads, answer: answerOfRead } = decided;
      /**
       * Decides with `read` under the lock, remembering a read with nothing
       * to notify. A read with no answer (failed or stopped) decides and
       * remembers nothing, so the next notice of the message reads again.
       */
      const decideWith = (read: ReadAnswer) =>
        Effect.gen(function* () {
          if (reads && readsOut.get(groupKey) === answerOfRead) {
            // A notice from now on decides by what this read leaves remembered.
            readsOut.delete(groupKey);
          }
          if (read === readFailed) {
            return;
          }
          const now = yield* Clock.currentTimeMillis;
          const message =
            read === undefined
              ? undefined
              : {
                  ...readFactsOf(read),
                  reactionStillThere: stillReacted(
                    read.reactions ?? [],
                    reaction.emoji,
                    reaction.reactorUserId,
                  ),
                };
          const nothing = nothingInRead(message, key.accountId);
          if (nothing !== undefined) {
            yield* Ref.update(readAsNothing, (current) =>
              withReadAsNothing(
                current,
                key,
                messageId,
                nothing === "message" ? null : reaction.reactorUserId,
                now,
              ),
            );
          }
          const known = yield* ruleOf(key);
          if (read === undefined || message === undefined || known === undefined) {
            return;
          }
          const answer = notifyDecision(known.rule, {
            ...facts,
            // The person may have opened the channel meanwhile.
            watched: yield* isWatched(key),
            reactionMemory: yield* recall(key, messageId, reaction.reactorUserId, now),
            message,
          });
          if (answer === "notify") {
            yield* takeInReaction(
              key,
              place,
              { text: read.text, mentions: read.mentions, target: targetOf(key, read) },
              {
                ...reaction,
                reactorName: reactorNameIn(read.reactions ?? [], reaction.reactorUserId) ?? null,
              },
              known.values,
              now,
            );
          }
        }).pipe(Semaphore.withPermit(reactionLock));
      if (!reads) {
        yield* decideWith(yield* Deferred.await(answerOfRead));
        return;
      }
      let read: ReadAnswer = readFailed;
      yield* Effect.gen(function* () {
        read = yield* readMessage(key, notice.sequence, messageId);
        yield* decideWith(read);
      }).pipe(
        // The notices waiting for this read get it once it is decided, and
        // also when this fiber stops early (then no answer: they decide and
        // remember nothing).
        Effect.ensuring(
          Effect.suspend(() => {
            if (readsOut.get(groupKey) === answerOfRead) {
              readsOut.delete(groupKey);
            }
            return Deferred.succeed(answerOfRead, read);
          }),
        ),
      );
    });

  /**
   * Decides, and shows, the notification of a live notice of `key`: a new
   * message's, an edit's that newly mentioned someone (`editChange`), or a
   * reaction's (`reaction`: who reacted, and with which emoji, on message
   * `messageId`). `noteAs` is the number a notice the room sent twice
   * repeats, kept in `notedIn`.
   */
  const decide = (
    key: ChannelKey,
    notice: {
      readonly sequence: number;
      /** The message's id, when the notice names it (an edit's, a reaction's). */
      readonly messageId: string | undefined;
      readonly authorUserId: string | null | undefined;
      readonly mentions: LiveChannelMessage["mentions"];
      readonly inMainList: boolean | undefined;
      readonly editChange: number | undefined;
      readonly reaction: { readonly reactorUserId: string; readonly emoji: string } | undefined;
    },
    notedIn: Ref.Ref<Noted>,
    noteAs: number,
    page?: MessageRead,
  ) =>
    Effect.gen(function* () {
      if (!(yield* isActiveAccount(key.accountId))) {
        return;
      }
      const { sequence } = notice;
      let facts: NotifyFacts = {
        // An account id is the person's user id.
        ownUserId: key.accountId,
        authorUserId: notice.authorUserId,
        mentions: notice.mentions,
        inMainList: notice.inMainList,
        editChange: notice.editChange,
        reactorUserId: notice.reaction?.reactorUserId,
        watched: yield* isWatched(key),
      };
      let read: Message | undefined;
      // Each answer names what to do next, until `no` or `notify`.
      for (;;) {
        const known = yield* ruleOf(key);
        if (known === undefined) {
          return;
        }
        const answer = notifyDecision(known.rule, facts);
        switch (answer) {
          case "no":
            return;
          case "find-place": {
            // A notice the room sent twice stops here, decided once.
            const first = yield* Ref.modify(notedIn, (current) =>
              isNoted(current, key, noteAs)
                ? ([false, current] as const)
                : ([true, withNoted(current, key, noteAs)] as const),
            );
            if (!first) {
              return;
            }
            yield* lookUp(key.accountId, key.workspaceId, [key.channelId], true);
            const place = knownPlace(key);
            if (place === undefined) {
              return;
            }
            facts = { ...facts, place };
            break;
          }
          case "recall": {
            // Only a reaction's decision asks it, once its place is known.
            const { reaction, messageId } = notice;
            if (reaction !== undefined && messageId !== undefined && facts.place !== undefined) {
              yield* decideReaction(key, facts.place, { sequence, messageId, reaction }, facts);
            }
            return;
          }
          case "read-it": {
            const message = yield* readMessage(key, sequence, notice.messageId, page);
            if (message === undefined || message === readFailed) {
              return;
            }
            read = message;
            // The person may have opened the channel meanwhile.
            facts = { ...facts, watched: yield* isWatched(key), message: readFactsOf(message) };
            break;
          }
          case "notify":
            if (read !== undefined && facts.place !== undefined) {
              yield* show(key, facts.place, read, known.values);
            }
            return;
        }
      }
    });

  const channelMessage = (key: ChannelKey, notice: LiveChannelMessage, page?: MessageRead) =>
    decide(
      key,
      {
        sequence: notice.sequence,
        messageId: undefined,
        authorUserId: notice.authorUserId,
        mentions: notice.mentions,
        inMainList: notice.inMainList,
        editChange: undefined,
        reaction: undefined,
      },
      noted,
      notice.sequence,
      page,
    );

  /**
   * An edit newly mentioned someone: it notifies only as a mention, read
   * from the message as it is now, and only when that read says the
   * reader's row was added by this edit (`notifyDecision`): its `channel`
   * or `here` also reach people who were told before. A
   * change without `message` and `mentions` has nothing to notify.
   */
  const messagesChanged = (key: ChannelKey, notice: LiveMessagesChanged) =>
    notice.message === undefined || notice.mentions === undefined
      ? Effect.void
      : decide(
          key,
          {
            sequence: notice.message.sequence,
            messageId: notice.message.messageId,
            authorUserId: notice.message.authorUserId,
            mentions: notice.mentions,
            inMainList: notice.message.inMainList,
            editChange: notice.change,
            reaction: undefined,
          },
          notedChanges,
          notice.change,
        );

  /**
   * Someone else reacted to the person's message (only the author's
   * connections hear it): it notifies by the reaction's rule, read from
   * the message as it is now, and is noted by its change number, so the
   * room's second notice of it notifies once.
   */
  const messageReacted = (key: ChannelKey, notice: LiveMessageReacted) =>
    decide(
      key,
      {
        sequence: notice.sequence,
        messageId: notice.messageId,
        authorUserId: undefined,
        mentions: undefined,
        inMainList: undefined,
        editChange: undefined,
        reaction: { reactorUserId: notice.reactorUserId, emoji: notice.emoji },
      },
      notedReactions,
      notice.change,
    );

  /**
   * Computes and applies the Dock's badge from already-known places for
   * `expectedAccountId`, serialized by `badgeLock` without waiting on slow
   * channel lookups.
   */
  const applyBadgeNow = (expectedAccountId: string | null) =>
    Effect.gen(function* () {
      if (activeAccountIdOf(yield* workspaces.view) !== expectedAccountId) {
        return;
      }
      yield* rememberScreen;
      const { count } = badgeCount(yield* unread.view, knownPlace, expectedAccountId);
      badgeAccountId = expectedAccountId;
      const text = badgeText(count);
      if (text !== lastBadge) {
        lastBadge = text;
        yield* notifier.setBadge(text);
      }
    }).pipe(Semaphore.withPermit(badgeLock));

  /** Sets the Dock's badge from `Unread`'s view for `expectedAccountId`, looking up unknown places first. */
  const updateBadgeFor = (expectedAccountId: string | null) =>
    Effect.gen(function* () {
      if (activeAccountIdOf(yield* workspaces.view) !== expectedAccountId) {
        return;
      }
      const view = yield* unread.view;
      yield* rememberScreen;
      const first = badgeCount(view, knownPlace, expectedAccountId);
      for (const workspace of first.unknown) {
        if (activeAccountIdOf(yield* workspaces.view) !== expectedAccountId) {
          return;
        }
        const listed = view.workspaces.find(
          (candidate) =>
            candidate.accountId === workspace.accountId &&
            candidate.workspaceId === workspace.workspaceId,
        );
        yield* lookUp(
          workspace.accountId,
          workspace.workspaceId,
          (listed?.channels ?? []).map((channel) => channel.channelId),
          false,
        );
      }
      yield* applyBadgeNow(expectedAccountId);
    });

  const applyBadgeForActive = Effect.flatMap(workspaces.view, (view) =>
    applyBadgeNow(activeAccountIdOf(view)),
  );
  const badgeAgain = Effect.gen(function* () {
    const activeAccountId = activeAccountIdOf(yield* workspaces.view);
    if (badgeAccountId !== undefined && activeAccountId !== badgeAccountId) {
      // Clear or recompute the Dock badge immediately on account switch so the
      // previous account's badge never lingers behind a slow channel lookup.
      yield* coalesced("badge:switch", applyBadgeForActive);
    }
    yield* coalesced(`badge:${activeAccountId ?? "none"}`, updateBadgeFor(activeAccountId));
  });

  // Run inside the followed services' changes, so the work goes to its
  // own fiber: it never holds up the change that ran it. The badge follows
  // the unread counts, and the channel lists too: a list on screen can
  // make a place known that no lookup could find (a load that failed, an
  // account not signed in yet), with no change of the counts.
  yield* unread.follow(badgeAgain);
  yield* channels.follow(
    Effect.andThen(Effect.forkIn(opener.listChanged, scope), badgeAgain).pipe(Effect.asVoid),
  );
  yield* workspaces.follow(badgeAgain);

  /**
   * One of the person's saved-message reminders fired: its notification,
   * unless their notifications are paused (their own request; "Notify me
   * about" does not apply), for the active account only. A click opens
   * the message where it was written, as a message's notification does.
   */
  const savedReminder = (accountId: string, workspaceId: string, item: SavedItem) =>
    Effect.gen(function* () {
      const accountSettings = yield* settings.settingsOf(accountId);
      if (accountSettings === undefined) {
        return;
      }
      const paused = isNotificationsPaused(
        accountSettings.pausedUntil,
        yield* Clock.currentTimeMillis,
      );
      if (!shouldNotifyForSavedReminder({ paused }) || !(yield* isActiveAccount(accountId))) {
        return;
      }
      const reminderStamp =
        item.remindedAt !== null
          ? DateTime.formatIso(item.remindedAt)
          : item.remindAt !== null
            ? DateTime.formatIso(item.remindAt)
            : null;
      const dedupeKey = JSON.stringify([accountId, workspaceId, item.id, reminderStamp]);
      if (notedReminders.has(dedupeKey)) {
        return;
      }
      if (notedReminders.size >= maxNotedReminders) {
        const oldest = notedReminders.values().next().value;
        if (oldest !== undefined) {
          notedReminders.delete(oldest);
        }
      }
      notedReminders.add(dedupeKey);
      const key: ChannelKey = { accountId, workspaceId, channelId: item.channelId };
      const place: NotifyPlace =
        item.channelKind === "channel"
          ? { kind: "channel", name: item.channelName ?? "" }
          : { kind: "conversation", isNotes: false };
      const target: NotificationTarget = {
        key,
        messageId: item.messageId,
        threadParentId: item.parentMessageId,
        pageBack: true,
      };
      yield* notifier.show(
        savedReminderNotificationContent({
          showMessage: accountSettings.showMessage,
          place,
          workspaceName: yield* workspaceNameOf(key),
          authorName:
            item.author?.name ??
            (item.slackAuthor === null ? null : slackAuthorNameOf(item.slackAuthor)),
          text: item.text,
          mentions: null,
        }),
        // One per saved item: a reminder set again replaces the one shown.
        { silent: !accountSettings.playSound, id: `saved-reminder:${item.id}` },
        Effect.forkIn(open(target), scope).pipe(Effect.asVoid),
      );
    });

  return Notifications.of({
    channelMessage: (key, notice, page) =>
      channelMessage(key, notice, page).pipe(
        Effect.catchCause(() => Effect.logWarning("Deciding a notification failed.")),
      ),
    messagesChanged: (key, notice) =>
      messagesChanged(key, notice).pipe(
        Effect.catchCause(() => Effect.logWarning("Deciding a notification failed.")),
      ),
    messageReacted: (key, notice) =>
      messageReacted(key, notice).pipe(
        Effect.catchCause(() => Effect.logWarning("Deciding a notification failed.")),
      ),
    openMessage: open,
    savedReminder: (accountId, workspaceId, item) =>
      savedReminder(accountId, workspaceId, item).pipe(
        Effect.catchCause(() => Effect.logWarning("Showing a reminder failed.")),
      ),
  });
});

export class Notifications extends Context.Service<
  Notifications,
  {
    /**
     * For `Live`: the room said channel `key` has a new message, live. It
     * may show a notification (see `notificationRules.ts`); it never fails.
     * `page` reads the message (`listMessagesAfter` its sequence less one,
     * one row) and is run only if the decision needs it: `Live` shares that
     * read with the DMs list.
     */
    channelMessage(
      key: ChannelKey,
      notice: LiveChannelMessage,
      page?: MessageRead,
    ): Effect.Effect<void>;
    /**
     * For `Live`: the room said messages of channel `key` changed, live.
     * When an edit newly mentioned someone, it may show a notification of
     * that mention, by the same rules; it never fails.
     */
    messagesChanged(key: ChannelKey, notice: LiveMessagesChanged): Effect.Effect<void>;
    /**
     * For `Live`: the room said someone else reacted to the person's
     * message in channel `key`, live. It may show a notification of it
     * (see `notificationRules.ts`); it never fails, and never touches the
     * Dock's badge or unread counts.
     */
    messageReacted(key: ChannelKey, notice: LiveMessageReacted): Effect.Effect<void>;
    /**
     * Opens `target` as a notification's click does (`openMessage.ts`),
     * and answers how the open ended. For `MessageLinks`, a message link
     * clicked in the app, which views a channel not in the person's list.
     */
    openMessage(target: NotificationTarget): Effect.Effect<OpenOutcome>;
    /**
     * For `SavedItems`: the person's reminder about saved `item` fired. It
     * may show a notification (see `savedReminder`); it never fails.
     */
    savedReminder(accountId: string, workspaceId: string, item: SavedItem): Effect.Effect<void>;
  }
>()("@zeke/desktop/Notifications") {
  static readonly layer = Layer.effect(Notifications, makeNotifications);
}
