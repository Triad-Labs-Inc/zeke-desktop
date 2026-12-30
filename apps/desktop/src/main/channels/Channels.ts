import {
  type AddConversationPeopleHistory,
  type AddConversationPeopleOutcome,
  canAddPeopleToConversation,
  canHideConversation,
  type Channel,
  type ChannelList,
  ChannelNameTaken,
  channelNameRule,
  ChannelNotFound,
  type ChannelsView,
  type ChannelView,
  type ChannelVisibility,
  InvalidWorkspaceRequest,
  MemberNotFound,
  type MessageRetentionSaveAnswer,
  NotSignedIn,
  type OpenedConversation,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
} from "@zeke/shared";
import { normalizeChannelDescription } from "@zeke/shared/channelNames";
import type { RetentionChoice } from "@zeke/shared/messageRetention";
import { retentionNotSaved, retentionSaved } from "../messageRetention/retentionSaves.ts";
import { Context, DateTime, Effect, Layer, Option, Ref, Result, Semaphore } from "effect";
import { Accounts, type SignedInSession } from "../accounts/Accounts.ts";
import {
  describeFailure,
  findSession,
  isCurrentSession,
  sessionNotices,
} from "../accounts/accountSessions.ts";
import { Cache } from "../cache/Cache.ts";
import type { ChannelKey } from "../channelKey.ts";
import {
  type ChannelsCallFailure,
  RequestNotEncoded,
  ServerApi,
  ServerUnreachable,
} from "../ServerApi.ts";
import { refusalSentence } from "../serverRefusals.ts";
import { createSharedChannelNoticeFor } from "../slack/slackNotices.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";
import {
  ChannelSelectionFile,
  readRememberedChannels,
  writeRememberedChannels,
} from "./ChannelSelectionFile.ts";
import {
  addChannel,
  addConversation,
  bumpConversation,
  enterMessage,
  type EntryMessage,
  type ChannelOnScreen,
  channelNameOf,
  channelOf,
  channelOnScreen,
  channelsForView,
  type ChannelsLoadOutcome,
  type ChannelsState,
  finishBrowseLoad,
  finishCandidatesLoad,
  finishLoad,
  finishPeopleLoad,
  followSelection,
  fromChannel,
  fromChannelList,
  fromConversation,
  heldSlackPersonIn,
  isConversation,
  isOnScreen,
  isTarget,
  lacksEntry,
  loadAgainAfterBump,
  mergeChannelSlackPeople,
  noChannels,
  placeNameOf,
  removeChannel,
  replaceChannel,
  setChannels,
  setPeople,
  type StartedChannelsLoad,
  startBrowseLoad,
  startCandidatesLoad,
  startLoad,
  startPeopleLoad,
  unlistedIdsOfState,
} from "./channelLists.ts";
import {
  applyChannelFieldOptimistically,
  channelFieldPatch,
  finishHide,
  joinChannelHere,
  leaveChannelHere,
  restoreFavoriteIfUnchanged,
  restoreJoinedChannel,
  restoreLeftChannel,
  revertChannelFieldIfUnchanged,
  rollbackHide,
  setFavoriteHere,
  setPinnedCountHere,
  setFavoriteOptimistically,
  startHide,
} from "./optimisticChannels.ts";
import {
  adoptViewedChannel,
  isListed,
  isViewingHiddenConversation,
  rememberChoice,
  startViewingChannel,
  startViewingConversation,
} from "./viewedChannels.ts";

/**
 * The channels of the selected workspace, as the window may know them. It
 * follows the selection (`Workspaces.follow`, like `Members`; see
 * `channelLists.ts` for which token is used and which answers count),
 * remembers the channel chosen in each workspace, and runs the actions the
 * window offers. The window shows buttons by `workspacePermissions.ts`, but
 * the server decides: a refusal comes back as a plain sentence in the
 * view's `notice`.
 *
 * The lists are loaded again when the workspace is selected, when a
 * channel is selected, when Browse opens, after every action, when the
 * window asks (`refresh`, which it does when it gets focus), and when
 * `Live` says the room reported a change or a live connection opened
 * (`refresh`, `refreshPeopleQuietly`). While a channel is being viewed,
 * `refresh` loads the public channels too, the list its name comes from.
 *
 * When the server answers that the person is not in the workspace, the
 * workspace leaves the rail (`Workspaces.workspaceGone`), as for the
 * members. When it answers that a channel is not there for them, the
 * channel leaves the list at once and the selection moves on.
 *
 * Conversations (direct messages) are in the same list (see
 * `channelLists.ts`). Starting one, adding people to one and hiding one
 * are actions of their own here; the channel actions do nothing for one.
 * A conversation refused by the conversation rules shows the server's own
 * sentence (`refusalSentence`). Starting one needs the server: offline it
 * says so (`notices.startNeedsConnection`) rather than waiting, unlike a
 * message.
 *
 * `Messages` follows the channel on screen (`follow` and `onScreen`), and
 * reports through `channelGone` and `workspaceGone` what its own calls
 * found gone, so those notices are shown in one place.
 *
 * The local cache holds each workspace's list of the person's channels as
 * the server last answered it: another workspace starts from it (see
 * `channelLists.ts`), it is saved after every load and every join or
 * leave answer, and a channel found gone is taken out of it with its
 * messages (a list without it does the same).
 */

/** Hears about every change, to pass it on to the window. */
export class ChannelsListener extends Context.Service<
  ChannelsListener,
  { changed(view: ChannelsView): Effect.Effect<void> }
>()("@zeke/desktop/ChannelsListener") {}

/** What people read when a channels action goes wrong. No ids, codes or jargon. */
export const notices = {
  ...sessionNotices,
  notAllowed: "Your role in this workspace does not allow that.",
  nameTaken: "Another channel in this workspace already has this name.",
  invalidName: channelNameRule,
  personGone: "That person is no longer in this workspace, or not in this channel.",
  notDone: "Zeke could not do that. Try again.",
  channelGone: (place: ReturnType<typeof placeNameOf>) => {
    if (place === undefined) {
      return "You are no longer in that channel, or it no longer exists.";
    }
    return place.kind === "conversation"
      ? `The conversation with ${place.name} is no longer there for you.`
      : `You are no longer in ${place.name}, or it no longer exists.`;
  },
  noLongerIn: (workspaceName: string) => `You are no longer in ${workspaceName}.`,
  startNeedsConnection:
    "Starting a conversation needs a connection. Try again when you are back online.",
} as const;

/**
 * How an action's refusal reads: `badRequest` is the notice for a 400;
 * with `serverSentences`, a `WorkspaceActionNotAllowed` reads as the
 * sentence the server sent (the conversation rules say why), and
 * `unreachable` replaces the notice for a server that could not be reached.
 */
interface RefusalWords {
  readonly badRequest: string;
  readonly serverSentences: boolean;
  readonly unreachable: string;
}

const channelWords = (badRequest: string = notices.notDone): RefusalWords => ({
  badRequest,
  serverSentences: false,
  unreachable: notices.unreachable,
});

const conversationWords: RefusalWords = {
  badRequest: notices.notDone,
  serverSentences: true,
  unreachable: notices.unreachable,
};

/** The workspace's name for "You are no longer in …", when the rail had none. */
const unnamedWorkspace = "this workspace";

/** The notice for a refused action, in `words`. */
const noticeFor = (failure: ChannelsCallFailure, words: RefusalWords) => {
  if (failure instanceof NotSignedIn) {
    return notices.signInAgain;
  }
  if (failure instanceof WorkspaceActionNotAllowed) {
    return (words.serverSentences ? refusalSentence(failure) : undefined) ?? notices.notAllowed;
  }
  if (failure instanceof ChannelNameTaken) {
    return notices.nameTaken;
  }
  if (failure instanceof MemberNotFound) {
    return notices.personGone;
  }
  if (failure instanceof InvalidWorkspaceRequest) {
    return words.badRequest;
  }
  if (failure instanceof RequestNotEncoded) {
    return notices.notDone;
  }
  return failure instanceof ServerUnreachable ? words.unreachable : notices.unreachable;
};

/** Whether `failure` means the channel or workspace itself is gone (so optimistic rollback is skipped). */
const isGoneFailure = (failure: ChannelsCallFailure) =>
  failure instanceof ChannelNotFound || failure instanceof WorkspaceNotFound;

/**
 * Whether a refusal sent with `session` is about the workspace on
 * screen: the one loaded with that token, or with none while the
 * account's token is checked again. `channelGone` and `workspaceGone`
 * then check that the token is still the one the account holds.
 */
const isRefusedTarget = (current: ChannelsState, workspaceId: string, session: SignedInSession) =>
  isTarget(current, workspaceId, session.token) ||
  (current.target !== undefined &&
    current.target.token === undefined &&
    current.target.accountId === session.accountId &&
    current.target.workspaceId === workspaceId);

