import type { MessageFile, MessageSendOutcome, SendReplyRequest } from "@zeke/shared";
import { Clock, Effect, Ref, Result, type Scope, Semaphore } from "effect";
import type { Accounts, SignedInSession } from "../accounts/Accounts.ts";
import { describeFailure } from "../accounts/accountSessions.ts";
import type { Cache } from "../cache/Cache.ts";
import type { UnsentMessage, UnsentReply } from "../cache/unsentMessages.ts";
import { currentIdOf, withoutQueued, withUnsentDeleted } from "../drafts/draftBook.ts";
import { type ChannelKey, isSameChannel } from "../channelKey.ts";
import type { Channels } from "../channels/Channels.ts";
import type { ServerApi } from "../ServerApi.ts";
import { forgetChannel, forgetWorkspace } from "./latestKnown.ts";
import { markSending, type MessagesState, refuseToken } from "./messagesState.ts";
import type { MessagesSendControl } from "./messagesSendControl.ts";
import {
  canDeleteUnsent,
  canTryAgainUnsent,
  channelsWaiting,
  channelsWaitingIn,
  classifySendFailure,
  goneNotice,
  maxUnexpectedAnswers,
  nextToSend,
  notGoneCountIn,
  notSentListingOf,
  probeChannel,
  queueFull,
  succeededRecently,
  unexpectedAnswerCounts,
} from "./sendQueue.ts";
import { isThreadOpen, parentExcerptOf } from "./threadLists.ts";

/**
 * What a message keeps besides its text, read when the person pressed
 * Send (`Messages.prepareSend`): its channel, the names to show once it is
 * gone, and, for a reply, its thread with the parent's excerpt then.
 */
export interface PreparedSend {
  readonly key: ChannelKey;
  readonly workspaceName: string;
  readonly channelName: string;
  readonly reply: UnsentReply | null;
  /** The draft it was written as, as the window named it when the person pressed Send. */
  readonly draftId: string | null;
}

/** A channel in an account's set of running sending loops (`draining`); ids hold no space. */
const slotOf = (key: ChannelKey) => `${key.workspaceId} ${key.channelId}`;

/**
 * How a channel's sending loop ended: nothing left, the server could not
 * be reached, an answer to try again later, no session to send with, or
 * sending paused in its workspace.
 */
type DrainEnd = "done" | "offline" | "later" | "stopped" | "paused";

/**
 * The send queue's draining loops and user actions (`send`, `prepareSend`,
 * `queuePrepared`, `retryUnsent`, `retryAllUnsent`, `deleteUnsent`,
 * `deleteGone`). Built inside `Messages` over its state and
 * `MessagesSendControl`.
 */
