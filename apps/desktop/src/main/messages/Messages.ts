import {
  ChannelNotFound,
  InvalidWorkspaceRequest,
  formatCharacterCount,
  messageMaxLength,
  messagePageSize,
  type MessagesViewEncoded,
  NotSignedIn,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
} from "@zeke/shared";
import { safeLinkUrl } from "@zeke/shared/messageLinks";
import { Context, Effect, Layer, Ref, Result, Semaphore } from "effect";
import { Accounts, type SignedInSession, SystemBrowser } from "../accounts/Accounts.ts";
import {
  describeFailure,
  findSession,
  isCurrentSession as isCurrent,
  sessionNotices,
} from "../accounts/accountSessions.ts";
import { Cache } from "../cache/Cache.ts";
import { type ChannelKey, isSameChannel } from "../channelKey.ts";
import { Channels } from "../channels/Channels.ts";
import { type ChannelsCallFailure, RequestNotEncoded, ServerApi } from "../ServerApi.ts";
import {
  type CatchUpStep,
  catchUpPageSize,
  confirmUpToDate,
  failSend,
  finishCatchUp,
  finishNewestLoad,
  finishOlderLoad,
  finishSavedSend,
  finishSavedSendAfterLoad,
  followChannel,
  forgetChannel,
  forgetWorkspace,
  isOnScreen,
  keepLatestKnownOf,
  type MessagesState,
  messagesForView,
  newestLoadedIn,
  newestLoadedSequence,
  newestPostsIn,
  noMessages,
  noteLatestSequence,
  noteLatestSequences,
  refuseToken,
  type StartedCatchUp,
  type StartedMessagesLoad,
  type StartedSend,
  startCatchUp,
  startCheckForNewer,
  startOlderLoad,
  startRetry,
  startSend,
} from "./messageLists.ts";

/**
 * The messages of the channel on screen, as the window may know them. It
 * follows the channel on screen (`Channels.follow`; see `messageLists.ts`
 * for which token is used and which answers count), sends what the person
 * writes, and opens the links in messages.
 *
 * The local cache sits behind `messageLists.ts`: a channel opens with the
 * newest page the cache holds, older pages come from the cache before the
 * server, and every message the server answers (pages, catch-ups, the
 * answer to a send) is saved to the cache as it arrives, where the same
 * rule of runs (`messageRuns.ts`) applies.
 *
 * Newer messages are looked for when the channel on screen changes, right
 * after a send, and when the window asks (`refresh`, which it does when it
 * gets focus). Between those, `Live` reports what the live connection says
 * about each channel (`channelAdvanced`), and after every reconnect each
 * workspace's latest sequences in one request (`catchUpWorkspace`); the
 * messages the channel on screen lacks are fetched with the `after` route
 * (see `messageLists.ts`), and the other channels are caught up when they
 * are opened. There is no timer.
 *
 * When the server answers that the person is not in the workspace or the
 * channel, `Channels` takes it away and its notice says so
 * (`Channels.workspaceGone`, `Channels.channelGone`), as for its own calls;
 * they take it out of the cache too.
 *
 * A message's text is never logged, here, in `ServerApi` or in the cache:
 * every log line is a fixed sentence, with at most a failure's name.
 */

/** Hears about every change, to pass it on to the window. */
export class MessagesListener extends Context.Service<
  MessagesListener,
  { changed(view: MessagesViewEncoded): Effect.Effect<void> }
>()("@zeke/desktop/MessagesListener") {}

/** What people read when sending or loading goes wrong. No ids, codes or jargon. */
export const notices = {
  ...sessionNotices,
  joinToPost: "Join this channel to post in it.",
  invalidText: `A message needs 1 to ${formatCharacterCount(messageMaxLength)} characters, and not only spaces.`,
  notDone: "Zeke could not do that. Try again.",
  linkNotOpened: "Zeke could not open that link.",
} as const;