const makeChannels = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const workspaces = yield* Workspaces;
  const cache = yield* Cache;
  const server = yield* ServerApi;
  const listener = yield* ChannelsListener;
  const selectionFile = yield* ChannelSelectionFile;
  // Loads started by a selection change run in the layer's scope.
  const scope = yield* Effect.scope;

  const state = yield* Ref.make<ChannelsState>(
    noChannels(yield* readRememberedChannels(selectionFile)),
  );
  // Selection changes run one at a time, so the last applies the newest
  // selection. Nothing that holds it calls another service's actions:
  // those tell their followers, which would wait for it.
  const followLock = yield* Semaphore.make(1);
  // Choices are written one at a time, so the file ends with the last.
  const writeLock = yield* Semaphore.make(1);

  const view: Effect.Effect<ChannelsView> = Effect.gen(function* () {
    const current = yield* Ref.get(state);
    return { _tag: "ChannelsView", workspace: channelsForView(current), notice: current.notice };
  });

  const followers = yield* Ref.make<ReadonlyArray<Effect.Effect<void>>>([]);

  const publish = Effect.gen(function* () {
    yield* listener.changed(yield* view);
    for (const follower of yield* Ref.get(followers)) {
      yield* follower;
    }
  });

  // Every change goes through these, which tell the window.
  const modifyState = <A>(modify: (current: ChannelsState) => readonly [A, ChannelsState]) =>
    Ref.modify(state, modify).pipe(Effect.tap(() => publish));
  const updateState = (update: (current: ChannelsState) => ChannelsState) =>
    modifyState((current) => [undefined, update(current)] as const);
  const setNotice = (notice: string | null) => updateState((current) => ({ ...current, notice }));

  /** Asks `Accounts`, the one place that drops a token, to check the accounts again. */
  const checkAccountsLater = Effect.forkIn(accounts.checkAccounts, scope).pipe(Effect.asVoid);

  /**
   * The workspace is gone for the person: it leaves the rail, the
   * selection moves on, and the notice says why. Only while `session`'s
   * token is still the token the account holds (see `isCurrentSession`).
   */
  const workspaceGone = (
    session: SignedInSession,
    workspaceId: string,
    workspaceName: string,
    options: { readonly quiet: boolean } = { quiet: false },
  ) =>
    Effect.gen(function* () {
      if (!(yield* isCurrentSession(accounts, session))) {
        return;
      }
      yield* workspaces.workspaceGone(session, workspaceId);
      if (!options.quiet) {
        yield* setNotice(notices.noLongerIn(workspaceName));
      }
    });

  /**
   * The channel is gone for the person: it leaves the lists and the cache,
   * the selection moves on (see `selectedChannelId`), and the notice says
   * why. Only while `session`'s token is still the token the account
   * holds (see `isCurrentSession`).
   */
  const channelGone = (
    session: SignedInSession,
    channelId: string,
    options: {
      readonly quiet: boolean;
      readonly place?: ReturnType<typeof placeNameOf>;
    } = { quiet: false },
  ) =>
    Effect.gen(function* () {
      if (!(yield* isCurrentSession(accounts, session))) {
        return;
      }
      const [target, started] = yield* modifyState((current) => {
        const [load, removed] = removeChannel(current, channelId);
        return [
          [current.target, load] as const,
          options.quiet
            ? removed
            : {
                ...removed,
                notice: notices.channelGone(options.place ?? placeNameOf(current, channelId)),
              },
        ];
      });
      if (target !== undefined) {
        yield* cache.forgetChannel({ ...target, channelId });
      }
      // The load that replaces the one `removeChannel` forgot.
      if (started !== undefined) {
        yield* Effect.forkIn(runLoad(started), scope);
      }
    });

  /**
   * Saves `snapshot`'s channels in the cache when it holds a server-confirmed
   * loaded list: after a load that actually applied, a join, or a leave.
   */
  const saveStateToCache = (snapshot: ChannelsState) => {
    const { target, status, channels, hiddenConversations } = snapshot;
    if (target === undefined || status !== "loaded") {
      return Effect.void;
    }
    return cache.saveChannels(
      target.accountId,
      target.workspaceId,
      channels,
      unlistedIdsOfState(snapshot),
      hiddenConversations,
    );
  };

  const saveToCache = Effect.flatMap(Ref.get(state), saveStateToCache);

  /**
   * Saves conversation `key` of the list in the cache, as it is now, after
   * a message moved it with no load of the list: the one row, so a start
   * offline shows its preview and place.
   */
  const saveConversationToCache = (key: ChannelKey) =>
    Effect.flatMap(Ref.get(state), (current) => {
      const conversation = isOnScreen(current, key.accountId, key.workspaceId)
        ? current.channels.find((channel) => channel.id === key.channelId)?.conversation
        : undefined;
      return conversation === undefined || conversation === null
        ? Effect.void
        : cache.saveConversation(key, conversation);
    });

  /**
   * What every failed load does besides recording it: a workspace or
   * channel that is gone is taken away, and a 401 asks for the accounts to
   * be checked again. `finished` is the state the failure was recorded in,
   * or `undefined` when the load was no longer the latest, which changes
   * nothing.
   */
  const loadFailed = (
    load: StartedChannelsLoad,
    failure: ChannelsCallFailure,
    finished: ChannelsState | undefined,
    channelId?: string,
  ) =>
    Effect.gen(function* () {
      if (finished === undefined) {
        return;
      }
      if (failure instanceof WorkspaceNotFound) {
        yield* workspaceGone(
          { accountId: load.accountId, token: load.token },
          load.workspaceId,
          finished.target?.workspaceName ?? unnamedWorkspace,
        );
      }
      if (failure instanceof ChannelNotFound && channelId !== undefined) {
        yield* channelGone({ accountId: load.accountId, token: load.token }, channelId);
      }
      if (failure instanceof NotSignedIn) {
        yield* checkAccountsLater;
      }
    });

  /**
   * Runs one load: sends `call`, then records its answer with `finish`
   * while it is still the latest load of its list. Returns the state once
   * `finish` recorded it, loaded or failed, or `undefined` if stale.
   */
  const runAnyLoad = <Loaded>(
    what: string,
    load: StartedChannelsLoad,
    call: Effect.Effect<Loaded, ChannelsCallFailure>,
    finish: (
      current: ChannelsState,
      load: number,
      outcome: ChannelsLoadOutcome<Loaded>,
    ) => ChannelsState,
    channelId?: string,
  ): Effect.Effect<ChannelsState | undefined> =>
    Effect.gen(function* () {
      const answer = yield* call.pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        return yield* modifyState((current) => {
          const next = finish(current, load.load, { kind: "loaded", ...answer.success });
          return [next === current ? undefined : next, next] as const;
        });
      }
      yield* Effect.logWarning(`Loading ${what} failed: ${describeFailure(answer.failure)}`);
      const finished = yield* modifyState((current) => {
        const next = finish(current, load.load, { kind: "failed" });
        return [next === current ? undefined : next, next] as const;
      });
      yield* loadFailed(load, answer.failure, finished, channelId);
      return finished;
    });

  /**
   * After a load: when the person is now in the channel they were viewing,
   * it becomes their remembered choice (see `adoptViewedChannel`). It
   * tells the window only when something changed.
   */
  const adoptViewed = Effect.gen(function* () {
    const remembered = yield* Ref.modify(state, adoptViewedChannel);
    if (remembered === undefined) {
      return;
    }
    yield* publish;
    yield* writeRememberedChannels(selectionFile, remembered);
  }).pipe(Semaphore.withPermit(writeLock));

  const runLoad = (load: StartedChannelsLoad): Effect.Effect<void> =>
    Effect.gen(function* () {
      const finished = yield* runAnyLoad(
        "channels",
        load,
        server
          .listChannels(load.token, load.workspaceId)
          .pipe(Effect.map((answer) => fromChannelList(answer, load.accountId))),
        finishLoad,
      );
      // Only persist and follow up when this load was still the latest; a stale
      // load dropped by an optimistic action must never write unconfirmed
      // optimistic state to the SQLite cache or re-fire a bump reload mid-flight.
      if (finished === undefined) {
        return;
      }
      if (finished.status === "loaded") {
        yield* saveStateToCache(finished);
        yield* adoptViewed;
      }
      // A conversation moved while this load was out: one more load, so
      // the server's order wins over an answer older than the move, or the
      // list a failure left as it was is brought up to date.
      const again = yield* modifyState(loadAgainAfterBump);
      if (again !== undefined) {
        yield* runLoad(again);
      }
    });

  /** Loads the person's channels again, and waits for the answer. */
  const reload = Effect.gen(function* () {
    const started = yield* modifyState(startLoad);
    if (started !== undefined) {
      yield* runLoad(started);
    }
  });

  /**
   * Loads the public channels again, and waits for the answer. It is the
   * one list that carries the fields of a channel being viewed, which is
   * not in the person's own list.
   */
  const reloadPublic = Effect.gen(function* () {
    const started = yield* modifyState(startBrowseLoad);
    if (started === undefined) {
      return;
    }
    yield* runAnyLoad(
      "public channels",
      started,
      server
        .listPublicChannels(started.token, started.workspaceId)
        .pipe(Effect.map((answer) => ({ list: answer.channels.map(fromChannel) }))),
      finishBrowseLoad,
    );
  });

  /** Loads the people the person may message again, and waits for the answer. */
  const reloadCandidates = Effect.gen(function* () {
    const started = yield* modifyState(startCandidatesLoad);
    if (started === undefined) {
      return;
    }
    yield* runAnyLoad(
      "conversation candidates",
      started,
      server
        .listConversationCandidates(started.token, started.workspaceId)
        .pipe(Effect.map((answer) => ({ list: answer.people }))),
      finishCandidatesLoad,
    );
  });

  /** Loads `channelId`'s people again, and waits for the answer. */
  const reloadPeople = (channelId: string) =>
    Effect.gen(function* () {
      const started = yield* modifyState((current) => startPeopleLoad(current, channelId));
      if (started === undefined) {
        return;
      }
      yield* runAnyLoad(
        "channel people",
        started,
        server.listChannelMembers(started.token, started.workspaceId, channelId).pipe(
          Effect.map((answer) => ({
            list: answer.members,
            slackPeople: answer.slackPeople ?? [],
            slackPeopleHasMore: answer.slackPeopleHasMore === true,
          })),
        ),
        finishPeopleLoad,
        channelId,
      );
    });

  /**
   * Follows the selection. `Workspaces` runs it inside each of its
   * changes, so the load it starts runs in the background.
   */
  const selectionChanged = Effect.gen(function* () {
    const workspacesView = yield* workspaces.view;
    const accountsView = yield* accounts.view;
    const sessions = yield* accounts.signedInSessions;
    const selected = workspacesView.selected;
    // Only another workspace starts from the cache; this runs under the
    // lock, so the state cannot change before `followSelection` reads it.
    const fromCache =
      selected !== null &&
      !isOnScreen(yield* Ref.get(state), selected.accountId, selected.workspaceId);
    const cached = fromCache ? yield* cache.channels(selected.accountId, selected.workspaceId) : [];
    const cachedHidden = fromCache
      ? yield* cache.hiddenConversations(selected.accountId, selected.workspaceId)
      : [];
    const started = yield* modifyState((current) => {
      if (selected === null) {
        return followSelection(current, null, []);
      }
      const workspace = workspacesView.accounts
        .find((list) => list.accountId === selected.accountId)
        ?.workspaces.find((candidate) => candidate.id === selected.workspaceId);
      const status = accountsView.accounts.find(
        (account) => account.id === selected.accountId,
      )?.status;
      return followSelection(
        current,
        {
          ...selected,
          workspaceName: workspace?.name ?? unnamedWorkspace,
          token: sessions.find((session) => session.accountId === selected.accountId)?.token,
          accountChecking: status === "checking",
        },
        cached,
        cachedHidden,
      );
    });
    if (started !== undefined) {
      yield* Effect.forkIn(runLoad(started), scope);
    }
  }).pipe(Semaphore.withPermit(followLock));

  /**
   * The account's session for an action on the workspace on screen, or
   * `undefined` after logging or showing why there is none. The window
   * names the workspace, so a click that lands after the selection
   * changed does nothing to the newly selected one.
   */
  const sessionFor = (accountId: string, workspaceId: string) =>
    Effect.gen(function* () {
      if (!isOnScreen(yield* Ref.get(state), accountId, workspaceId)) {
        yield* Effect.logWarning(
          "The window acted on a workspace that is not on screen; nothing was done.",
        );
        return undefined;
      }
      const lookup = yield* findSession(accounts, accountId);
      if (lookup.found) {
        return lookup.session;
      }
      yield* setNotice(lookup.notice);
      return undefined;
    });

  /**
   * A call sent with `session` found the channel gone: on screen, as
   * `channelGone`; otherwise nothing to show, but the cache keeps nothing
   * of it, unless a newer sign-in holds the account now.
   */
  const channelRefused = (
    session: SignedInSession,
    workspaceId: string,
    channelId: string,
    options?: {
      readonly quiet: boolean;
      readonly place?: ReturnType<typeof placeNameOf>;
    },
  ) =>
    Effect.gen(function* () {
      if (isRefusedTarget(yield* Ref.get(state), workspaceId, session)) {
        yield* channelGone(session, channelId, options);
        return;
      }
      if (yield* isCurrentSession(accounts, session)) {
        yield* cache.forgetChannel({ accountId: session.accountId, workspaceId, channelId });
      }
    });

  /**
   * A call sent with `session` found the workspace gone: on screen, as
   * `workspaceGone`; otherwise it leaves the rail and the cache without a
   * notice (`Workspaces.workspaceGone` checks the session).
   */
  const workspaceRefused = (
    session: SignedInSession,
    workspaceId: string,
    options?: { readonly quiet: boolean },
  ) =>
    Effect.gen(function* () {
      const current = yield* Ref.get(state);
      if (isRefusedTarget(current, workspaceId, session)) {
        yield* workspaceGone(
          session,
          workspaceId,
          current.target?.workspaceName ?? unnamedWorkspace,
          options,
        );
        return;
      }
      yield* workspaces.workspaceGone(session, workspaceId);
    });

  /** Shows a refused action, and repairs what the refusal says is out of date. */
  const actionFailed = (
    session: SignedInSession,
    workspaceId: string,
    channelId: string | undefined,
    failure: ChannelsCallFailure,
    words: RefusalWords,
    place?: ReturnType<typeof placeNameOf>,
  ) =>
    Effect.gen(function* () {
      yield* Effect.logWarning(`A channels action failed: ${describeFailure(failure)}`);
      // Before the check of what is on screen: the person may have
      // switched workspace, or the token may be checked again, by the time
      // the refusal arrives, and the cache must still lose what the server
      // said is gone. The notice shows only for what is on screen.
      if (failure instanceof WorkspaceNotFound) {
        yield* workspaceRefused(session, workspaceId);
        return;
      }
      if (failure instanceof ChannelNotFound && channelId !== undefined) {
        yield* channelRefused(session, workspaceId, channelId, { quiet: false, place });
        return;
      }
      if (!isTarget(yield* Ref.get(state), workspaceId, session.token)) {
        // Another workspace is on screen by now; its lists are not touched.
        return;
      }
      if (failure instanceof NotSignedIn) {
        yield* checkAccountsLater;
      }
      if (failure instanceof WorkspaceActionNotAllowed || failure instanceof MemberNotFound) {
        // Something on screen was out of date: the person's own role, their
        // channels, or the people of the channel the action named, who may
        // have been removed from it or left the workspace meanwhile; for a
        // conversation, someone picked who has left. Loading them again
        // keeps a retry from failing the same way.
        yield* reload;
        if (failure instanceof MemberNotFound && (yield* Ref.get(state)).candidates !== null) {
          yield* reloadCandidates;
        }
        // Each load waits for the server, and meanwhile the person may have
        // switched workspace or opened another channel's people. So the
        // state is read again after each: the people are loaded again only
        // while this workspace is still on screen and the people shown are
        // still this channel's, and the notice is shown only while this
        // workspace is still on screen.
        const afterReload = yield* Ref.get(state);
        if (!isTarget(afterReload, workspaceId, session.token)) {
          return;
        }
        if (afterReload.browse !== null || afterReload.viewedChannel !== null) {
          yield* reloadPublic;
          if (!isTarget(yield* Ref.get(state), workspaceId, session.token)) {
            return;
          }
        }
        if (channelId !== undefined && afterReload.people?.channelId === channelId) {
          yield* reloadPeople(channelId);
          if (!isTarget(yield* Ref.get(state), workspaceId, session.token)) {
            return;
          }
        }
      }
      yield* setNotice(noticeFor(failure, words));
    });

  /**
   * Sends one call of an action on the workspace on screen with the
   * account's token, reporting any refusal through `actionFailed` and
   * returning the full `Result` so optimistic callers know whether the
   * target is gone (`ChannelNotFound` / `WorkspaceNotFound`) before rolling
   * back. The caller clears the notice first.
   */
  const callForResult = <A>(
    session: SignedInSession,
    workspaceId: string,
    channelId: string | undefined,
    call: (token: string) => Effect.Effect<A, ChannelsCallFailure>,
    words: RefusalWords,
    place?: ReturnType<typeof placeNameOf>,
  ): Effect.Effect<Result.Result<A, ChannelsCallFailure>> =>
    Effect.gen(function* () {
      const answer = yield* call(session.token).pipe(Effect.result);
      if (Result.isFailure(answer)) {
        yield* actionFailed(session, workspaceId, channelId, answer.failure, words, place);
      }
      return answer;
    });

  /** {@link callForResult} as an `Option` for callers that do not inspect the failure. */
  const callFor = <A>(
    session: SignedInSession,
    workspaceId: string,
    channelId: string | undefined,
    call: (token: string) => Effect.Effect<A, ChannelsCallFailure>,
    words: RefusalWords,
  ): Effect.Effect<Option.Option<A>> =>
    Effect.map(callForResult(session, workspaceId, channelId, call, words), (answer) =>
      Result.isSuccess(answer) ? Option.some(answer.success) : Option.none(),
    );

  /**
   * Runs one optimistic action on `channelId` of the workspace on screen:
   * clears the notice, resolves the session, atomically captures `prePlace`
   * and applies `preview` (recording `listVersion` and whether an in-flight
   * load was dropped), sends `call`, rolls back on non-gone failure (restarting
   * a dropped load if the workspace would otherwise stay stranded in `loading`),
   * or invokes `succeeded` on confirmation.
   */
  const actOptimistic = <A, R>(options: {
    readonly accountId: string;
    readonly workspaceId: string;
    readonly channelId: string;
    readonly preview: (latest: ChannelsState) => readonly [R | undefined, ChannelsState];
    readonly call: (token: string) => Effect.Effect<A, ChannelsCallFailure>;
    readonly rollback: (
      latest: ChannelsState,
      saved: R,
      versions: { readonly listVersion: number; readonly channelVersion: number },
    ) => ChannelsState;
    readonly succeeded: (session: SignedInSession, answer: A) => Effect.Effect<void>;
    readonly words?: RefusalWords;
  }) =>
    Effect.gen(function* () {
      const { accountId, workspaceId, channelId, preview, call, rollback, succeeded, words } =
        options;
      yield* setNotice(null);
      const session = yield* sessionFor(accountId, workspaceId);
      if (session === undefined) {
        return;
      }
      const optimistic = yield* modifyState((latest) => {
        if (!isTarget(latest, workspaceId, session.token)) {
          return [undefined, latest] as const;
        }
        const prePlace = placeNameOf(latest, channelId);
        const [saved, next] = preview(latest);
        return [
          {
            saved,
            prePlace,
            versions: {
              listVersion: next.listVersion,
              channelVersion: next.channelVersions.get(channelId) ?? 0,
            },
          },
          next,
        ] as const;
      });
      const answer = yield* callForResult(
        session,
        workspaceId,
        channelId,
        call,
        words ?? channelWords(),
        optimistic?.prePlace,
      );
      if (Result.isFailure(answer)) {
        if (optimistic !== undefined && !isGoneFailure(answer.failure)) {
          const started = yield* modifyState((latest) => {
            if (!isTarget(latest, workspaceId, session.token)) {
              return [undefined, latest] as const;
            }
            const restored =
              optimistic.saved === undefined
                ? latest
                : rollback(latest, optimistic.saved, optimistic.versions);
            if (restored.load === undefined && restored.status === "loading") {
              return startLoad(restored);
            }
            return [undefined, restored] as const;
          });
          if (started !== undefined) {
            yield* runLoad(started);
          }
        }
        return;
      }
      yield* succeeded(session, answer.success);
    });

  /**
   * Runs one action on the workspace on screen: clears the notice, sends
   * `call` with the account's token, then runs `succeeded` with the
   * answer, or shows the refusal (see `callFor`).
   */
  const act = <A>(
    accountId: string,
    workspaceId: string,
    channelId: string | undefined,
    call: (token: string) => Effect.Effect<A, ChannelsCallFailure>,
    succeeded: (session: SignedInSession, answer: A) => Effect.Effect<void>,
    words: RefusalWords = channelWords(),
  ) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const session = yield* sessionFor(accountId, workspaceId);
      if (session === undefined) {
        return;
      }
      const answer = yield* callFor(session, workspaceId, channelId, call, words);
      if (Option.isSome(answer)) {
        yield* succeeded(session, answer.value);
      }
    });

  /**
   * Whether `channelId` is one of the person's conversations in the
   * workspace on screen. The channel actions (rename, join, leave, add or
   * remove a person) are never sent for one: the window does not offer
   * them, and a late or forged call does nothing.
   */
  const refuseForConversation = (workspaceId: string, channelId: string) =>
    Effect.gen(function* () {
      const current = yield* Ref.get(state);
      if (current.target?.workspaceId !== workspaceId || !isConversation(current, channelId)) {
        return false;
      }
      yield* Effect.logWarning(
        "The window asked for a channel action on a conversation; nothing was done.",
      );
      return true;
    });

  /** A channel action, unless the channel is a conversation (`refuseForConversation`). */
  const channelAction = (workspaceId: string, channelId: string, action: Effect.Effect<void>) =>
    Effect.gen(function* () {
      if (!(yield* refuseForConversation(workspaceId, channelId))) {
        yield* action;
      }
    });

  /**
   * An action's success step that puts the answer into the lists with
   * `apply`, if they are still `workspaceId`'s, loaded with the token the
   * action was sent with. Returns whether it did.
   */
  const applyAnswer = <A>(
    session: SignedInSession,
    workspaceId: string,
    answer: A,
    apply: (current: ChannelsState, answer: A) => ChannelsState,
  ) =>
    modifyState((current) =>
      isTarget(current, workspaceId, session.token)
        ? ([true, apply(current, answer)] as const)
        : ([false, current] as const),
    );

  /**
   * Remembers `channelId` as the person's choice in the workspace on
   * screen, shows it in place of any channel being viewed, and writes the
   * file. Only a choice, a create or a join calls this, never a load.
   */
  const remember = (accountId: string, workspaceId: string, channelId: string) =>
    Effect.gen(function* () {
      const remembered = yield* modifyState((current) => {
        const next = rememberChoice(current, { accountId, workspaceId, channelId });
        return [next.remembered, next] as const;
      });
      yield* writeRememberedChannels(selectionFile, remembered);
    }).pipe(Semaphore.withPermit(writeLock));

  const refresh = Effect.gen(function* () {
    // The window calls this whenever it gets focus, so it shows no notice
    // and leaves the one on screen alone: an account that cannot be used
    // right now is shown elsewhere already.
    const { target, viewedChannel } = yield* Ref.get(state);
    if (target?.token === undefined) {
      return;
    }
    // A channel being viewed is renamed, or made private, outside the
    // person's own list, so the public channels load again too. A hidden
    // conversation being viewed comes with the person's own list.
    yield* viewedChannel === null || viewedChannel.conversation !== null
      ? reload
      : Effect.all([reload, reloadPublic], { concurrency: "unbounded", discard: true });
  });

  const refreshPeopleQuietly = Effect.gen(function* () {
    // Like `refresh`, it shows no notice. The people of a channel stay
    // after its dialog closes, so this reloads them whenever they are kept.
    const { target, people } = yield* Ref.get(state);
    if (target?.token !== undefined && people !== null) {
      yield* reloadPeople(people.channelId);
    }
  });

  const select = (accountId: string, workspaceId: string, channelId: string) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const current = yield* Ref.get(state);
      if (!isOnScreen(current, accountId, workspaceId)) {
        yield* Effect.logWarning(
          "The window selected a channel that is not on screen; nothing was done.",
        );
        return;
      }
      if (!isListed(current, channelId)) {
        // A conversation the person hid, picked in the DMs list: viewed,
        // not remembered, so Home still leaves it out until its next
        // message brings it back.
        const viewing = yield* modifyState((latest) => {
          const next = startViewingConversation(latest, channelId);
          return next === undefined ? ([false, latest] as const) : ([true, next] as const);
        });
        if (!viewing) {
          yield* Effect.logWarning(
            "The window selected a channel that is not on screen; nothing was done.",
          );
          return;
        }
        yield* refresh;
        return;
      }
      yield* remember(accountId, workspaceId, channelId);
      // A notice can be lost, so opening a channel is a good moment to catch up.
      yield* refresh;
    });

  const viewChannel = (accountId: string, workspaceId: string, channelId: string) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      if (!isOnScreen(yield* Ref.get(state), accountId, workspaceId)) {
        return false;
      }
      // Only a channel in the loaded Browse list can be viewed, and the
      // server never gives that list to a guest. The role is not checked
      // again here: the server decides who may read a channel, and answers
      // `ChannelNotFound` to the messages load of one they may not.
      return yield* modifyState((current) => {
        const next = startViewingChannel(current, channelId);
        return next === undefined ? ([false, current] as const) : ([true, next] as const);
      });
    });

  const create = (
    accountId: string,
    workspaceId: string,
    name: string,
    visibility: ChannelVisibility,
    description?: string,
  ) => {
    // Left out when blank, so a server from before descriptions still creates it.
    const saved = normalizeChannelDescription(description);
    return act(
      accountId,
      workspaceId,
      undefined,
      (token) =>
        server.createChannel(token, workspaceId, {
          name,
          visibility,
          ...(saved === null ? {} : { description: saved }),
        }),
      (session, channel: Channel) =>
        Effect.gen(function* () {
          if (yield* applyAnswer(session, workspaceId, fromChannel(channel), addChannel)) {
            yield* remember(accountId, workspaceId, channel.id);
            yield* reload;
          }
        }),
      channelWords(notices.invalidName),
    );
  };

  const createShared = (
    accountId: string,
    workspaceId: string,
    name: string,
    visibility: ChannelVisibility,
    recipientEmail: string,
  ) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const session = yield* sessionFor(accountId, workspaceId);
      if (session === undefined) {
        return;
      }
      const answer = yield* server
        .createSlackSharedChannel(session.token, workspaceId, {
          name,
          visibility,
          recipientEmail,
        })
        .pipe(Effect.result);
      if (Result.isFailure(answer)) {
        const failure = answer.failure;
        yield* Effect.logWarning(`Creating a shared channel failed: ${describeFailure(failure)}`);
        if (failure instanceof WorkspaceNotFound) {
          yield* workspaceRefused(session, workspaceId);
          return;
        }
        if (!isTarget(yield* Ref.get(state), workspaceId, session.token)) {
          return;
        }
        if (failure instanceof NotSignedIn) {
          yield* checkAccountsLater;
        }
        if (failure instanceof WorkspaceActionNotAllowed) {
          yield* reload;
          if (!isTarget(yield* Ref.get(state), workspaceId, session.token)) {
            return;
          }
        }
        yield* setNotice(createSharedChannelNoticeFor(failure));
        return;
      }
      if (
        yield* applyAnswer(session, workspaceId, fromChannel(answer.success.channel), addChannel)
      ) {
        yield* remember(accountId, workspaceId, answer.success.channel.id);
        yield* reload;
      }
    });

  /**
   * A change to one channel the server answers with the channel (a rename,
   * its description, archiving it): applies a field-scoped optimistic patch at
   * once, reconciles with the server's answer on success, and reverts only the
   * patched field on refusal (preserving concurrent edits to other fields).
   * Never for a conversation.
   */
  const changeChannel = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    call: (token: string) => Effect.Effect<Channel, ChannelsCallFailure>,
    options: {
      readonly patchFor: (channel: ChannelView) => ReturnType<typeof channelFieldPatch> | undefined;
      readonly words?: RefusalWords;
    },
  ) =>
    channelAction(
      workspaceId,
      channelId,
      actOptimistic({
        accountId,
        workspaceId,
        channelId,
        ...(options.words === undefined ? {} : { words: options.words }),
        preview: (latest) => {
          const before = channelOf(latest, channelId);
          if (before === undefined || before.conversation !== null) {
            return [undefined, latest] as const;
          }
          const patch = options.patchFor(before);
          if (patch === undefined) {
            return [undefined, latest] as const;
          }
          return [patch, applyChannelFieldOptimistically(latest, channelId, patch)] as const;
        },
        call,
        rollback: (latest, patch, versions) =>
          latest.listVersion === versions.listVersion
            ? revertChannelFieldIfUnchanged(latest, channelId, patch)
            : latest,
        succeeded: (session, channel) =>
          Effect.gen(function* () {
            if (yield* applyAnswer(session, workspaceId, fromChannel(channel), replaceChannel)) {
              yield* reload;
            }
          }),
      }),
    );

  const rename = (accountId: string, workspaceId: string, channelId: string, name: string) =>
    changeChannel(
      accountId,
      workspaceId,
      channelId,
      (token) => server.renameChannel(token, workspaceId, channelId, name),
      {
        patchFor: (channel) =>
          channel.name === name
            ? undefined
            : channelFieldPatch(channel, { kind: "name", value: name }),
        words: channelWords(notices.invalidName),
      },
    );

  const setDescription = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    description: string | null,
  ) => {
    // Trimmed, blank as none, as `create` sends it: the request's schema
    // refuses spaces around it.
    const saved = normalizeChannelDescription(description);
    return changeChannel(
      accountId,
      workspaceId,
      channelId,
      (token) => server.setChannelDescription(token, workspaceId, channelId, saved),
      {
        patchFor: (channel) =>
          (channel.description ?? null) === saved
            ? undefined
            : channelFieldPatch(channel, { kind: "description", value: saved }),
      },
    );
  };

  const setArchived = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    archived: boolean,
  ) =>
    Effect.gen(function* () {
      const now = archived ? yield* DateTime.now : null;
      yield* changeChannel(
        accountId,
        workspaceId,
        channelId,
        (token) => server.setChannelArchived(token, workspaceId, channelId, archived),
        {
          patchFor: (channel) => {
            if (channel.isGeneral && archived) {
              return undefined;
            }
            const alreadyArchived = channel.archivedAt !== undefined && channel.archivedAt !== null;
            return alreadyArchived === archived
              ? undefined
              : channelFieldPatch(channel, { kind: "archivedAt", value: now });
          },
        },
      );
    });

  /**
   * Sets a channel's own choice of how long it keeps messages, or `null`
   * to follow the workspace ("Keep messages"). The server decides who may
   * (owners and admins); its answer, the channel, goes into the list as a
   * rename's does. Never for a conversation, which follows its workspace
   * (`refuseForConversation`), and never queued. Answers whether the server
   * saved it, and when it did not the notice this call left, for the
   * confirmation that asked (`messageRetentionIpc.ts`).
   */
  const setMessageRetention = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    keep: RetentionChoice | null,
  ) =>
    Effect.gen(function* () {
      if (yield* refuseForConversation(workspaceId, channelId)) {
        return retentionNotSaved(null);
      }
      yield* setNotice(null);
      // The notice this call left, the one cleared just above.
      const problem = Ref.get(state).pipe(Effect.map((current) => current.notice));
      const session = yield* sessionFor(accountId, workspaceId);
      if (session === undefined) {
        return retentionNotSaved(yield* problem);
      }
      const answer = yield* callFor(
        session,
        workspaceId,
        channelId,
        (token) => server.setChannelMessageRetention(token, workspaceId, channelId, keep),
        channelWords(),
      );
      if (Option.isNone(answer)) {
        return retentionNotSaved(yield* problem);
      }
      if (yield* applyAnswer(session, workspaceId, fromChannel(answer.value), replaceChannel)) {
        yield* reload;
      }
      return retentionSaved;
    });

  const browse = (accountId: string, workspaceId: string) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const session = yield* sessionFor(accountId, workspaceId);
      if (session === undefined) {
        return;
      }
      // The person's own list too, so Join and Open agree with it.
      yield* Effect.all([reloadPublic, reload], { concurrency: "unbounded", discard: true });
    });

  /** Puts the person's whole list from an action's answer in place, if it still applies. */
  const applyList = (session: SignedInSession, workspaceId: string, answer: ChannelList) =>
    applyAnswer(session, workspaceId, fromChannelList(answer, session.accountId), (current, list) =>
      setChannels(current, list.list, list.hiddenConversations, list.unlistedIds),
    );

  const join = (accountId: string, workspaceId: string, channelId: string) =>
    channelAction(
      workspaceId,
      channelId,
      actOptimistic({
        accountId,
        workspaceId,
        channelId,
        preview: (latest) => {
          if (isListed(latest, channelId)) {
            return [undefined, latest] as const;
          }
          const candidate =
            latest.browse?.channels.find((channel) => channel.id === channelId) ??
            (latest.viewedChannel?.id === channelId ? latest.viewedChannel : undefined);
          if (
            candidate === undefined ||
            candidate.conversation !== null ||
            (candidate.archivedAt !== undefined && candidate.archivedAt !== null)
          ) {
            return [undefined, latest] as const;
          }
          return joinChannelHere(latest, accountId, workspaceId, candidate);
        },
        call: (token) => server.joinChannel(token, workspaceId, channelId),
        rollback: (latest, snapshot, versions) =>
          latest.listVersion === versions.listVersion &&
          (latest.channelVersions.get(channelId) ?? 0) === versions.channelVersion
            ? restoreJoinedChannel(latest, snapshot)
            : latest,
        succeeded: (session, answer) =>
          Effect.gen(function* () {
            if (yield* applyList(session, workspaceId, answer)) {
              yield* saveToCache;
              yield* remember(accountId, workspaceId, channelId);
            }
          }),
      }),
    );

  const leave = (accountId: string, workspaceId: string, channelId: string) =>
    channelAction(
      workspaceId,
      channelId,
      actOptimistic({
        accountId,
        workspaceId,
        channelId,
        preview: (latest) => {
          const before = latest.channels.find((candidate) => candidate.id === channelId);
          if (before === undefined || before.conversation !== null || before.isGeneral) {
            return [undefined, latest] as const;
          }
          return [before, leaveChannelHere(latest, channelId)] as const;
        },
        call: (token) => server.leaveChannel(token, workspaceId, channelId),
        rollback: (latest, before, versions) =>
          latest.listVersion === versions.listVersion &&
          (latest.channelVersions.get(channelId) ?? 0) === versions.channelVersion
            ? restoreLeftChannel(latest, before)
            : latest,
        // The answer no longer lists the channel, so the selection moves on
        // by itself, and saving it takes the channel's messages out of the
        // cache. Browse still lists a public one; it loads again when it
        // next opens. The person chose to leave, after the window warned
        // them, so what they wrote there and the server never saved goes
        // too (removed by someone else, it would stay).
        succeeded: (session, answer) =>
          Effect.gen(function* () {
            if (yield* isCurrentSession(accounts, session)) {
              yield* cache.deleteUnsentOf(accountId, workspaceId, channelId);
            }
            if (yield* applyList(session, workspaceId, answer)) {
              yield* saveToCache;
            } else {
              yield* cache.forgetChannel({ accountId, workspaceId, channelId });
            }
          }),
      }),
    );

  const loadPeople = (accountId: string, workspaceId: string, channelId: string) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const session = yield* sessionFor(accountId, workspaceId);
      if (session === undefined) {
        return;
      }
      yield* reloadPeople(channelId);
    });

  const loadPeopleQuietly = (accountId: string, workspaceId: string, channelId: string) =>
    Effect.gen(function* () {
      // Unlike `loadPeople`, it neither clears the notice nor sets one when
      // the account cannot call: the channel header asks for the people
      // whenever a channel comes on screen, which must not hide a notice
      // about the channel the person was on before.
      if (!isOnScreen(yield* Ref.get(state), accountId, workspaceId)) {
        return;
      }
      const lookup = yield* findSession(accounts, accountId);
      if (!lookup.found) {
        return;
      }
      yield* reloadPeople(channelId);
    });

  const searchSlackPeople = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    rawQuery: string,
  ) =>
    Effect.gen(function* () {
      const query = rawQuery.trim();
      const initial = yield* Ref.get(state);
      if (
        query === "" ||
        !isOnScreen(initial, accountId, workspaceId) ||
        initial.people?.channelId !== channelId ||
        !initial.people.slackPeopleHasMore
      ) {
        return;
      }
      const expectedVersion = initial.people.slackPeopleVersion;
      const lookup = yield* findSession(accounts, accountId);
      if (!lookup.found) {
        return;
      }
      const answer = yield* server
        .searchChannelSlackPeople(lookup.session.token, workspaceId, channelId, query)
        .pipe(Effect.option);
      if (Option.isNone(answer) || answer.value.slackPeople.length === 0) {
        return;
      }
      const changed = yield* Ref.modify(state, (current) => {
        if (!isTarget(current, workspaceId, lookup.session.token)) {
          return [false, current] as const;
        }
        const next = mergeChannelSlackPeople(
          current,
          channelId,
          answer.value.slackPeople,
          expectedVersion,
        );
        return [next !== current, next] as const;
      });
      if (changed) {
        yield* publish;
      }
    });

  const addPerson = (accountId: string, workspaceId: string, channelId: string, userId: string) =>
    channelAction(
      workspaceId,
      channelId,
      act(
        accountId,
        workspaceId,
        channelId,
        (token) => server.addChannelMember(token, workspaceId, channelId, userId),
        (session, answer) =>
          applyAnswer(session, workspaceId, answer.members, (current, members) =>
            setPeople(current, channelId, members),
          ).pipe(Effect.asVoid),
      ),
    );

  const removePerson = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    userId: string,
  ) =>
    channelAction(
      workspaceId,
      channelId,
      act(
        accountId,
        workspaceId,
        channelId,
        (token) => server.removeChannelMember(token, workspaceId, channelId, userId),
        (session, answer) =>
          applyAnswer(session, workspaceId, answer.members, (current, members) =>
            setPeople(current, channelId, members),
          ).pipe(Effect.asVoid),
      ),
    );

  /**
   * Puts the conversation the server answered in the list, selects it,
   * and loads the list again for the server's order, if the lists are
   * still `workspaceId`'s, loaded with `session`'s token.
   */
  const openConversation = (
    session: SignedInSession,
    workspaceId: string,
    opened: OpenedConversation,
  ) =>
    Effect.gen(function* () {
      const conversation = fromConversation(opened.conversation, session.accountId);
      if (!(yield* applyAnswer(session, workspaceId, conversation, addConversation))) {
        return false;
      }
      yield* remember(session.accountId, workspaceId, conversation.id);
      yield* reload;
      return true;
    });

  const startConversation = (
    accountId: string,
    workspaceId: string,
    userIds: ReadonlyArray<string>,
  ) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      // Offline, the account is not confirmed, so it has no session: the
      // notice says why plainly rather than "not confirmed yet".
      const status = (yield* accounts.view).accounts.find(
        (account) => account.id === accountId,
      )?.status;
      if (status === "unreachable" && isOnScreen(yield* Ref.get(state), accountId, workspaceId)) {
        yield* setNotice(notices.startNeedsConnection);
        return;
      }
      const session = yield* sessionFor(accountId, workspaceId);
      if (session === undefined) {
        return;
      }
      const opened = yield* callFor(
        session,
        workspaceId,
        undefined,
        (token) => server.startConversation(token, workspaceId, userIds),
        { ...conversationWords, unreachable: notices.startNeedsConnection },
      );
      if (Option.isSome(opened)) {
        yield* openConversation(session, workspaceId, opened.value);
      }
    });

  const addConversationPeople = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    userIds: ReadonlyArray<string>,
    history: AddConversationPeopleHistory,
  ): Effect.Effect<AddConversationPeopleOutcome> =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const current = yield* Ref.get(state);
      const conversation = current.channels.find(
        (channel) => channel.id === channelId,
      )?.conversation;
      if (
        !isOnScreen(current, accountId, workspaceId) ||
        conversation === undefined ||
        conversation === null ||
        !canAddPeopleToConversation({
          isNotes: conversation.isNotes,
          slackPeople: conversation.slackPeople,
        })
      ) {
        yield* Effect.logWarning(
          "The window asked to add people to a conversation that is not on screen; nothing was done.",
        );
        return "not-on-screen";
      }
      const session = yield* sessionFor(accountId, workspaceId);
      if (session === undefined) {
        return "refused";
      }
      if (history !== null) {
        const added = yield* callFor(
          session,
          workspaceId,
          channelId,
          (token) => server.addConversationPeople(token, workspaceId, channelId, userIds, history),
          conversationWords,
        );
        if (Option.isNone(added)) {
          return "refused";
        }
        return (yield* openConversation(session, workspaceId, added.value))
          ? "opened"
          : "not-on-screen";
      }
      // Without a history choice: only the conversation of the larger set,
      // if it exists, is opened, through the start route, which also puts
      // it back in a list that hid it. Otherwise the window asks first.
      const others = [
        ...new Set([
          ...conversation.people
            .filter((person) => person.userId !== accountId)
            .map((person) => person.userId),
          ...userIds,
        ]),
      ];
      const found = yield* callFor(
        session,
        workspaceId,
        undefined,
        (token) => server.findConversation(token, workspaceId, others),
        conversationWords,
      );
      if (Option.isNone(found)) {
        return "refused";
      }
      if (found.value.conversation === null) {
        return "needs-history-choice";
      }
      const opened = yield* callFor(
        session,
        workspaceId,
        undefined,
        (token) => server.startConversation(token, workspaceId, others),
        conversationWords,
      );
      if (Option.isNone(opened)) {
        return "refused";
      }
      return (yield* openConversation(session, workspaceId, opened.value))
        ? "opened"
        : "not-on-screen";
    });

  const hideConversation = (accountId: string, workspaceId: string, channelId: string) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const current = yield* Ref.get(state);
      const conversation = current.channels.find(
        (channel) => channel.id === channelId,
      )?.conversation;
      if (
        !isOnScreen(current, accountId, workspaceId) ||
        conversation === undefined ||
        conversation === null ||
        !canHideConversation({ isNotes: conversation.isNotes })
      ) {
        yield* Effect.logWarning(
          "The window asked to hide a conversation it may not hide; nothing was done.",
        );
        return;
      }
      const session = yield* sessionFor(accountId, workspaceId);
      if (session === undefined) {
        return;
      }
      // Capture prePlace and droppedLoad atomically with the optimistic hide
      // so ChannelNotFound notices name the conversation and failed hides
      // restart any dropped loading-state fetch.
      const meta = yield* modifyState((latest) => {
        if (!isTarget(latest, workspaceId, session.token)) {
          return [undefined, latest] as const;
        }
        const prePlace = placeNameOf(latest, channelId);
        const next = startHide(latest, channelId);
        const droppedLoad = latest.load !== undefined && next.load === undefined;
        return [{ prePlace, droppedLoad }, next] as const;
      });
      const answer = yield* callForResult(
        session,
        workspaceId,
        channelId,
        (token) => server.hideConversation(token, workspaceId, channelId),
        conversationWords,
        meta?.prePlace,
      );
      const started = yield* modifyState((latest) => {
        if (!isTarget(latest, workspaceId, session.token)) {
          return [undefined, latest] as const;
        }
        return Result.isSuccess(answer)
          ? finishHide(latest, channelId)
          : rollbackHide(
              latest,
              channelId,
              (meta?.droppedLoad ?? false) || latest.status === "loading",
            );
      });
      if (started !== undefined) {
        yield* runLoad(started);
      }
    });

  const setFavorite = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    favorite: boolean,
  ) =>
    Effect.gen(function* () {
      const current = yield* Ref.get(state);
      const channel = current.channels.find((candidate) => candidate.id === channelId);
      if (!isOnScreen(current, accountId, workspaceId) || channel === undefined) {
        yield* setNotice(null);
        yield* Effect.logWarning(
          "The window asked to star a channel that is not in the list on screen; nothing was done.",
        );
        return;
      }
      yield* actOptimistic({
        accountId,
        workspaceId,
        channelId,
        preview: (latest) => setFavoriteOptimistically(latest, channelId, favorite),
        call: (token) => server.setChannelFavorite(token, workspaceId, channelId, favorite),
        rollback: (latest, before, versions) =>
          latest.listVersion === versions.listVersion
            ? restoreFavoriteIfUnchanged(latest, channelId, favorite, before)
            : latest,
        succeeded: (session, saved) =>
          Effect.gen(function* () {
            if (
              yield* applyAnswer(session, workspaceId, saved, (latest, stored) =>
                setFavoriteHere(latest, stored.channelId, stored.favorite),
              )
            ) {
              // A load sent before the star could answer without it: this one
              // replaces it, and saves the list in the cache.
              yield* reload;
            }
          }),
      });
    });

  const loadConversationCandidates = (accountId: string, workspaceId: string) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const session = yield* sessionFor(accountId, workspaceId);
      if (session === undefined) {
        return;
      }
      yield* reloadCandidates;
    });

  // Follow every selection change from now on, starting with the current one.
  yield* workspaces.follow(selectionChanged);
  yield* selectionChanged;

  return Channels.of({
    view,
    onScreen: Ref.get(state).pipe(Effect.map(channelOnScreen)),
    listOnScreen: Ref.get(state).pipe(
      Effect.map((current) =>
        // Every list the server answers holds the person's notes: an
        // empty one is not known yet.
        current.target === undefined || current.channels.length === 0
          ? undefined
          : {
              accountId: current.target.accountId,
              workspaceId: current.target.workspaceId,
              channelIds: current.channels.map((channel) => channel.id),
            },
      ),
    ),
    namesOf: (key) =>
      Ref.get(state).pipe(
        Effect.map((current) =>
          current.target !== undefined &&
          current.target.accountId === key.accountId &&
          current.target.workspaceId === key.workspaceId
            ? {
                workspaceName: current.target.workspaceName,
                channelName: channelNameOf(current, key.channelId) ?? "",
              }
            : undefined,
        ),
      ),
    follow: (follower) => Ref.update(followers, (current) => [...current, follower]),
    listChangedBy: (accountId, workspaceId, channelIds) =>
      Ref.get(state).pipe(
        Effect.map(
          (current) =>
            isOnScreen(current, accountId, workspaceId) &&
            channelIds.some(
              (channelId) =>
                // A hidden conversation being viewed comes back to the list
                // with its next message, which only a load shows.
                (current.viewedChannel?.id !== channelId ||
                  isViewingHiddenConversation(current, channelId)) &&
                !isListed(current, channelId),
            ),
        ),
      ),
    bumpConversation: (key, sequence, message) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        // Told to the window only when it moved.
        const { bumped, needsList, viewedHidden } = yield* Ref.modify(state, (current) => {
          if (!isOnScreen(current, key.accountId, key.workspaceId)) {
            return [{ bumped: false, needsList: false, viewedHidden: false }, current] as const;
          }
          const entered =
            message === undefined
              ? {
                  state: bumpConversation(current, key.channelId, sequence, now, {
                    loadFollows: true,
                  }),
                  isUnsure: lacksEntry(current, key.channelId, sequence),
                }
              : enterMessage(current, key.channelId, message);
          return [
            {
              bumped: entered.state !== current,
              // After a failed load the list may be wrong in other rows too;
              // the load that follows one still out repairs it by itself.
              needsList:
                entered.isUnsure ||
                (current.status !== "loaded" && !entered.state.bumpedDuringLoad),
              viewedHidden: isViewingHiddenConversation(current, key.channelId),
            },
            entered.state,
          ] as const;
        });
        if (bumped) {
          yield* publish;
          if (message !== undefined) {
            yield* saveConversationToCache(key);
          }
        }
        // The person's own message in a hidden conversation they view
        // brought it back to their list on the server: load it, so Home
        // shows it again.
        if (viewedHidden) {
          yield* Effect.forkIn(reload, scope);
        }
        return needsList;
      }),
    lacksEntry: (key, sequence) =>
      Ref.get(state).pipe(
        Effect.map(
          (current) =>
            isOnScreen(current, key.accountId, key.workspaceId) &&
            lacksEntry(current, key.channelId, sequence),
        ),
      ),
    isConversationOnScreen: (key) =>
      Ref.get(state).pipe(
        Effect.map(
          (current) =>
            isOnScreen(current, key.accountId, key.workspaceId) &&
            isConversation(current, key.channelId),
        ),
      ),
    pinsChanged: (key, pinnedCount) =>
      updateState((current) =>
        isOnScreen(current, key.accountId, key.workspaceId)
          ? setPinnedCountHere(current, key.channelId, pinnedCount)
          : current,
      ),
    isPeopleHeldFor: (key) =>
      Ref.get(state).pipe(
        Effect.map(
          (current) =>
            isOnScreen(current, key.accountId, key.workspaceId) &&
            current.people?.channelId === key.channelId,
        ),
      ),
    heldSlackPerson: (accountId, workspaceId, slackPersonId) =>
      Ref.get(state).pipe(
        Effect.map((current) => heldSlackPersonIn(current, accountId, workspaceId, slackPersonId)),
      ),
    channelGone: channelRefused,
    workspaceGone: workspaceRefused,
    runChannelAction: (accountId, workspaceId, channelId, call) =>
      Effect.gen(function* () {
        yield* setNotice(null);
        const session = yield* sessionFor(accountId, workspaceId);
        if (session === undefined) {
          return Option.none();
        }
        return yield* callFor(session, workspaceId, channelId, call, channelWords());
      }),
    refresh,
    refreshPeopleQuietly,
    select,
    viewChannel,
    create,
    createShared,
    rename,
    setDescription,
    setArchived,
    setMessageRetention,
    browse,
    join,
    leave,
    loadPeople,
    loadPeopleQuietly,
    searchSlackPeople,
    addPerson,
    removePerson,
    startConversation,
    addConversationPeople,
    hideConversation,
    setFavorite,
    loadConversationCandidates,
  });
});