export const makeMessagesSender = (deps: {
  readonly state: Ref.Ref<MessagesState>;
  readonly updateState: (update: (current: MessagesState) => MessagesState) => Effect.Effect<void>;
  readonly setNotice: (notice: string | null) => Effect.Effect<void>;
  readonly accounts: Accounts["Service"];
  readonly channels: Channels["Service"];
  readonly cache: Cache["Service"];
  readonly server: ServerApi["Service"];
  readonly scope: Scope.Scope;
  readonly isCurrentSession: (session: SignedInSession) => Effect.Effect<boolean>;
  readonly checkAccountsLater: Effect.Effect<void>;
  readonly onScreenOrLog: (key: ChannelKey, what: string) => Effect.Effect<boolean>;
  readonly sendControl: MessagesSendControl;
  readonly stopCachedPasses: (isGone: (key: string) => boolean) => Effect.Effect<void>;
}) =>
  Effect.gen(function* () {
    const {
      state,
      updateState,
      setNotice,
      accounts,
      channels,
      cache,
      server,
      scope,
      isCurrentSession,
      checkAccountsLater,
      onScreenOrLog,
      sendControl,
      stopCachedPasses,
    } = deps;
    const { sendPauses } = sendControl;

    // - the channels whose loop runs, by account;
    const draining = new Map<string, Set<string>>();
    // - each message's answers the app did not expect, by id, that count
    //   against it (`unexpectedAnswerCounts`), how many calls of its
    //   account had succeeded at the last one, and how many sends of its
    //   workspace had succeeded at its first that counted
    //   (`limitReachedOutcome`); forgotten once it is saved,
    //   not sent, sent again with Try again, after a failure that keeps it
    //   waiting, or once out of the queue (`forgetLeftAnswers`);
    const unexpectedAnswers = new Map<
      string,
      { count: number; successesThen: number; sendsAtFirst: number }
    >();
    // - the messages sent again with Try again whose answer has not come
    //   yet: that answer always counts (`unexpectedAnswerCounts`);
    const askedByPerson = new Set<string>();
    // - the messages a try of which failed this run, which the person may
    //   then delete while they wait (`canDeleteUnsent`); both sets forget a
    //   message once out of the queue (`forgetLeftAnswers`);
    const failedOnce = new Set<string>();
    // - each account's next turn of the try while offline (`probeChannel`);
    const probeTurns = new Map<string, number>();
    // - one lock around choosing a channel's next message and marking it as
    //   being sent, and around every Delete, so Delete never takes a
    //   message a send is starting for (`drainChannel`, `deleteUnsent`,
    //   `deleteGone`).
    const sendStartLock = yield* Semaphore.make(1);

    /**
     * The server said, to the send of `entry`, that its channel, or its
     * whole workspace, is gone for the person: the message, and every other
     * one there that is not gone yet, waiting or not sent for another
     * reason, is marked gone (the cache does that for the rest when it takes
     * the channel or workspace away: `withGone`), so none is sent only to be
     * refused too. It is taken away as a load would, quietly: the one notice
     * says what is gone and how many messages were not sent, and the window
     * offers the "Messages not sent" dialog beside it.
     */
    const refuseAllIn = (
      key: ChannelKey,
      entry: UnsentMessage,
      gone: "channel" | "workspace",
      session: SignedInSession,
    ) =>
      Effect.gen(function* () {
        const count = notGoneCountIn(
          yield* cache.unsentMessages(key.accountId),
          key.workspaceId,
          gone === "channel" ? key.channelId : undefined,
        );
        // At once, so this channel's loop goes no further with it.
        yield* cache.setUnsentStatus(key.accountId, entry.clientMessageId, "not-sent", "gone");
        const name = gone === "channel" ? entry.channelName : entry.workspaceName;
        yield* updateState((current) => ({
          ...(gone === "channel"
            ? forgetChannel(current, key)
            : forgetWorkspace(current, key.accountId, key.workspaceId)),
          notice: goneNotice(Math.max(count, 1), gone, name),
        }));
        if (gone === "workspace") {
          yield* stopCachedPasses((passKey) => passKey === `${key.accountId} ${key.workspaceId}`);
        }
        yield* gone === "channel"
          ? channels.channelGone(session, key.workspaceId, key.channelId, { quiet: true })
          : channels.workspaceGone(session, key.workspaceId, { quiet: true });
      });

    /**
     * Sends one queued message with `session` and records the answer. The
     * caller has marked it as being sent (`drainChannel`). Returns
     * `answered` when the server answered for good (saved or not sent: the
     * channel's next message may go), `offline` when it could not be
     * reached, `later` for an answer to try again later, and `stopped` when
     * the session cannot send (401).
     */
    const sendOne = (
      key: ChannelKey,
      entry: UnsentMessage,
      session: SignedInSession,
      byPerson: boolean,
    ): Effect.Effect<"answered" | Exclude<DrainEnd, "done">> =>
      Effect.gen(function* () {
        const { clientMessageId } = entry;
        if (entry.draftId !== undefined) {
          // Off the disk before the message leaves, should Zeke have stopped just after
          // queueing it: once the message is gone from the queue, nothing says it was sent.
          const gone = new Set([entry.draftId]);
          yield* cache.drafts.change(key.accountId, (book) => withoutQueued(book, gone));
        }
        const answer = yield* server
          .sendMessage(session.token, key.workspaceId, key.channelId, {
            clientMessageId,
            text: entry.text,
            ...(entry.reply === null
              ? {}
              : {
                  parentMessageId: entry.reply.parentMessageId,
                  alsoInChannel: entry.reply.alsoInChannel,
                }),
            // The same files at every try: they wait on the server, ready.
            ...(entry.files === undefined || entry.files.length === 0
              ? {}
              : { fileIds: entry.files.map((file) => file.id) }),
            ...(entry.draftId === undefined ? {} : { draftId: entry.draftId }),
          })
          .pipe(Effect.result);
        // Whether this send was the person's Try again: only its own answer says.
        const askedNow = askedByPerson.delete(clientMessageId);
        if (Result.isSuccess(answer)) {
          unexpectedAnswers.delete(clientMessageId);
          failedOnce.delete(clientMessageId);
          const { message, latestPosition } = answer.success;
          if (message.deletedAt !== undefined && message.deletedAt !== null) {
            yield* sendControl.recordSavedAndDeleted(key, entry, message);
          } else {
            yield* sendControl.recordSaved(key, entry, session.token, message, latestPosition);
            // A conversation moves to the top of the list at once, as for
            // anyone's message, with this message's preview
            // (`Channels.bumpConversation`).
            yield* channels.bumpConversation(key, message.sequence, message);
          }
          // Sends work in the workspace: a pause there ends, and its tries'
          // count starts again.
          sendPauses.noteSuccess(key.accountId, key.workspaceId);
          const wasPaused = yield* sendControl.endPause(key.accountId, key.workspaceId);
          yield* sendControl.sendSucceeded(session);
          yield* sendControl.serverAnswered(key.accountId);
          if (wasPaused) {
            yield* flushAccount(key.accountId, false);
          }
          return "answered";
        }
        const failure = answer.failure;
        yield* Effect.logWarning(`Sending a message failed: ${describeFailure(failure)}`);
        // From now on the person may delete it while it waits (`canDeleteUnsent`).
        failedOnce.add(clientMessageId);
        const outcome = classifySendFailure(failure);
        const sendEnded = updateState((current) => markSending(current, clientMessageId, false));
        if (outcome.kind === "keep-waiting") {
          // The server is down or busy: says nothing against this message.
          unexpectedAnswers.delete(clientMessageId);
          yield* sendEnded;
          yield* sendControl.scheduleRetry(key.accountId, true);
          return "offline";
        }
        if (outcome.kind === "unexpected") {
          // It counts against the message only while the server answers
          // other calls of this session (`unexpectedAnswerCounts`), or when
          // the person asked with Try again.
          const now = yield* Clock.currentTimeMillis;
          const ofSession = sendControl.recentSuccessOf(key.accountId, session.token);
          const recentSuccess = succeededRecently(ofSession?.at, now);
          const successesNow = ofSession?.count ?? 0;
          const previous = unexpectedAnswers.get(clientMessageId);
          const counted = unexpectedAnswerCounts({
            byPerson: askedNow,
            recentSuccess,
            previous,
            successesNow,
          });
          const answers = (previous?.count ?? 0) + (counted ? 1 : 0);
          // The workspace's sends that had succeeded at this message's first
          // answer that counted: one since says the message is the problem.
          const sendsAtFirst = sendPauses.noteUnexpected(
            key.accountId,
            key.workspaceId,
            previous !== undefined && previous.count > 0 ? previous.sendsAtFirst : undefined,
          );
          unexpectedAnswers.set(clientMessageId, {
            count: answers,
            successesThen: successesNow,
            sendsAtFirst,
          });
          if (!counted) {
            // Nothing else of the session succeeded recently, or since its
            // last one: as far as the app can tell the server is failing,
            // not this message, so it is treated as down (the offline probe,
            // the growing pause). The account counts as offline only with
            // no recent success, which a counted answer would have had.
            yield* sendEnded;
            yield* sendControl.scheduleRetry(key.accountId, !recentSuccess);
            return "offline";
          }
          // The server answered, so it is reachable: the account's other
          // channels go now if it counted as offline. But not as the app
          // expects: a few may pass; more, and either this message is the
          // problem (another send of its workspace succeeded since its first
          // one: it is not sent, so it stops holding up its channel), or the
          // send route is (none did: sending pauses in the workspace, the
          // message still waiting, `pauseSending`). The person's Try again
          // is answered at once: they are waiting for it. The retry this
          // channel needs is set after, since being reachable stops the timer.
          yield* sendControl.serverAnswered(key.accountId);
          const messageProblem =
            answers >= maxUnexpectedAnswers &&
            sendPauses.limitReached(key.accountId, key.workspaceId, sendsAtFirst) === "not-sent";
          if (askedNow || messageProblem) {
            unexpectedAnswers.delete(clientMessageId);
            yield* cache.setUnsentStatus(key.accountId, clientMessageId, "not-sent", "not-done");
            yield* sendEnded;
            return "answered";
          }
          if (answers < maxUnexpectedAnswers && !sendControl.isPaused(key)) {
            yield* sendEnded;
            yield* sendControl.scheduleRetry(key.accountId, false);
            return "later";
          }
          yield* sendEnded;
          yield* sendControl.pauseSending(key.accountId, key.workspaceId);
          return "paused";
        }
        if (outcome.kind === "sign-in") {
          // `Accounts` decides what the 401 means; the message waits for it.
          // A token `Accounts` confirmed once after a 401 is refused again:
          // asked again only when the person sends (see `TokenDoubts`).
          const doubted = sendControl.refuseOnSend(session.token);
          yield* updateState((current) =>
            refuseToken(markSending(current, clientMessageId, false), session.token),
          );
          if (!doubted || byPerson) {
            yield* checkAccountsLater;
          }
          return "stopped";
        }
        if (outcome.gone !== undefined && !(yield* isCurrentSession(session))) {
          // Sent with a token the account no longer holds (a new sign-in
          // meanwhile): it says nothing about the newer session, which sends
          // the message again.
          yield* sendEnded;
          return "answered";
        }
        unexpectedAnswers.delete(clientMessageId);
        if (outcome.gone !== undefined) {
          yield* refuseAllIn(key, entry, outcome.gone, session);
        } else {
          yield* cache.setUnsentStatus(key.accountId, clientMessageId, "not-sent", outcome.problem);
        }
        yield* sendEnded;
        if (outcome.problem === "not-in-channel" || outcome.problem === "archived") {
          // The person is not in the channel (any more) or it was archived:
          // the channels view learns it so the window updates its controls.
          yield* channels.refresh;
        }
        yield* sendControl.serverAnswered(key.accountId);
        return "answered";
      });

    /**
     * Sends the channel's waiting messages, one at a time in the order
     * written, until none is left, the server cannot be reached, the
     * account cannot send, or sending is paused in its workspace. Each turn
     * reads the queue again, so a message written meanwhile, or sent again
     * with Try again, takes its turn. In a paused workspace, only a try's
     * channel sends, one message (`sendPauses.takeStart`, `probePaused`); it
     * goes on once that ended the pause.
     */
    const drainChannel = (key: ChannelKey, byPerson: boolean): Effect.Effect<DrainEnd> =>
      Effect.gen(function* () {
        while (true) {
          if (!sendPauses.takeStart(key.accountId, key.workspaceId, key.channelId)) {
            return "paused";
          }
          const session = yield* sendControl.sendingSession(key.accountId, byPerson);
          if (session === undefined) {
            return "stopped";
          }
          // Chosen and marked as being sent under the lock Delete takes, so
          // a message is never deleted as its send starts.
          const next = yield* Effect.gen(function* () {
            const queue = yield* cache.unsentMessages(key.accountId);
            const chosen = nextToSend(
              queue,
              key,
              (yield* Ref.get(state)).sending,
              sendControl.savedNotShownIds(),
            );
            if (chosen !== undefined) {
              yield* updateState((current) => markSending(current, chosen.clientMessageId, true));
            }
            return chosen;
          }).pipe(Semaphore.withPermit(sendStartLock));
          if (next === undefined) {
            return "done";
          }
          const end = yield* sendOne(key, next, session, byPerson);
          if (end !== "answered") {
            return end;
          }
        }
      });

    /** Takes the channel's loop out of `draining`. */
    const loopEnded = (key: ChannelKey) =>
      Effect.sync(() => {
        const running = draining.get(key.accountId);
        running?.delete(slotOf(key));
        if (running?.size === 0) {
          draining.delete(key.accountId);
        }
      });

    /**
     * One channel's loop, then: when it ended with nothing left, a message
     * written just as it ended (after its last look at the queue) is not left
     * behind; otherwise the retry timer, or what stopped it, takes over.
     */
    const runDrain = (key: ChannelKey, byPerson: boolean) =>
      drainChannel(key, byPerson).pipe(
        Effect.ensuring(loopEnded(key)),
        Effect.flatMap((end) =>
          end === "done"
            ? Effect.gen(function* () {
                const queue = yield* cache.unsentMessages(key.accountId);
                if (
                  nextToSend(
                    queue,
                    key,
                    (yield* Ref.get(state)).sending,
                    sendControl.savedNotShownIds(),
                  ) !== undefined
                ) {
                  yield* flushAccount(key.accountId, byPerson);
                }
              })
            : Effect.void,
        ),
      );

    /**
     * Starts sending the account's waiting messages: a loop per channel with
     * one waiting (`drainChannel`), unless one runs already. While the
     * account is offline, only one channel tries (a probe, a different one
     * each time: `probeChannel`), and only when no loop runs: its answer
     * sends the rest (`serverAnswered`). It does not wait for the server.
     *
     * Who calls it, and why:
     *
     * - the person (a send, Try again, the window's focus): `tryNow`, which
     *   may use a token the server refused (`byPerson`) and starts the
     *   pause again from the shortest;
     * - the live connection opened or passed a check: `connectionReturned`;
     * - a load or a send got an answer while the account was offline:
     *   `serverAnswered`;
     * - the accounts changed (start-up, a sign-in, an account confirmed
     *   again): `accountsChanged`;
     * - the retry timer: `scheduleRetry`;
     * - sending paused in a workspace ended (a send there succeeded, Retry
     *   all), or a paused workspace's try: `probePaused`.
     *
     * A workspace whose sending is paused is left out, but for its try's
     * channel (`sendPauses.mayFlush`).
     *
     * Says whether `preferred`'s loop runs after it (started now, or
     * already), so a try or a Try again that did not start can be undone.
     */
    const flushAccount = (
      accountId: string,
      byPerson: boolean,
      preferred?: ChannelKey,
    ): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        const runsPreferred = () =>
          preferred !== undefined && (draining.get(accountId)?.has(slotOf(preferred)) ?? false);
        const queue = yield* cache.unsentMessages(accountId);
        if ((yield* sendControl.sendingSession(accountId, byPerson)) === undefined) {
          return runsPreferred();
        }
        if (yield* cache.queueUnread(accountId)) {
          // The file may hold older messages this run could not read yet (it
          // was busy): sending a newer one first would break the order of
          // its channel. Tried again, the file read again, after a pause.
          yield* sendControl.waitForQueueRead(accountId);
          return runsPreferred();
        }
        yield* sendControl.clearUnreadWait(accountId);
        const offline = (yield* Ref.get(state)).offline.has(accountId);
        const currentRunning = draining.get(accountId);
        const waiting = channelsWaiting(queue).filter(
          (key) =>
            !(currentRunning?.has(slotOf(key)) ?? false) &&
            sendPauses.mayFlush(key.accountId, key.workspaceId, key.channelId),
        );
        if (waiting.length === 0) {
          return runsPreferred();
        }
        let toStart: ReadonlyArray<ChannelKey> = waiting;
        if (offline) {
          // The channel the person just acted in goes first; otherwise the
          // channels take turns.
          const turn = probeTurns.get(accountId) ?? 0;
          const wanted = waiting.find(
            (key) => preferred !== undefined && isSameChannel(key, preferred),
          );
          const probe =
            (currentRunning?.size ?? 0) > 0 ? undefined : (wanted ?? probeChannel(waiting, turn));
          if (probe !== undefined && wanted === undefined) {
            probeTurns.set(accountId, turn + 1);
          }
          toStart = probe === undefined ? [] : [probe];
        }
        for (const key of toStart) {
          // Marked and started in one step that cannot be interrupted, so a
          // channel is never left marked with no loop to clear it. Re-read
          // `draining` here so concurrent `flushAccount` calls never reserve
          // two drains for one channel or two probes while offline.
          yield* Effect.uninterruptible(
            Effect.gen(function* () {
              const slot = slotOf(key);
              const active = draining.get(accountId) ?? new Set<string>();
              if (active.has(slot) || (offline && active.size > 0)) {
                return;
              }
              active.add(slot);
              draining.set(accountId, active);
              yield* Effect.forkIn(runDrain(key, byPerson), scope);
            }),
          );
        }
        return runsPreferred();
      });

    /**
     * A paused workspace's try: the next message of one of its channels with
     * one waiting, a different channel each time (`chooseNext`), which
     * `flushAccount` starts as any channel (`mayFlush`) and `drainChannel`
     * lets send once (`takeStart`). Its success ends the pause, and its
     * channel goes on. None while a channel of the workspace is sending
     * already. With nothing left to send there, the pause ends.
     */
    const probePaused = (accountId: string, workspaceId: string) =>
      Effect.gen(function* () {
        if (!sendPauses.isPaused(accountId, workspaceId)) {
          return;
        }
        const waiting = channelsWaitingIn(
          yield* cache.unsentMessages(accountId),
          accountId,
          workspaceId,
          sendControl.savedNotShownIds(),
        );
        if (waiting.length === 0) {
          yield* sendControl.endPause(accountId, workspaceId);
          return;
        }
        const running = draining.get(accountId) ?? new Set<string>();
        if (waiting.some((key) => running.has(slotOf(key)))) {
          return;
        }
        const key = sendPauses.chooseNext(accountId, workspaceId, waiting);
        if (key !== undefined && !(yield* flushAccount(accountId, false, key))) {
          // Nothing started it (no session, the queue unread, offline with
          // another loop running): the next try chooses again.
          sendPauses.clearChoice(accountId, workspaceId);
        }
      });

    /**
     * Tries the account's waiting messages now, as the person asked (a send,
     * Try again, the window's focus): the pause starts again from the
     * shortest, and `preferred`, the channel they acted in, goes first.
     */
    const tryNow = (accountId: string, preferred?: ChannelKey) =>
      Effect.gen(function* () {
        yield* sendControl.resetRetries(accountId);
        return yield* flushAccount(accountId, true, preferred);
      });

    /**
     * The live connection to the server is back for the account (it opened,
     * or passed a check, and the server answered): no longer offline, and
     * every waiting message goes, also those an earlier run left.
     */
    const connectionReturned = (accountId: string) =>
      Effect.gen(function* () {
        yield* sendControl.markReachable(accountId);
        yield* flushAccount(accountId, false);
        // Each paused workspace tries one message now: it stays paused.
        for (const workspaceId of sendPauses.pausedIn(accountId)) {
          yield* probePaused(accountId, workspaceId);
        }
        yield* sendControl.tellReachable(accountId);
      });

    /**
     * The queued message `clientMessageId` of `key`, if the window may act
     * on it: it must be in the channel on screen. Logs when it is not.
     */
    const queuedOnScreen = (key: ChannelKey, clientMessageId: string, what: string) =>
      Effect.gen(function* () {
        if (!(yield* onScreenOrLog(key, what))) {
          return undefined;
        }
        const entry = (yield* cache.unsentMessages(key.accountId)).find(
          (candidate) =>
            candidate.clientMessageId === clientMessageId && isSameChannel(candidate, key),
        );
        if (entry === undefined) {
          // Usually it was saved, or deleted, just before the click arrived.
          yield* Effect.logInfo(
            `The window asked to ${what}, but no such message is queued in that channel; nothing was done.`,
          );
        }
        return entry;
      });

    /**
     * Checks a send to `key` (with `reply`, a reply in the thread open there)
     * as the person presses Send, and reads what the queued message keeps
     * then (`PreparedSend`); or answers why nothing may be queued: the
     * channel is no longer on screen, the thread no longer open, or the
     * queue is at a cap (`sendQueue.ts`).
     */
    const prepareSendInner = (
      key: ChannelKey,
      reply: SendReplyRequest | null,
      draftId: string | null,
    ): Effect.Effect<PreparedSend | Exclude<MessageSendOutcome, "queued" | "not-valid">> =>
      Effect.gen(function* () {
        if (!(yield* onScreenOrLog(key, "send a message"))) {
          return "not-on-screen";
        }
        const current = yield* Ref.get(state);
        if (reply !== null && !isThreadOpen(current, key, reply.parentMessageId)) {
          yield* Effect.logWarning(
            "The window sent a reply in a thread that is not open; nothing was done.",
          );
          return "not-on-screen";
        }
        if (queueFull(yield* cache.unsentMessages(key.accountId), key) !== null) {
          // The text box stops at the caps itself and says why; this is the
          // backstop.
          yield* Effect.logWarning(
            "The window sent a message past the queue's cap; nothing was done.",
          );
          return "queue-full";
        }
        const names = yield* channels.namesOf(key);
        return {
          // The three fields alone: a caller's place may carry more (a
          // draft's `parentMessageId`), which must not reach the queue.
          key: { accountId: key.accountId, workspaceId: key.workspaceId, channelId: key.channelId },
          workspaceName: names?.workspaceName ?? "",
          channelName: names?.channelName ?? "",
          reply: reply === null ? null : { ...reply, ...parentExcerptOf(current) },
          draftId,
        };
      });

    /**
     * Puts a message `prepareSend` checked at the end of the send queue, with
     * `files` (already ready on the server), and starts sending it; whether
     * its channel is still on screen or not: it was when the person pressed
     * Send. Checks the queue's caps again, which a wait may have filled.
     */
    const queuePrepared = (
      prepared: PreparedSend,
      clientMessageId: string,
      text: string,
      files: ReadonlyArray<MessageFile>,
    ): Effect.Effect<"queued" | "queue-full"> =>
      Effect.gen(function* () {
        const { key } = prepared;
        if (queueFull(yield* cache.unsentMessages(key.accountId), key) !== null) {
          return "queue-full";
        }
        // The draft goes out as this message: the one it was written as, never whatever its
        // box holds by now. In the queue first, with the draft's id: should Zeke stop between
        // the two, the next start knows the draft was sent, and the message is never lost.
        const named = prepared.draftId;
        const box = { ...key, parentMessageId: prepared.reply?.parentMessageId ?? null };
        const draftId =
          named === null
            ? undefined
            : (currentIdOf(yield* cache.drafts.of(key.accountId), box, named) ?? named);
        // The window hears of it from the cache (`followUnsent`).
        yield* cache.queueUnsent({
          ...key,
          clientMessageId,
          text,
          status: "waiting",
          problem: null,
          workspaceName: prepared.workspaceName,
          channelName: prepared.channelName,
          reply: prepared.reply,
          ...(files.length === 0 ? {} : { files }),
          ...(draftId === undefined ? {} : { draftId }),
        });
        if (draftId !== undefined) {
          yield* cache.drafts.change(key.accountId, (book) =>
            withoutQueued(book, new Set([draftId])),
          );
        }
        yield* tryNow(key.accountId, key);
        return "queued";
      });

    const send = (
      accountId: string,
      workspaceId: string,
      channelId: string,
      text: string,
      reply: SendReplyRequest | null,
      draftId: string | null = null,
    ): Effect.Effect<MessageSendOutcome> =>
      Effect.gen(function* () {
        yield* setNotice(null);
        const prepared = yield* prepareSendInner(
          { accountId, workspaceId, channelId },
          reply,
          draftId,
        );
        if (typeof prepared === "string") {
          return prepared;
        }
        // The main process makes the id, never the window: it is what keeps a
        // message from being saved twice, however often it is sent.
        const clientMessageId = yield* Effect.sync(() => crypto.randomUUID());
        return yield* queuePrepared(prepared, clientMessageId, text, []);
      });

    const retryUnsent = (
      accountId: string,
      workspaceId: string,
      channelId: string,
      clientMessageId: string,
    ) =>
      Effect.gen(function* () {
        yield* setNotice(null);
        const key = { accountId, workspaceId, channelId };
        // From its channel on screen, or from "Messages not sent" where that
        // offers Try again (`notSentListingOf`).
        const list = yield* channels.listOnScreen;
        const outOfList = (yield* cache.unsentMessages(accountId)).find(
          (candidate) =>
            candidate.clientMessageId === clientMessageId &&
            isSameChannel(candidate, key) &&
            notSentListingOf(candidate, list)?.canTryAgain === true,
        );
        const entry =
          outOfList ?? (yield* queuedOnScreen(key, clientMessageId, "send a message again"));
        if (entry === undefined || !canTryAgainUnsent(entry)) {
          // Not sent for a reason a try would meet again: Delete only.
          return;
        }
        // The same message with the same id: the server saves it at most
        // once. The person asked, so its unexpected answers start again, and
        // the answer to this try counts whatever else succeeded.
        unexpectedAnswers.delete(clientMessageId);
        askedByPerson.add(clientMessageId);
        yield* cache.setUnsentStatus(accountId, clientMessageId, "waiting", null);
        // In a paused workspace its channel is the next try's, in the
        // channel's order (an older message waiting there goes first), and
        // only a success ends the pause.
        sendPauses.choose(accountId, workspaceId, channelId);
        if (!(yield* tryNow(accountId, key))) {
          // Nothing started its channel (no session, the queue unread,
          // offline with another loop running): it waits, as the others do.
          sendPauses.clearChoice(accountId, workspaceId);
          askedByPerson.delete(clientMessageId);
        }
      });

    const retryAllUnsent = (accountId: string, workspaceId: string, channelId: string) =>
      Effect.gen(function* () {
        yield* setNotice(null);
        const key = { accountId, workspaceId, channelId };
        if (!(yield* onScreenOrLog(key, "send every waiting message again"))) {
          return;
        }
        // Each waiting channel's first message counts as asked by the
        // person: one the server still fails is "Not sent" at once, so the
        // messages behind it go, and the person sees which one it is.
        const queue = yield* cache.unsentMessages(accountId);
        const { sending } = yield* Ref.get(state);
        const saved = sendControl.savedNotShownIds();
        const heads: Array<{ channel: ChannelKey; clientMessageId: string }> = [];
        for (const waiting of channelsWaitingIn(queue, accountId, workspaceId, saved)) {
          const head = nextToSend(queue, waiting, sending, saved);
          if (head !== undefined) {
            askedByPerson.add(head.clientMessageId);
            heads.push({ channel: waiting, clientMessageId: head.clientMessageId });
          }
        }
        // The pause ends; its tries' count is kept.
        yield* sendControl.endPause(accountId, workspaceId);
        yield* tryNow(accountId, key);
        // A channel the try did not start (no session, the queue unread,
        // offline with another loop running) waits as the others do: its
        // first message's later automatic try is not the person's.
        const running = draining.get(accountId);
        for (const head of heads) {
          if (running?.has(slotOf(head.channel)) !== true) {
            askedByPerson.delete(head.clientMessageId);
          }
        }
      });

    /** The person deleted messages that were not sent: the server forgets the drafts they were. */
    const endDraftsOf = (accountId: string, deleted: ReadonlyArray<UnsentMessage>) =>
      cache.drafts.change(accountId, (book) =>
        withUnsentDeleted(
          book,
          deleted.flatMap(({ workspaceId, channelId, reply, draftId }) =>
            draftId === undefined
              ? []
              : [
                  {
                    accountId,
                    workspaceId,
                    channelId,
                    parentMessageId: reply?.parentMessageId ?? null,
                    draftId,
                  },
                ],
          ),
        ),
      );

    const deleteUnsent = (
      accountId: string,
      workspaceId: string,
      channelId: string,
      clientMessageId: string,
    ) =>
      Effect.gen(function* () {
        yield* setNotice(null);
        const key = { accountId, workspaceId, channelId };
        // Checked and deleted under the lock a send's start takes, so no
        // send starts for it in between (`drainChannel`).
        const deletedWaiting = yield* Effect.gen(function* () {
          const entry = yield* queuedOnScreen(key, clientMessageId, "delete an unsent message");
          if (entry === undefined) {
            return false;
          }
          // Not one being sent: the server may save it all the same. Nor one
          // waiting that has not failed a try yet (`canDeleteUnsent`).
          if (!canDeleteUnsent(entry, (yield* Ref.get(state)).sending, failedOnce)) {
            yield* Effect.logInfo(
              "The window asked to delete an unsent message that may not be deleted now; nothing was done.",
            );
            return false;
          }
          yield* cache.deleteUnsent(accountId, [clientMessageId]);
          yield* endDraftsOf(accountId, [entry]);
          return entry.status === "waiting";
        }).pipe(Semaphore.withPermit(sendStartLock));
        if (deletedWaiting) {
          // It may have held up its channel: the ones after it go now.
          yield* tryNow(accountId, key);
        }
      });

    const deleteGone = (accountId: string, clientMessageIds: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        yield* setNotice(null);
        const listed = (yield* accounts.view).accounts.find((account) => account.id === accountId);
        if (listed === undefined || listed.status === "signed-out") {
          // A queue kept for an account that lost its sign-in is not shown,
          // so it is not deleted from here either.
          yield* Effect.logWarning(
            "The window asked to delete messages of an account that is not shown; nothing was done.",
          );
          return;
        }
        const asked = new Set(clientMessageIds);
        // Read, checked and deleted under the lock a send's start takes, so
        // no send starts for one of them in between (`drainChannel`).
        yield* Effect.gen(function* () {
          const list = yield* channels.listOnScreen;
          const deletable = (yield* cache.unsentMessages(accountId)).filter(
            (entry) =>
              asked.has(entry.clientMessageId) && notSentListingOf(entry, list) !== undefined,
          );
          if (deletable.length < asked.size) {
            // Usually sent again with Try again, or deleted, just before.
            yield* Effect.logInfo(
              'The window asked to delete messages that "Messages not sent" does not list; those were left alone.',
            );
          }
          if (deletable.length > 0) {
            yield* cache.deleteUnsent(
              accountId,
              deletable.map((entry) => entry.clientMessageId),
            );
            yield* endDraftsOf(accountId, deletable);
          }
        }).pipe(Semaphore.withPermit(sendStartLock));
      });

    /**
     * Forgets the unexpected answers, Try agains and failed tries of
     * messages that left the queue (sent, deleted, a channel left, an
     * account forgotten), so these hold only messages still queued.
     */
    const forgetLeftAnswers = Effect.gen(function* () {
      if (unexpectedAnswers.size === 0 && askedByPerson.size === 0 && failedOnce.size === 0) {
        return;
      }
      const queued = new Set((yield* cache.allUnsent).map((entry) => entry.clientMessageId));
      // Deleting the entry being visited is safe while iterating a Map or a Set.
      for (const clientMessageId of unexpectedAnswers.keys()) {
        if (!queued.has(clientMessageId)) {
          unexpectedAnswers.delete(clientMessageId);
        }
      }
      for (const clientMessageId of askedByPerson) {
        if (!queued.has(clientMessageId)) {
          askedByPerson.delete(clientMessageId);
        }
      }
      for (const clientMessageId of failedOnce) {
        if (!queued.has(clientMessageId)) {
          failedOnce.delete(clientMessageId);
        }
      }
    });

    const readonlyFailedOnce: ReadonlySet<string> = failedOnce;

    return {
      failedOnce: readonlyFailedOnce,
      flushAccount,
      probePaused,
      tryNow,
      connectionReturned,
      forgetLeftAnswers,
      prepareSend: (
        key: ChannelKey,
        reply: SendReplyRequest | null,
        draftId: string | null = null,
      ) => Effect.andThen(setNotice(null), prepareSendInner(key, reply, draftId)),
      queuePrepared,
      send,
      retryUnsent,
      retryAllUnsent,
      deleteUnsent,
      deleteGone,
    };
  });

export type MessagesSender = Effect.Success<ReturnType<typeof makeMessagesSender>>;