/** Why a send failed, for the unsent message. */
const problemFor = (failure: ChannelsCallFailure) => {
  if (failure instanceof NotSignedIn) {
    return notices.signInAgain;
  }
  if (failure instanceof WorkspaceActionNotAllowed) {
    return notices.joinToPost;
  }
  if (failure instanceof InvalidWorkspaceRequest) {
    return notices.invalidText;
  }
  if (failure instanceof RequestNotEncoded) {
    return notices.notDone;
  }
  if (failure instanceof WorkspaceNotFound || failure instanceof ChannelNotFound) {
    // Only a refusal sent with a token the account no longer holds gets
    // here (`repairAfter` acts on the others): it may be stale, so the
    // person can try again with the account's current session.
    return notices.notDone;
  }
  return notices.unreachable;
};

const makeMessages = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const channels = yield* Channels;
  const cache = yield* Cache;
  const server = yield* ServerApi;
  const listener = yield* MessagesListener;
  const browser = yield* SystemBrowser;
  // Loads started by a change of channel run in the layer's scope.
  const scope = yield* Effect.scope;

  const state = yield* Ref.make<MessagesState>(noMessages);
  // Changes of channel run one at a time, so the last applies the newest
  // channel. Nothing that holds it calls another service's actions.
  const followLock = yield* Semaphore.make(1);

  // The messages in the view are stored already encoded (see
  // `messageLists.ts`), so the view is built without encoding thousands of
  // messages again after every change.
  const view: Effect.Effect<MessagesViewEncoded> = Ref.get(state).pipe(
    Effect.map((current) => ({
      _tag: "MessagesView",
      channel: messagesForView(current),
      notice: current.notice,
    })),
  );

  const publish = view.pipe(Effect.flatMap((current) => listener.changed(current)));

  // Every change goes through these, which tell the window.
  const modifyState = <A>(modify: (current: MessagesState) => readonly [A, MessagesState]) =>
    Ref.modify(state, modify).pipe(Effect.tap(() => publish));
  const updateState = (update: (current: MessagesState) => MessagesState) =>
    modifyState((current) => [undefined, update(current)] as const);
  const setNotice = (notice: string | null) => updateState((current) => ({ ...current, notice }));

  /** Asks `Accounts`, the one place that drops a token, to check the accounts again. */
  const checkAccountsLater = Effect.forkIn(accounts.checkAccounts, scope).pipe(Effect.asVoid);

  const isCurrentSession = (session: SignedInSession) => isCurrent(accounts, session);

  /**
   * What a failed call on `key`, sent with `token`, says is out of date: a
   * workspace or channel that is gone for the person is taken away, with
   * its unsent messages, and a 401 asks for the accounts to be checked
   * again. Returns whether the failure was one of these.
   *
   * A workspace or channel is taken away only while `token` is still the
   * token the account holds, checked before anything changes: a refusal
   * sent before a new sign-in says nothing about the newer session, and
   * must not erase a message the person wrote. It then returns `false`,
   * so a send records the failure and keeps the text for Try again.
   */
  const repairAfter = (key: ChannelKey, token: string, failure: ChannelsCallFailure) =>
    Effect.gen(function* () {
      const session = { accountId: key.accountId, token };
      const gone = failure instanceof WorkspaceNotFound || failure instanceof ChannelNotFound;
      if (gone && !(yield* isCurrentSession(session))) {
        return false;
      }
      if (failure instanceof WorkspaceNotFound) {
        yield* updateState((current) => forgetWorkspace(current, key.accountId, key.workspaceId));
        yield* channels.workspaceGone(session, key.workspaceId);
        return true;
      }
      if (failure instanceof ChannelNotFound) {
        yield* updateState((current) => forgetChannel(current, key));
        yield* channels.channelGone(session, key.workspaceId, key.channelId);
        return true;
      }
      if (failure instanceof NotSignedIn) {
        yield* updateState((current) => refuseToken(current, token));
        yield* checkAccountsLater;
      }
      return false;
    });

  /**
   * After a failed load: logs it (`what` names the load), records the
   * failure with `finish`, and repairs what the failure says is out of
   * date. The view changes only if `finish` changed something (the load
   * was still the latest of its kind).
   *
   * A workspace or channel found gone is acted on even for a load that is
   * no longer the latest (the person switched channels while it was out),
   * so the cache keeps nothing the server just refused. Only while the
   * load's token is still the token the account holds (`repairAfter`,
   * `Channels` and `Workspaces` check that), so a denial from before a new
   * sign-in cannot take away access the newer session has. And a channel
   * is not taken away when its workspace's channel list was saved since
   * the load was sent (`channelSavesBefore`): that list may be newer than
   * the refusal (the person was added back), and the next list load
   * settles it either way.
   *
   * The trade-off of that last rule: a list the server sent before the
   * removal, but saved after the request went out, also makes the late
   * refusal ignored. The channel then stays in the list and the cache
   * until the next list load, or the next answer of the latest sequences
   * (`keepOnlyChannels`), takes it away.
   */
  const loadFailed = (
    what: string,
    load: StartedMessagesLoad,
    channelSavesBefore: number,
    failure: ChannelsCallFailure,
    finish: (current: MessagesState) => MessagesState,
  ) =>
    Effect.gen(function* () {
      yield* Effect.logWarning(`${what} failed: ${describeFailure(failure)}`);
      const wasLatest = yield* modifyState((current) => {
        const next = finish(current);
        return [next !== current, next] as const;
      });
      if (wasLatest) {
        yield* repairAfter(load, load.token, failure);
        return;
      }
      // `repairAfter` checks the token.
      const lateGone =
        failure instanceof WorkspaceNotFound ||
        (failure instanceof ChannelNotFound &&
          (yield* cache.channelSaves(load.accountId, load.workspaceId)) === channelSavesBefore);
      if (lateGone) {
        yield* repairAfter(load, load.token, failure);
      }
    });

  /**
   * Loads the newest page with `load`, saves it in the cache, and records
   * the answer while it is still the latest. Returns whether the server
   * answered.
   *
   * Callers must run `catchUp` after it (as `runCheck` does): while this
   * load is out, `channelAdvanced` only notes the sequence it heard of, so
   * a notice that arrived meanwhile is caught up only then.
   */
  const loadNewest = (load: StartedMessagesLoad): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const channelSavesBefore = yield* cache.channelSaves(load.accountId, load.workspaceId);
      const answer = yield* server
        .listMessagesBefore(load.token, load.workspaceId, load.channelId, {
          limit: messagePageSize,
        })
        .pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        yield* cache.saveMessages(load, answer.success.messages);
        yield* updateState((current) =>
          finishNewestLoad(current, load.load, { kind: "loaded", page: answer.success }),
        );
        return true;
      }
      yield* loadFailed("Loading messages", load, channelSavesBefore, answer.failure, (current) =>
        finishNewestLoad(current, load.load, { kind: "failed" }),
      );
      return false;
    });

  /**
   * Loads the page after `load.after`, saves it in the cache, and records
   * the answer while it is still the latest. Returns whether the server
   * answered.
   */
  const loadAfter = (load: StartedCatchUp): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const channelSavesBefore = yield* cache.channelSaves(load.accountId, load.workspaceId);
      const answer = yield* server
        .listMessagesAfter(load.token, load.workspaceId, load.channelId, {
          after: load.after,
          limit: catchUpPageSize,
        })
        .pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        yield* cache.saveMessages(load, answer.success.messages);
        yield* updateState((current) =>
          finishCatchUp(current, load.load, { kind: "loaded", page: answer.success }),
        );
        return true;
      }
      yield* loadFailed(
        "Catching up messages",
        load,
        channelSavesBefore,
        answer.failure,
        (current) => finishCatchUp(current, load.load, { kind: "failed" }),
      );
      return false;
    });

  /** Runs one step of looking for newer messages. Returns whether the server answered. */
  const runStep = (step: CatchUpStep) =>
    step.kind === "newest" ? loadNewest(step) : loadAfter(step);

  /**
   * Catches the channel on screen up to the latest sequence it has heard
   * of, one load at a time (see `startCatchUp`), and waits for it. It
   * stops when nothing is missing, when another load is out (whoever runs
   * that one looks again after it), after a failure, and after a load that
   * brought nothing newer (a notice ahead of what the server shows), so a
   * server that keeps failing or disagreeing is not asked again and again:
   * the next notice, refresh or reconnect tries again.
   */
  const catchUp: Effect.Effect<void> = Effect.gen(function* () {
    let progressed = true;
    while (progressed) {
      const newestBefore = newestLoadedSequence(yield* Ref.get(state));
      const step = yield* modifyState(startCatchUp);
      if (step === undefined || !(yield* runStep(step))) {
        return;
      }
      progressed = newestLoadedSequence(yield* Ref.get(state)) > newestBefore;
    }
  });

  /**
   * Runs a step that looks for newer messages, then catches up with
   * anything it found missing, or the live connection reported meanwhile.
   */
  const runCheck = (step: CatchUpStep): Effect.Effect<void> =>
    runStep(step).pipe(Effect.flatMap((answered) => (answered ? catchUp : Effect.void)));

  /** Looks for newer messages in the channel on screen, and waits for the answer. */
  const checkForNewer = Effect.gen(function* () {
    const started = yield* modifyState(startCheckForNewer);
    if (started !== undefined) {
      yield* runCheck(started);
    }
  });

  const channelAdvanced = (key: ChannelKey, sequence: number) =>
    Effect.gen(function* () {
      // Not told to the window: the number is not in the view.
      yield* Ref.update(state, (current) => noteLatestSequence(current, key, sequence));
      yield* catchUp;
    });

  const catchUpWorkspace = (session: SignedInSession, workspaceId: string) =>
    Effect.gen(function* () {
      // Read before the request goes out: see `keepOnlyChannels` below.
      const channelSavesBefore = yield* cache.channelSaves(session.accountId, workspaceId);
      const answer = yield* server
        .listChannelSequences(session.token, workspaceId)
        .pipe(Effect.result);
      const onScreen = (yield* Ref.get(state)).channel?.target;
      const onScreenHere =
        onScreen !== undefined &&
        onScreen.accountId === session.accountId &&
        onScreen.workspaceId === workspaceId;
      if (Result.isFailure(answer)) {
        const failure = answer.failure;
        yield* Effect.logWarning(
          `Loading the channels' latest messages failed: ${describeFailure(failure)}`,
        );
        if (failure instanceof WorkspaceNotFound) {
          // Only for the session the answer speaks for, as below.
          if (yield* isCurrentSession(session)) {
            yield* updateState((current) =>
              forgetWorkspace(current, session.accountId, workspaceId),
            );
            yield* channels.workspaceGone(session, workspaceId);
          }
          return;
        }
        if (failure instanceof NotSignedIn) {
          yield* checkAccountsLater;
          return;
        }
        // As before there was this request: the channel on screen looks
        // for itself.
        if (onScreenHere) {
          yield* checkForNewer;
        }
        return;
      }
      const sequences = answer.success.channels;
      // The answer lists every channel the person is in there, so a cached
      // channel it leaves out is gone for them: removed from a private
      // channel while another workspace was on screen, where no channel
      // list loads. Only for the session the answer speaks for, and the
      // cache gives way to a channel list saved since the request went out.
      if (yield* isCurrentSession(session)) {
        yield* cache.keepOnlyChannels(
          session.accountId,
          workspaceId,
          sequences.map((channel) => channel.channelId),
          channelSavesBefore,
        );
      }
      // Not told to the window: the numbers are not in the view.
      yield* Ref.update(state, (current) =>
        noteLatestSequences(current, session.accountId, workspaceId, sequences),
      );
      if (!onScreenHere) {
        return;
      }
      if (!sequences.some((channel) => channel.channelId === onScreen.channelId)) {
        // A channel the person only views is not in the answer.
        yield* checkForNewer;
        return;
      }
      yield* catchUp;
      const confirmed = yield* Ref.modify(state, (current) => {
        const next = confirmUpToDate(current, onScreen);
        return [next !== current, next] as const;
      });
      if (confirmed) {
        yield* publish;
      }
    });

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
    const cached =
      onScreen !== undefined && (shown === undefined || !isSameChannel(shown, onScreen))
        ? yield* cache.newestMessages(onScreen, messagePageSize)
        : [];
    const [started, changed] = yield* Ref.modify(state, (current) => {
      const [load, next] = followChannel(current, onScreen, cached);
      return [[load, next !== current] as const, next];
    });
    if (changed) {
      yield* publish;
    }
    if (started !== undefined) {
      yield* Effect.forkIn(runCheck(started), scope);
    }
  }).pipe(Semaphore.withPermit(followLock));

  /**
   * Whether `key` is the channel on screen, which the window's actions
   * name: a click that lands after the channel changed does nothing to the
   * new one. Logs when it is not.
   */
  const onScreenOrLog = (key: ChannelKey, what: string) =>
    Effect.gen(function* () {
      if (isOnScreen(yield* Ref.get(state), key)) {
        return true;
      }
      yield* Effect.logWarning(
        `The window asked to ${what} in a channel that is not on screen; nothing was done.`,
      );
      return false;
    });

  // The window calls this whenever it gets focus, so it shows no notice.
  // `startCheckForNewer` does nothing when there is no channel or no token.
  const refresh = checkForNewer;

  const loadOlder = (accountId: string, workspaceId: string, channelId: string) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const key = { accountId, workspaceId, channelId };
      if (!(yield* onScreenOrLog(key, "load older messages"))) {
        return;
      }
      const started = yield* modifyState(startOlderLoad);
      if (started === undefined) {
        return;
      }
      // The cache first: its messages are one run, so they continue the
      // list exactly when the newest of them is the one just before.
      const cached = yield* cache.messagesBefore(started, started.before, messagePageSize);
      const firstCached = cached[0]?.sequence;
      if (firstCached !== undefined && cached.at(-1)?.sequence === started.before - 1) {
        yield* updateState((current) =>
          finishOlderLoad(current, started.load, {
            kind: "cached",
            messages: cached,
            // Sequences start at 1 with no gaps.
            hasOlder: firstCached > 1,
          }),
        );
        return;
      }
      const { token } = started;
      if (token === undefined) {
        // Without a token the server cannot be asked: as when it cannot be reached.
        yield* updateState((current) => finishOlderLoad(current, started.load, { kind: "failed" }));
        return;
      }
      const channelSavesBefore = yield* cache.channelSaves(started.accountId, workspaceId);
      const answer = yield* server
        .listMessagesBefore(token, workspaceId, channelId, {
          before: started.before,
          limit: messagePageSize,
        })
        .pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        yield* cache.saveMessages(started, answer.success.messages);
        yield* updateState((current) =>
          finishOlderLoad(current, started.load, { kind: "loaded", page: answer.success }),
        );
        return;
      }
      yield* loadFailed(
        "Loading older messages",
        { ...started, token },
        channelSavesBefore,
        answer.failure,
        (current) => finishOlderLoad(current, started.load, { kind: "failed" }),
      );
    });

  /**
   * Runs a send that `startSend` or `startRetry` made the channel's unsent
   * message, and records the answer: the message saved, or why it failed.
   */
  const runSend = (started: StartedSend) =>
    Effect.gen(function* () {
      const key: ChannelKey = {
        accountId: started.accountId,
        workspaceId: started.workspaceId,
        channelId: started.channelId,
      };
      const { clientMessageId, text } = started;
      const lookup = yield* findSession(accounts, key.accountId);
      if (!lookup.found) {
        yield* updateState((current) => failSend(current, key, clientMessageId, lookup.notice));
        return;
      }
      const { token } = lookup.session;
      const answer = yield* server
        .sendMessage(token, key.workspaceId, key.channelId, { clientMessageId, text })
        .pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        const { message } = answer.success;
        const saved = { ...key, token, clientMessageId, message };
        const step = yield* modifyState((current) => finishSavedSend(current, saved));
        // The message alone, saved with `saveSentMessage`: when others
        // posted since the cached history (the person may have switched
        // channels before this answer came), it is left out rather than
        // replacing that history, and catching up brings it later.
        if (step.kind === "shown") {
          yield* cache.saveSentMessage(key, message);
          if (step.reload !== undefined) {
            yield* Effect.forkIn(runCheck({ kind: "newest", ...step.reload }), scope);
          }
          return;
        }
        // Only this load: `finishSavedSendAfterLoad` must follow its answer.
        // The message is saved in the cache after the page, which joins
        // the cached run.
        yield* loadNewest(step.load);
        yield* cache.saveSentMessage(key, message);
        yield* updateState((current) => finishSavedSendAfterLoad(current, saved, step.load.load));
        yield* catchUp;
        return;
      }
      const failure = answer.failure;
      yield* Effect.logWarning(`Sending a message failed: ${describeFailure(failure)}`);
      if (yield* repairAfter(key, token, failure)) {
        return;
      }
      yield* updateState((current) => failSend(current, key, clientMessageId, problemFor(failure)));
      if (failure instanceof WorkspaceActionNotAllowed) {
        // The person is not in the channel (any more): the channels view
        // learns it, and the window offers Join.
        yield* channels.refresh;
      }
    });

  const send = (accountId: string, workspaceId: string, channelId: string, text: string) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const key = { accountId, workspaceId, channelId };
      if (!(yield* onScreenOrLog(key, "send a message"))) {
        return;
      }
      // The main process makes the id, never the window: it is what keeps a
      // retry from posting the message twice.
      const newClientMessageId = yield* Effect.sync(() => crypto.randomUUID());
      const started = yield* modifyState((current) =>
        startSend(current, key, text, newClientMessageId),
      );
      if (started === undefined) {
        yield* Effect.logWarning(
          "The window sent a message while another was being sent in that channel; nothing was done.",
        );
        return;
      }
      yield* runSend(started);
    });

  const retryUnsent = (accountId: string, workspaceId: string, channelId: string) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const key = { accountId, workspaceId, channelId };
      if (!(yield* onScreenOrLog(key, "send a message again"))) {
        return;
      }
      const started = yield* modifyState((current) => startRetry(current, key));
      if (started === undefined) {
        // Usually a load showed the message saved just before the click
        // arrived: there is nothing left to send.
        yield* Effect.logInfo(
          "The window asked to send a message again, but none had failed in that channel; nothing was done.",
        );
        return;
      }
      yield* runSend(started);
    });

  const openLink = (url: string) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      // The window drew the link only if the rule allowed it, but the window
      // is not trusted, so the rule is asked again here.
      const safeUrl = safeLinkUrl(url);
      if (safeUrl === undefined) {
        yield* Effect.logWarning(
          "The window asked to open a link that is not allowed; nothing was opened.",
        );
        return;
      }
      const opened = yield* browser.open(safeUrl).pipe(Effect.result);
      if (Result.isFailure(opened)) {
        yield* Effect.logWarning("Opening a link in the browser failed.");
        yield* setNotice(notices.linkNotOpened);
      }
    });

  /**
   * Follows the accounts: what is noted about an account that is gone or
   * signed out (each channel's latest sequence) is forgotten, so it does
   * not grow with every account that ever signed in this run. Not told to
   * the window: the numbers are not in the view.
   */
  const accountsChanged = Effect.gen(function* () {
    const { accounts: listed } = yield* accounts.view;
    const kept = new Set(
      listed.filter((account) => account.status !== "signed-out").map((account) => account.id),
    );
    yield* Ref.update(state, (current) => keepLatestKnownOf(current, kept));
  });

  // Follow every change of the channel on screen from now on, starting with the current one.
  yield* channels.follow(channelChanged);
  yield* channelChanged;
  yield* accounts.follow(accountsChanged);

  return Messages.of({
    view,
    refresh,
    channelAdvanced,
    catchUpWorkspace,
    newestLoadedIn: (key) =>
      Ref.get(state).pipe(Effect.map((current) => newestLoadedIn(current, key))),
    newestPostsIn: (key) =>
      Ref.get(state).pipe(Effect.map((current) => newestPostsIn(current, key))),
    loadOlder,
    send,
    retryUnsent,
    openLink,
  });
});