/** What `Channels.listOnScreen` answers: a workspace on screen, and the channels of its list. */
export interface ListOnScreen {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly channelIds: ReadonlyArray<string>;
}

export class Channels extends Context.Service<
  Channels,
  {
    readonly view: Effect.Effect<ChannelsView>;
    /**
     * The channel on screen, with its workspace and the account's token, if
     * the account is `signed-in`: for services that follow it, such as
     * `Messages`. `undefined` when no channel is on screen.
     */
    readonly onScreen: Effect.Effect<ChannelOnScreen | undefined>;
    /**
     * The channels and conversations of the list on screen, as the server
     * last answered or the cache kept it; `undefined` when no workspace is
     * on screen or its list is not known yet. For `Messages`, whose
     * "Messages not sent" shows the refused messages of a conversation out
     * of it, which no channel on screen can.
     */
    readonly listOnScreen: Effect.Effect<ListOnScreen | undefined>;
    /**
     * The names of the workspace on screen and of its channel `key`, as the
     * lists know them; `undefined` when `key` is not in the workspace on
     * screen. For `Messages`, which keeps them with an unsent message: a
     * conversation's name is its title after a mark
     * (`rememberedConversationName`).
     */
    namesOf(
      key: ChannelKey,
    ): Effect.Effect<{ readonly workspaceName: string; readonly channelName: string } | undefined>;
    /**
     * Runs `follower` after every change, right after the window is told,
     * like `Workspaces.follow`: for main-process services that follow the
     * channel on screen, which `Channels` must not depend on. It runs inside
     * the change, so it must not wait for the server; it forks such work.
     */
    follow(follower: Effect.Effect<void>): Effect.Effect<void>;
    /**
     * For `Live`: whether a notice about `channelIds` in the account's
     * workspace means the person's list must load again, because one of
     * them is not in it (a conversation someone else started, or one
     * hidden that got a new message). Always `false` for a workspace that
     * is not on screen, which loads its list when it is selected; a
     * channel being viewed counts as listed.
     */
    listChangedBy(
      accountId: string,
      workspaceId: string,
      channelIds: ReadonlyArray<string>,
    ): Effect.Effect<boolean>;
    /**
     * A conversation of the list got the entry `sequence` (a live notice,
     * or the person's own send saved): it moves to the top of the
     * conversations here at once (`bumpConversation` in
     * `channelLists.ts`). Nothing for a channel, a conversation the list
     * lacks (`listChangedBy` covers it), or a workspace not on screen.
     * `message` is that entry, the person's own just saved or anyone's just
     * read: its preview shows with the move, and the cache keeps both.
     * Answers whether the caller must load the list: when `message` cannot
     * be placed for certain (`enterMessage` in `channelLists.ts`), when it
     * is missing and the lists lack it (`lacksEntry` there), or when the
     * last load failed, so the next message repairs the list; that load
     * stands in for the one a move during a load asks for (`loadFollows`).
     */
    bumpConversation(
      key: ChannelKey,
      sequence: number,
      message?: EntryMessage,
    ): Effect.Effect<boolean>;
    /**
     * For `Live`: whether message `sequence` of `key`, a conversation of
     * the workspace on screen, may still change its place or preview, so
     * it is worth reading (`lacksEntry` in `channelLists.ts`).
     */
    lacksEntry(key: ChannelKey, sequence: number): Effect.Effect<boolean>;
    /**
     * For `Live`: whether `key` is a conversation of the workspace on
     * screen the lists know (listed, hidden, or being viewed), whose
     * preview in the DMs list a notice of an edited or deleted message
     * makes stale until the list loads again.
     */
    isConversationOnScreen(key: ChannelKey): Effect.Effect<boolean>;
    /**
     * For `Live` and a pin's answer: channel `key` shows `pinnedCount` pins
     * now. Changes the workspace on screen only; the next list load keeps it.
     */
    pinsChanged(key: ChannelKey, pinnedCount: number): Effect.Effect<void>;
    /**
     * For `Live`: whether `key` is the channel whose people are currently held
     * in memory (so a live message from a Slack-only author refreshes them).
     */
    isPeopleHeldFor(key: ChannelKey): Effect.Effect<boolean>;
    /**
     * Whether `slackPersonId` is a Slack-only person with a picture on the
     * channel currently on screen (in its loaded channel people or its
     * conversation participants), for `SlackPictures` to serve their avatar.
     */
    heldSlackPerson(
      accountId: string,
      workspaceId: string,
      slackPersonId: string,
    ): Effect.Effect<boolean>;
    /**
     * The server answered `ChannelNotFound` to a call another service made
     * with `session` on a channel of the workspace on screen: the channel
     * leaves the list (or stops being viewed), the selection moves on, and
     * the notice says so. Once another workspace or token is on screen it
     * only leaves the cache; and nothing happens at all once `session`'s
     * token is no longer the account's signed-in token. With `quiet`, no
     * notice: the caller shows its own, which says more.
     */
    channelGone(
      session: SignedInSession,
      workspaceId: string,
      channelId: string,
      options?: { readonly quiet: boolean },
    ): Effect.Effect<void>;
    /**
     * The server answered `WorkspaceNotFound` to a call another service made
     * with `session`: the workspace leaves the rail
     * (`Workspaces.workspaceGone`), and the notice says "You are no longer
     * in …" while it is on screen (not with `quiet`, as for `channelGone`).
     * Nothing happens once `session`'s token is no longer the account's
     * signed-in token.
     */
    workspaceGone(
      session: SignedInSession,
      workspaceId: string,
      options?: { readonly quiet: boolean },
    ): Effect.Effect<void>;
    /**
     * Runs another service's action on channel `channelId` of the workspace
     * on screen, by the channel actions' rules: it clears the notice, does
     * nothing unless that workspace is on screen, sends `call` with the
     * account's `signed-in` token only, and on a refusal shows the notice
     * and repairs what it says is out of date (a channel or workspace
     * gone) exactly as a channel action does. Answers the server's answer,
     * or nothing when there is none. For `Unread`'s channel notification
     * setting, which works for a conversation too.
     */
    runChannelAction<A>(
      accountId: string,
      workspaceId: string,
      channelId: string,
      call: (token: string) => Effect.Effect<A, ChannelsCallFailure>,
    ): Effect.Effect<Option.Option<A>>;
    /**
     * Loads the person's channels in the selected workspace again. It shows
     * no notice, since the window calls it whenever it gets focus.
     */
    readonly refresh: Effect.Effect<void>;
    /**
     * Loads the people of the channel whose people were loaded last again,
     * if any, without a notice: for `Live` when the room says the members
     * or someone's channels changed.
     */
    readonly refreshPeopleQuietly: Effect.Effect<void>;
    /** Shows a channel the person is in, remembers it, and loads the list again. */
    select(accountId: string, workspaceId: string, channelId: string): Effect.Effect<void>;
    /**
     * Shows a public channel from the loaded Browse list that the person is
     * not in, to read it without joining. Not remembered. Answers whether
     * it did: a channel that is not in the loaded Browse list, or a
     * workspace not on screen, does nothing (the server never gives a
     * guest the Browse list).
     */
    viewChannel(accountId: string, workspaceId: string, channelId: string): Effect.Effect<boolean>;
    /** Creates a channel with the person in it, and selects it; blank `description` is none. */
    create(
      accountId: string,
      workspaceId: string,
      name: string,
      visibility: ChannelVisibility,
      description?: string,
    ): Effect.Effect<void>;
    /**
     * Creates a Slack Connect shared channel, invites `recipientEmail`, links
     * it to a new Zeke channel, and selects it (owners and admins).
     */
    createShared(
      accountId: string,
      workspaceId: string,
      name: string,
      visibility: ChannelVisibility,
      recipientEmail: string,
    ): Effect.Effect<void>;
    rename(
      accountId: string,
      workspaceId: string,
      channelId: string,
      name: string,
    ): Effect.Effect<void>;
    /** Sets a channel's description, `null` for none (whoever runs it; the server decides). */
    setDescription(
      accountId: string,
      workspaceId: string,
      channelId: string,
      description: string | null,
    ): Effect.Effect<void>;
    /** Archives a channel or brings it back (whoever runs it; never "general"). */
    setArchived(
      accountId: string,
      workspaceId: string,
      channelId: string,
      archived: boolean,
    ): Effect.Effect<void>;
    /**
     * Sets a channel's own choice of how long it keeps messages, or `null`
     * to follow the workspace (owners and admins; the server decides).
     * Answers whether the server saved it, and when it did not the
     * notice's sentence, which the view shows too (`null` when it left
     * none). Does nothing for a conversation.
     */
    setMessageRetention(
      accountId: string,
      workspaceId: string,
      channelId: string,
      keep: RetentionChoice | null,
    ): Effect.Effect<MessageRetentionSaveAnswer>;
    /** Loads the workspace's public channels, and the person's own, for Browse. */
    browse(accountId: string, workspaceId: string): Effect.Effect<void>;
    /** The person joins a public channel, and it is selected. */
    join(accountId: string, workspaceId: string, channelId: string): Effect.Effect<void>;
    /** The person leaves a channel; the selection moves on. */
    leave(accountId: string, workspaceId: string, channelId: string): Effect.Effect<void>;
    /** Loads the people of a channel. */
    loadPeople(accountId: string, workspaceId: string, channelId: string): Effect.Effect<void>;
    /**
     * Loads the people of a channel without touching the notice, for the
     * channel header's avatars. A failure shows only as the people's
     * status, except a channel or workspace found gone, as for any load.
     */
    loadPeopleQuietly(
      accountId: string,
      workspaceId: string,
      channelId: string,
    ): Effect.Effect<void>;
    /** Searches Slack-only people for a channel when `slackPeopleHasMore` is true and merges matches into the held view. */
    searchSlackPeople(
      accountId: string,
      workspaceId: string,
      channelId: string,
      query: string,
    ): Effect.Effect<void>;
    addPerson(
      accountId: string,
      workspaceId: string,
      channelId: string,
      userId: string,
    ): Effect.Effect<void>;
    removePerson(
      accountId: string,
      workspaceId: string,
      channelId: string,
      userId: string,
    ): Effect.Effect<void>;
    /**
     * Starts the conversation of the person and `userIds`, or opens the
     * one they have (back in their list if they hid it), and selects it.
     * No one else opens their notes. Needs the server: offline, the notice
     * says so and nothing is kept for later.
     */
    startConversation(
      accountId: string,
      workspaceId: string,
      userIds: ReadonlyArray<string>,
    ): Effect.Effect<void>;
    /**
     * Adds `userIds` to the conversation `channelId`, which makes or opens
     * the conversation of the larger set, and selects it. With `history`
     * `null`, only opens that conversation if it exists, else answers
     * `needs-history-choice` and changes nothing (see
     * `AddConversationPeopleOutcome`).
     */
    addConversationPeople(
      accountId: string,
      workspaceId: string,
      channelId: string,
      userIds: ReadonlyArray<string>,
      history: AddConversationPeopleHistory,
    ): Effect.Effect<AddConversationPeopleOutcome>;
    /**
     * Hides a conversation from the person's list until its next message;
     * the selection moves on. Never their notes. Its unsent messages keep
     * waiting, and sending one brings it back.
     */
    hideConversation(
      accountId: string,
      workspaceId: string,
      channelId: string,
    ): Effect.Effect<void>;
    /**
     * Stars or unstars a channel or conversation of the list on screen:
     * shown at once, and put back with the notice if the server refuses.
     */
    setFavorite(
      accountId: string,
      workspaceId: string,
      channelId: string,
      favorite: boolean,
    ): Effect.Effect<void>;
    /** Loads the people the person may message into the view's `candidates`. */
    loadConversationCandidates(accountId: string, workspaceId: string): Effect.Effect<void>;
  }
>()("@zeke/desktop/Channels") {
  static readonly layer = Layer.effect(Channels, makeChannels);
}