export class Messages extends Context.Service<
  Messages,
  {
    /** The view as it crosses IPC: the messages are stored already encoded. */
    readonly view: Effect.Effect<MessagesViewEncoded>;
    /**
     * Looks for messages newer than the newest loaded in the channel on
     * screen. It shows no notice, since the window calls it whenever it
     * gets focus.
     */
    readonly refresh: Effect.Effect<void>;
    /**
     * The live connection says channel `key` has a new message: its latest
     * sequence is at least `sequence`. The number is kept for any channel,
     * so one opened later knows how far behind it is. When `key` is the
     * channel on screen and that is past the newest loaded message, what is
     * missing is fetched, and this waits for it; when a load is out
     * already, it only notes the number, which that load's caller then
     * catches up to. A number already reached does nothing.
     */
    channelAdvanced(key: ChannelKey, sequence: number): Effect.Effect<void>;
    /**
     * A live connection to `workspaceId` with `session` opened, or passed a
     * check: asks the server, in one request, the latest sequence of every
     * channel the person is in there, notes each, and catches up the
     * channel on screen if it is one of them and behind; any other channel
     * catches up when it is opened. A channel on screen that is not in the
     * answer (one only viewed) looks for newer messages itself.
     */
    catchUpWorkspace(session: SignedInSession, workspaceId: string): Effect.Effect<void>;
    /**
     * The newest loaded message's sequence in `key` (0 when none is
     * loaded), or `undefined` when `key` is not the channel on screen.
     * For `Live`, which marks where someone's typing started.
     */
    newestLoadedIn(key: ChannelKey): Effect.Effect<number | undefined>;
    /**
     * The sequence of each author's newest loaded message in `key`, by
     * user id, or `undefined` when `key` is not the channel on screen. For
     * `Live`, which ends the typing of someone whose message landed.
     */
    newestPostsIn(key: ChannelKey): Effect.Effect<ReadonlyMap<string, number> | undefined>;
    /** Loads the page before the first loaded message, if there are older ones. */
    loadOlder(accountId: string, workspaceId: string, channelId: string): Effect.Effect<void>;
    /**
     * Sends `text` to the channel on screen, as its unsent message until the
     * server saves it. It is always a new message with a new
     * `clientMessageId`; only `retryUnsent` sends a failed one again
     * (`messageLists.ts` says why). A send while one is out in that
     * channel does nothing.
     */
    send(
      accountId: string,
      workspaceId: string,
      channelId: string,
      text: string,
    ): Effect.Effect<void>;
    /**
     * Sends the channel's failed unsent message again, with its own text and
     * `clientMessageId`, so it is saved at most once. Does nothing when the
     * channel has no failed message, such as when a load has just shown it
     * saved.
     */
    retryUnsent(accountId: string, workspaceId: string, channelId: string): Effect.Effect<void>;
    /** Opens a link from a message in the system browser, if `safeLinkUrl` allows it. */
    openLink(url: string): Effect.Effect<void>;
  }
>()("@zeke/desktop/Messages") {
  static readonly layer = Layer.effect(Messages, makeMessages);
}
