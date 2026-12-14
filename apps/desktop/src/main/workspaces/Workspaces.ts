import {
  type AccountsView,
  InvalidWorkspaceRequest,
  type MessageRetentionEstimate,
  type MessageRetentionSaveAnswer,
  NotSignedIn,
  type Workspace,
  WorkspaceActionNotAllowed,
  workspaceNameMaxLength,
  WorkspaceNotFound,
  type WorkspaceSelection,
  type WorkspacesView,
  WorkspaceIconRefused,
  type WorkspaceView,
} from "@zeke/shared";
import {
  workspaceIconMaxBytes,
  workspaceIconOf,
  workspaceIconSentences,
} from "@zeke/shared/workspaceIcons";
import type { RetentionChoice } from "@zeke/shared/messageRetention";
import { retentionNotSaved, retentionSaved } from "../messageRetention/retentionSaves.ts";
import { Context, Effect, Layer, Ref, Result, Semaphore } from "effect";
import { Accounts, type SignedInSession } from "../accounts/Accounts.ts";
import { type HandedImage, readHandedImage } from "../attachments/handedImage.ts";
import {
  describeFailure,
  findSession,
  isCurrentSession,
  isUnconfirmed,
  sessionNotices,
} from "../accounts/accountSessions.ts";
import { Cache } from "../cache/Cache.ts";
import { ServerApi, type WorkspaceCallFailure } from "../ServerApi.ts";
import { makeOptimisticWorkspaceRename } from "./optimisticRename.ts";
import {
  readSelection,
  type RememberedSelection,
  SelectionFile,
  writeSelection,
} from "./SelectionFile.ts";
import {
  activeAccountOf,
  activeListsForView,
  addCreatedWorkspace,
  finishLoad,
  followAccounts,
  isListed,
  listsForView,
  membershipStatusOf,
  noLists,
  type PutResult,
  refuseSession,
  removeWorkspace,
  replaceRenamedWorkspace,
  selectedWorkspace,
  type StartedLoad,
  startLoads,
  type WorkspaceLists,
  type WorkspaceMembershipStatus,
} from "./workspaceLists.ts";

/**
 * The workspaces of every signed-in account, as the window may know them.
 * It follows `Accounts` (see `workspaceLists.ts` for the rules on which
 * token is used and which answers count), creates and renames workspaces,
 * and remembers the workspace the person chose.
 *
 * Every action reports its problems in the view's `notice`, as a plain
 * sentence, like `Accounts`.
 *
 * The local cache holds each account's list as the server last answered
 * it: a list is shown from it before the server answers (see
 * `workspaceLists.ts`), saved after every load that applied, and a
 * workspace found gone is taken out of it with its channels and messages
 * (`workspaceGone`; a load without it does the same).
 */

/** Hears about every change, to pass it on to the window. */
export class WorkspacesListener extends Context.Service<
  WorkspacesListener,
  { changed(view: WorkspacesView): Effect.Effect<void> }
>()("@zeke/desktop/WorkspacesListener") {}

/** What people read when a workspace action goes wrong. No ids, codes or jargon. */
export const notices = {
  ...sessionNotices,
  notAllowed: "Only the owner of this workspace can rename it.",
  deleteNotAllowed: "Only owners and admins can delete this workspace.",
  linkPreviewsNotAllowed: "Only owners and admins can change link previews for this workspace.",
  retentionNotAllowed: "Only owners and admins can change how long messages are kept.",
  iconNotAllowed: "Only owners and admins can change this workspace's picture.",
  iconUnreadable: "That file could not be read. Choose a PNG, JPEG or WebP picture.",
  gone: "That workspace no longer exists, or you are no longer in it.",
  invalidName: `A workspace name needs 1 to ${workspaceNameMaxLength} characters, with at least one letter, number or symbol, and no tabs, line breaks or invisible control characters.`,
} as const;

/** The notice for a failed create or rename. */
const noticeFor = (failure: WorkspaceCallFailure) => {
  if (failure instanceof NotSignedIn) {
    return notices.signInAgain;
  }
  if (failure instanceof WorkspaceActionNotAllowed) {
    return notices.notAllowed;
  }
  if (failure instanceof WorkspaceNotFound) {
    return notices.gone;
  }
  if (failure instanceof InvalidWorkspaceRequest) {
    return notices.invalidName;
  }
  return notices.unreachable;
};

const toView = ({
  id,
  name,
  role,
  linkPreviews,
  messageRetention,
  publicDocLinksEnabled,
  iconVersion,
}: Workspace): WorkspaceView => ({
  id,
  name,
  role,
  ...(linkPreviews === undefined ? {} : { linkPreviews }),
  ...(messageRetention === undefined ? {} : { messageRetention }),
  ...(publicDocLinksEnabled === undefined ? {} : { publicDocLinksEnabled }),
  ...(iconVersion === undefined || iconVersion === null ? {} : { iconVersion }),
});

/** The notice for a failed delete of a workspace. */
const deleteNoticeFor = (failure: WorkspaceCallFailure) => {
  if (failure instanceof WorkspaceActionNotAllowed) {
    return notices.deleteNotAllowed;
  }
  if (failure instanceof InvalidWorkspaceRequest) {
    return notices.unreachable;
  }
  return noticeFor(failure);
};

/** The notice for a failed change of "Show link previews". */
const linkPreviewsNoticeFor = (failure: WorkspaceCallFailure) =>
  failure instanceof WorkspaceActionNotAllowed
    ? notices.linkPreviewsNotAllowed
    : noticeFor(failure);

/**
 * The notice for a failed change of the workspace's picture. Its route
 * refuses a request only as malformed, never for a name.
 */
const iconNoticeFor = (failure: WorkspaceCallFailure) => {
  if (failure instanceof WorkspaceActionNotAllowed) {
    return notices.iconNotAllowed;
  }
  if (failure instanceof InvalidWorkspaceRequest) {
    return notices.unreachable;
  }
  return noticeFor(failure);
};

/** The notice for a failed change of "Keep messages". */
const retentionNoticeFor = (failure: WorkspaceCallFailure) =>
  failure instanceof WorkspaceActionNotAllowed ? notices.retentionNotAllowed : noticeFor(failure);

/** Whether `Accounts` still says the account is signed in with this token. */
const stillSignedIn = (sessions: ReadonlyArray<SignedInSession>, session: SignedInSession) =>
  sessions.some(
    (candidate) => candidate.accountId === session.accountId && candidate.token === session.token,
  );

/** The implementation of the `Workspaces` service, declared below. */
const makeWorkspaces = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const cache = yield* Cache;
  const server = yield* ServerApi;
  const listener = yield* WorkspacesListener;
  // Loads started by an accounts change run in the layer's scope.
  const scope = yield* Effect.scope;
  const selectionFile = yield* SelectionFile;

  const lists = yield* Ref.make<WorkspaceLists>(noLists);
  const notice = yield* Ref.make<string | null>(null);
  const remembered = yield* Ref.make<RememberedSelection>(yield* readSelection(selectionFile));
  // Choices are remembered one at a time, so the file ends with the last.
  const selectionLock = yield* Semaphore.make(1);
  // Changes that read the accounts run one at a time; see `withAccounts`.
  const accountsLock = yield* Semaphore.make(1);
  // Tracks non-signed-out accounts already seen so adding/re-signing an
  // account after startup activates it cleanly without overriding startup's
  // remembered active account when saved accounts finish checking.
  let accountsInitialized = false;
  let knownUsableAccountIds = new Set<string>();

  const view: Effect.Effect<WorkspacesView> = Effect.gen(function* () {
    const allLists = listsForView(yield* Ref.get(lists));
    const currentRemembered = yield* Ref.get(remembered);
    const activeAccountId = activeAccountOf(allLists, currentRemembered.activeAccountId);
    return {
      _tag: "WorkspacesView",
      activeAccountId,
      accounts: activeListsForView(allLists, activeAccountId),
      selected: selectedWorkspace(allLists, currentRemembered),
      notice: yield* Ref.get(notice),
    };
  });

  const followers = yield* Ref.make<ReadonlyArray<Effect.Effect<void>>>([]);

  const publish = Effect.gen(function* () {
    yield* listener.changed(yield* view);
    for (const follower of yield* Ref.get(followers)) {
      yield* follower;
    }
  });

  // Every change goes through these, which tell the window.
  const modifyLists = <A>(modify: (state: WorkspaceLists) => readonly [A, WorkspaceLists]) =>
    Ref.modify(lists, modify).pipe(Effect.tap(() => publish));
  const updateLists = (update: (state: WorkspaceLists) => WorkspaceLists) =>
    modifyLists((state) => [undefined, update(state)] as const);
  const setNotice = (text: string | null) => Ref.set(notice, text).pipe(Effect.andThen(publish));

  /**
   * Reads the accounts as they are now and changes the lists with them.
   * These changes run one at a time, so the last one always applies the
   * newest accounts, whatever order the accounts changes finished in.
   * Nothing here waits for the server, so `Accounts` is never held up.
   * `cached` holds the cached list of each account that has no list yet.
   */
  const withAccounts = <A>(
    change: (
      state: WorkspaceLists,
      accountsView: AccountsView,
      sessions: ReadonlyArray<SignedInSession>,
      cached: ReadonlyMap<string, ReadonlyArray<WorkspaceView>>,
    ) => readonly [A, WorkspaceLists],
  ) =>
    Effect.gen(function* () {
      const accountsView = yield* accounts.view;
      const sessions = yield* accounts.signedInSessions;
      const known = (yield* Ref.get(lists)).byAccount;
      const cached = new Map<string, ReadonlyArray<WorkspaceView>>();
      for (const account of accountsView.accounts) {
        if (account.status !== "signed-out" && !known.has(account.id)) {
          cached.set(account.id, yield* cache.workspaces(account.id));
        }
      }
      return yield* modifyLists((state) => change(state, accountsView, sessions, cached));
    }).pipe(Semaphore.withPermit(accountsLock));

  /** Asks `Accounts`, the one place that drops a token, to check the accounts again. */
  const checkAccountsLater = Effect.forkIn(accounts.checkAccounts, scope).pipe(Effect.asVoid);

  let sanitizeForCache:
    | ((
        accountId: string,
        workspaces: ReadonlyArray<WorkspaceView>,
      ) => ReadonlyArray<WorkspaceView>)
    | undefined;

  /**
   * Saves the account's list in the cache, once a load has succeeded this
   * run: before that, the list on screen is the cached one, or empty.
   * Unconfirmed optimistic renames are stripped before writing.
   */
  const saveToCache = (accountId: string) =>
    Effect.gen(function* () {
      const list = (yield* Ref.get(lists)).byAccount.get(accountId);
      if (list?.everLoaded === true) {
        const workspaces = sanitizeForCache?.(accountId, list.workspaces) ?? list.workspaces;
        yield* cache.saveWorkspaces(accountId, workspaces);
      }
    });

  const runLoad = ({ accountId, token, load }: StartedLoad) =>
    Effect.gen(function* () {
      const answer = yield* server.listWorkspaces(token).pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        const outcome = {
          kind: "loaded",
          workspaces: answer.success.workspaces.map(toView),
        } as const;
        // One step decides whether this is still the latest load and
        // applies it; the window and the followers hear of it only after
        // the cache has saved it, so the channels and messages they load
        // next find their workspace there, and an older answer never
        // overwrites it. A sign-out between the two cannot bring the file
        // back: the cache creates none for an account it deleted this run.
        const applied = yield* Ref.modify(lists, (state) => {
          const next = finishLoad(state, accountId, load, outcome);
          return [next !== state, next] as const;
        });
        if (applied) {
          yield* cache.saveWorkspaces(accountId, outcome.workspaces);
          yield* publish;
        }
        return;
      }
      yield* Effect.logWarning(`Loading workspaces failed: ${describeFailure(answer.failure)}`);
      if (answer.failure instanceof NotSignedIn) {
        const wasLatest = yield* modifyLists((state) => {
          const next = finishLoad(state, accountId, load, { kind: "refused" });
          return [next !== state, next] as const;
        });
        if (wasLatest) {
          yield* checkAccountsLater;
        }
        return;
      }
      yield* updateLists((state) => finishLoad(state, accountId, load, { kind: "failed" }));
    });

  const runLoads = (started: ReadonlyArray<StartedLoad>) =>
    Effect.forEach(started, runLoad, { concurrency: "unbounded", discard: true });

  /** Persists the newest remembered selection in the background, serialized under `selectionLock`. */
  const persistRememberedLater = Effect.forkIn(
    Ref.get(remembered).pipe(
      Effect.flatMap((latest) => writeSelection(selectionFile, latest)),
      Semaphore.withPermit(selectionLock),
    ),
    scope,
  ).pipe(Effect.asVoid);

  /**
   * Follows the accounts. `Accounts` runs it inside each of its changes,
   * so loads and SelectionFile writes run in the background without blocking
   * `Accounts`.
   *
   * Adding a new account (or signing back into a signed-out one) after
   * startup activates that account atomically with the list update so
   * subscribers receive a single consistent view.
   */
  const accountsChanged = Effect.gen(function* () {
    const { started, activated } = yield* Effect.gen(function* () {
      const accountsView = yield* accounts.view;
      const sessions = yield* accounts.signedInSessions;
      const known = (yield* Ref.get(lists)).byAccount;
      const cached = new Map<string, ReadonlyArray<WorkspaceView>>();
      for (const account of accountsView.accounts) {
        if (account.status !== "signed-out" && !known.has(account.id)) {
          cached.set(account.id, yield* cache.workspaces(account.id));
        }
      }
      let activatedAccountId: string | undefined;
      if (accountsInitialized) {
        const added = accountsView.accounts.filter(
          (account) => account.status === "signed-in" && !knownUsableAccountIds.has(account.id),
        );
        activatedAccountId = added.at(-1)?.id;
      }
      const nextKnown = new Set<string>();
      for (const account of accountsView.accounts) {
        if (account.status === "signed-out") {
          continue;
        }
        // After startup, record an account only once it was already known or
        // reached `signed-in`, so an intermediate `checking` publish during
        // `completeSignIn` cannot swallow the subsequent activation.
        if (
          !accountsInitialized ||
          knownUsableAccountIds.has(account.id) ||
          account.status === "signed-in"
        ) {
          nextKnown.add(account.id);
        }
      }
      accountsInitialized = true;
      knownUsableAccountIds = nextKnown;

      const nextStarted = yield* Ref.modify(lists, (state) =>
        followAccounts(state, accountsView.accounts, sessions, cached),
      );
      if (activatedAccountId !== undefined) {
        yield* Ref.update(remembered, (current) => ({
          ...current,
          activeAccountId: activatedAccountId,
        }));
      }
      yield* publish;
      return { started: nextStarted, activated: activatedAccountId !== undefined };
    }).pipe(Semaphore.withPermit(accountsLock));

    if (activated) {
      yield* persistRememberedLater;
    }
    yield* Effect.forkIn(runLoads(started), scope);
  });

  /**
   * The account's session for an action, or `undefined` after showing
   * why there is none.
   */
  const sessionFor = (accountId: string) =>
    Effect.gen(function* () {
      const lookup = yield* findSession(accounts, accountId);
      if (lookup.found) {
        return lookup.session;
      }
      yield* setNotice(lookup.notice);
      return undefined;
    });

  const updateRemembered = (update: (current: RememberedSelection) => RememberedSelection) =>
    Ref.updateAndGet(remembered, update).pipe(
      Effect.tap(() => publish),
      Effect.flatMap((next) => writeSelection(selectionFile, next)),
      Semaphore.withPermit(selectionLock),
    );

  const remember = (selection: WorkspaceSelection) =>
    updateRemembered((current) => ({
      activeAccountId: selection.accountId,
      workspaceByAccount: {
        ...current.workspaceByAccount,
        [selection.accountId]: selection.workspaceId,
      },
    }));

  const workspaceGone = (session: SignedInSession, workspaceId: string) =>
    Effect.gen(function* () {
      // Only while the refusal's token is still the token the account
      // holds, even while it is checked again: one sent before a new
      // sign-in must not take the workspace, or its cache, from the newer
      // session. Then whatever the list on screen follows: the server said
      // so about this account, through its current token.
      if (!(yield* isCurrentSession(accounts, session))) {
        return;
      }
      yield* cache.forgetWorkspace(session.accountId, workspaceId);
      const started = yield* withAccounts((state, _accountsView, sessions) =>
        startLoads(
          removeWorkspace(state, session, workspaceId),
          sessions.filter((candidate) => candidate.accountId === session.accountId),
        ),
      );
      yield* runLoads(started);
    });

  const left = (session: SignedInSession, workspaceId: string) =>
    Effect.gen(function* () {
      // The person chose to leave, after the window warned them: what they
      // wrote there and the server never saved goes with it. Removed by
      // someone else, it would stay (`workspaceGone` alone).
      if (yield* isCurrentSession(accounts, session)) {
        yield* cache.deleteUnsentOf(session.accountId, workspaceId);
      }
      yield* workspaceGone(session, workspaceId);
    });

  /**
   * Shows a failed create or rename, and repairs what the failure says is
   * out of date. The action's `session` may be out of date itself by now:
   * nothing is changed or sent unless the account still holds that token.
   * `workspaceId` is the workspace a rename named: a `WorkspaceNotFound`
   * then takes it out of the list and the cache at once (`workspaceGone`),
   * rather than leaving that to a reload that may never succeed while the
   * computer is offline.
   */
  const actionFailed = (
    session: SignedInSession,
    failure: WorkspaceCallFailure,
    workspaceId?: string,
    noticeOf: (failure: WorkspaceCallFailure) => string = noticeFor,
  ) =>
    Effect.gen(function* () {
      yield* Effect.logWarning(`A workspace action failed: ${describeFailure(failure)}`);
      yield* setNotice(noticeOf(failure));
      if (failure instanceof NotSignedIn) {
        yield* updateLists((state) => refuseSession(state, session.accountId, session.token));
        yield* checkAccountsLater;
      }
      if (failure instanceof WorkspaceNotFound) {
        if (workspaceId !== undefined) {
          yield* workspaceGone(session, workspaceId);
          return;
        }
        const started = yield* withAccounts((state, _accountsView, sessions) =>
          stillSignedIn(sessions, session) ? startLoads(state, [session]) : [[], state],
        );
        yield* runLoads(started);
      }
    });

  /**
   * Puts the server's answer to an action sent with `session` into the
   * list with `put` (`addCreatedWorkspace` or `replaceRenamedWorkspace`),
   * and starts the load that replaces one still out. Returns whether it was
   * put: not when the account signed out, left `signed-in` or moved to
   * another token meanwhile, nor when `put` found nothing to change.
   *
   * When the account moved to another token, the answer is not put, but the
   * newer token's load may have been answered before the server acted, so
   * the list is loaded again with the account's current session, if it has
   * one.
   */
  const putAnswer = (
    session: SignedInSession,
    workspace: Workspace,
    put: typeof addCreatedWorkspace,
  ) =>
    Effect.gen(function* () {
      const { applied, started } = yield* withAccounts(
        (state, _accountsView, sessions): readonly [PutResult, WorkspaceLists] => {
          if (stillSignedIn(sessions, session)) {
            return put(state, session, toView(workspace));
          }
          const current = sessions.filter((candidate) => candidate.accountId === session.accountId);
          const [reloads, next] = startLoads(state, current);
          return [{ applied: false, started: reloads }, next];
        },
      );
      yield* Effect.forkIn(runLoads(started), scope);
      if (applied) {
        yield* saveToCache(session.accountId);
      }
      return applied;
    });

  const create = (accountId: string, name: string) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const session = yield* sessionFor(accountId);
      if (session === undefined) {
        return;
      }
      const answer = yield* server.createWorkspace(session.token, name).pipe(Effect.result);
      if (Result.isFailure(answer)) {
        yield* actionFailed(session, answer.failure);
        return;
      }
      if (yield* putAnswer(session, answer.success, addCreatedWorkspace)) {
        yield* remember({ accountId, workspaceId: answer.success.id });
      }
    });

  const restartDroppedLoad = (session: SignedInSession) =>
    Effect.gen(function* () {
      const started = yield* withAccounts((state, _accountsView, sessions) => {
        const known = state.byAccount.get(session.accountId);
        return stillSignedIn(sessions, session) && known?.load === undefined
          ? startLoads(state, [session])
          : ([[], state] as const);
      });
      yield* Effect.forkIn(runLoads(started), scope);
    });

  const optimisticRename = yield* makeOptimisticWorkspaceRename({
    clearNotice: setNotice(null),
    clearNoticeQuietly: Ref.set(notice, null),
    sessionFor,
    modifyLists,
    renameOnServer: (token, workspaceId, name) => server.renameWorkspace(token, workspaceId, name),
    actionFailed: (session, failure, workspaceId) => actionFailed(session, failure, workspaceId),
    putConfirmed: putAnswer,
    saveToCache,
    restartDroppedLoad,
    forkLoads: (started) => Effect.forkIn(runLoads(started), scope).pipe(Effect.asVoid),
  });
  sanitizeForCache = optimisticRename.sanitizeForCache;
  const rename = optimisticRename.rename;

  /**
   * Permanently deletes a workspace (owners and admins; the server decides).
   * On success, drops unsent drafts, forgets its local cache rows, removes it
   * from the account's list, and lets selection move to the next workspace.
   */
  const remove = (accountId: string, workspaceId: string) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const session = yield* sessionFor(accountId);
      if (session === undefined) {
        return;
      }
      const answer = yield* server.deleteWorkspace(session.token, workspaceId).pipe(Effect.result);
      if (Result.isFailure(answer)) {
        yield* actionFailed(session, answer.failure, workspaceId, deleteNoticeFor);
        return;
      }
      yield* left(session, workspaceId);
    });

  /**
   * Turns the workspace's "Show link previews" on or off. The server
   * decides who may (owners and admins); its answer, the workspace, goes
   * into the list as a rename's does, and every app hears
   * `MembersChanged`, which loads the lists again.
   */
  const setLinkPreviews = (accountId: string, workspaceId: string, on: boolean) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const session = yield* sessionFor(accountId);
      if (session === undefined) {
        return;
      }
      const answer = yield* server
        .setWorkspaceLinkPreviews(session.token, workspaceId, on)
        .pipe(Effect.result);
      if (Result.isFailure(answer)) {
        yield* actionFailed(session, answer.failure, workspaceId, linkPreviewsNoticeFor);
        return;
      }
      yield* putAnswer(session, answer.success, replaceRenamedWorkspace);
    });

  /**
   * Sends a change of the workspace's picture: `bytes` replace it, `null`
   * removes it. The server decides who may (owners and admins) and whether
   * the bytes are a picture; its answer goes into the list as a rename's
   * does, and every app hears `MembersChanged`.
   */
  const changeIcon = (accountId: string, workspaceId: string, bytes: Uint8Array | null) =>
    Effect.gen(function* () {
      const session = yield* sessionFor(accountId);
      if (session === undefined) {
        return;
      }
      const answer = yield* (
        bytes === null
          ? server.deleteWorkspaceIcon(session.token, workspaceId)
          : server.setWorkspaceIcon(session.token, workspaceId, bytes)
      ).pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        yield* putAnswer(session, answer.success, replaceRenamedWorkspace);
      } else if (answer.failure instanceof WorkspaceIconRefused) {
        yield* setNotice(workspaceIconSentences[answer.failure.reason]);
      } else {
        yield* actionFailed(session, answer.failure, workspaceId, iconNoticeFor);
      }
    });

  /**
   * Replaces the workspace's picture with `image`, read as an attachment's
   * file is, never past `workspaceIconMaxBytes`, and checked by the
   * server's own rule first (`workspaceIconOf`), so a file it would refuse
   * is never sent; the view's notice says why.
   */
  const setIcon = (accountId: string, workspaceId: string, image: HandedImage) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const read = yield* readHandedImage(image, workspaceIconMaxBytes);
      if (read === "unreadable") {
        return yield* setNotice(notices.iconUnreadable);
      }
      if (read === "too-large") {
        return yield* setNotice(workspaceIconSentences["too-large"]);
      }
      const icon = workspaceIconOf(read);
      if ("problem" in icon) {
        return yield* setNotice(workspaceIconSentences[icon.problem]);
      }
      return yield* changeIcon(accountId, workspaceId, read);
    });

  /** Removes the workspace's picture; the view's notice says why when it cannot. */
  const removeIcon = (accountId: string, workspaceId: string) =>
    setNotice(null).pipe(Effect.andThen(changeIcon(accountId, workspaceId, null)));

  /**
   * Sets how long the workspace keeps its messages ("Keep messages"). The
   * server decides who may (owners and admins); its answer goes into the
   * list as a rename's does, and every app hears `MembersChanged`. Never
   * queued: offline, it fails with the notice. Answers whether the server
   * saved it, and when it did not the notice this call left, for the
   * confirmation that asked (`messageRetentionIpc.ts`).
   */
  const setMessageRetention = (accountId: string, workspaceId: string, keep: RetentionChoice) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      // The notice this call left, the one cleared just above.
      const problem = Ref.get(notice);
      const session = yield* sessionFor(accountId);
      if (session === undefined) {
        return retentionNotSaved(yield* problem);
      }
      const answer = yield* server
        .setWorkspaceMessageRetention(session.token, workspaceId, keep)
        .pipe(Effect.result);
      if (Result.isFailure(answer)) {
        yield* actionFailed(session, answer.failure, workspaceId, retentionNoticeFor);
        return retentionNotSaved(yield* problem);
      }
      yield* putAnswer(session, answer.success, replaceRenamedWorkspace);
      return retentionSaved;
    });

  /**
   * What `keep` would delete now in the workspace, or in its channel
   * `channelId` when it is given, for the confirmation of a shorter choice
   * (`messageRetentionIpc.ts`), or `undefined` when it could not be read.
   * Kept nowhere and shown in no notice: the confirmation says it could
   * not count. A 401 has the accounts checked again, as every call does.
   */
  const estimateMessageRetention = (
    accountId: string,
    workspaceId: string,
    channelId: string | null,
    keep: RetentionChoice,
  ) =>
    Effect.gen(function* () {
      const lookup = yield* findSession(accounts, accountId);
      if (!lookup.found) {
        return undefined;
      }
      const answer = yield* server
        .estimateMessageRetention(lookup.session.token, workspaceId, channelId, keep)
        .pipe(Effect.result);
      if (Result.isFailure(answer)) {
        yield* Effect.logWarning(
          `Reading what a shorter choice of how long messages are kept would delete failed: ${describeFailure(answer.failure)}`,
        );
        if (answer.failure instanceof NotSignedIn) {
          yield* checkAccountsLater;
        }
        return undefined;
      }
      return answer.success;
    });

  const select = (accountId: string, workspaceId: string) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const selection = { accountId, workspaceId };
      yield* Effect.gen(function* () {
        if (!isListed(listsForView(yield* Ref.get(lists)), selection)) {
          return;
        }
        const next = yield* Ref.updateAndGet(remembered, (current) => ({
          activeAccountId: selection.accountId,
          workspaceByAccount: {
            ...current.workspaceByAccount,
            [selection.accountId]: selection.workspaceId,
          },
        }));
        yield* publish;
        yield* writeSelection(selectionFile, next);
      }).pipe(Semaphore.withPermit(selectionLock));
    });

  const selectAccount = (accountId: string) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      yield* Effect.gen(function* () {
        if (!(yield* Ref.get(lists)).byAccount.has(accountId)) {
          return;
        }
        const next = yield* Ref.updateAndGet(remembered, (current) => ({
          ...current,
          activeAccountId: accountId,
        }));
        yield* publish;
        yield* writeSelection(selectionFile, next);
      }).pipe(Semaphore.withPermit(selectionLock));
    });

  const refresh = Effect.gen(function* () {
    yield* setNotice(null);
    // An account the server has not confirmed has no list to load until it
    // is checked again. This waits for the checks, so the window's button
    // stays pending until the lists are known.
    const accountsView = yield* accounts.view;
    if (accountsView.accounts.some((account) => isUnconfirmed(account.status))) {
      yield* accounts.checkAccounts;
    }
    const started = yield* withAccounts((state, _accountsView, sessions) =>
      startLoads(state, sessions),
    );
    yield* runLoads(started);
  });

  const reload = (accountId: string) =>
    Effect.gen(function* () {
      const started = yield* withAccounts((state, _accountsView, sessions) =>
        startLoads(
          state,
          sessions.filter((session) => session.accountId === accountId),
        ),
      );
      yield* runLoads(started);
    });

  const joined = (session: SignedInSession, workspace: Workspace, andSelect: boolean) =>
    Effect.gen(function* () {
      yield* putAnswer(session, workspace, addCreatedWorkspace);
      // Selected even when the list was not changed because the account
      // moved to another token: the load that starts then brings it.
      const sessions = yield* accounts.signedInSessions;
      if (andSelect && sessions.some((candidate) => candidate.accountId === session.accountId)) {
        yield* remember({ accountId: session.accountId, workspaceId: workspace.id });
      }
    });

  const membershipOf = (
    accountId: string,
    workspaceId: string,
  ): Effect.Effect<WorkspaceMembershipStatus> =>
    Ref.get(lists).pipe(
      Effect.map((current) => membershipStatusOf(current, accountId, workspaceId)),
    );

  // Follow every accounts change from now on, starting with the current accounts.
  yield* accounts.follow(accountsChanged);
  yield* accountsChanged;

  return Workspaces.of({
    view,
    membershipOf,
    refresh,
    reload,
    create,
    rename,
    delete: remove,
    setLinkPreviews,
    setIcon,
    removeIcon,
    setMessageRetention,
    estimateMessageRetention,
    select,
    selectAccount,
    showNotice: setNotice,
    joined,
    workspaceGone,
    left,
    follow: (follower) => Ref.update(followers, (current) => [...current, follower]),
  });
});

export type { WorkspaceMembershipStatus } from "./workspaceLists.ts";

export class Workspaces extends Context.Service<
  Workspaces,
  {
    readonly view: Effect.Effect<WorkspacesView>;
    /**
     * Main-only membership lookup across ALL signed-in accounts (not just the
     * active UI account) so switching accounts never cancels authorized
     * background Studio runs.
     */
    membershipOf(accountId: string, workspaceId: string): Effect.Effect<WorkspaceMembershipStatus>;
    /**
     * The window's "Try again": checks again any account the server has not
     * confirmed, then loads every signed-in account's list again.
     */
    readonly refresh: Effect.Effect<void>;
    /**
     * Loads one account's list again, if it is `signed-in`, and waits for
     * the answer. It shows no notice: `Live` calls it when the room says
     * the members changed (the person's own role may be what changed) or
     * that the person's access ended, which a list without the workspace
     * then confirms.
     */
    reload(accountId: string): Effect.Effect<void>;
    /** Creates a workspace for the account, and selects it. */
    create(accountId: string, name: string): Effect.Effect<void>;
    rename(accountId: string, workspaceId: string, name: string): Effect.Effect<void>;
    /** Permanently deletes a workspace (owners and admins; the server decides). */
    delete(accountId: string, workspaceId: string): Effect.Effect<void>;
    /** Turns the workspace's "Show link previews" on or off (owners and admins; the server decides). */
    setLinkPreviews(accountId: string, workspaceId: string, on: boolean): Effect.Effect<void>;
    /**
     * Replaces the workspace's picture with the image the preload handed
     * (owners and admins; the server decides). When it cannot, the view's
     * notice says why.
     */
    setIcon(accountId: string, workspaceId: string, image: HandedImage): Effect.Effect<void>;
    /** Removes the workspace's picture (owners and admins); as `setIcon`. */
    removeIcon(accountId: string, workspaceId: string): Effect.Effect<void>;
    /**
     * Sets how long the workspace keeps its messages (owners and admins;
     * the server decides). Answers whether the server saved it, and when
     * it did not the notice's sentence, which the view shows too (`null`
     * when it left none).
     */
    setMessageRetention(
      accountId: string,
      workspaceId: string,
      keep: RetentionChoice,
    ): Effect.Effect<MessageRetentionSaveAnswer>;
    /**
     * What `keep` would delete now in the workspace, or in its channel
     * `channelId`, or `undefined` when it could not be read.
     */
    estimateMessageRetention(
      accountId: string,
      workspaceId: string,
      channelId: string | null,
      keep: RetentionChoice,
    ): Effect.Effect<MessageRetentionEstimate | undefined>;
    /** Shows the workspace and remembers it. A pair not in the lists changes nothing. */
    select(accountId: string, workspaceId: string): Effect.Effect<void>;
    /** Switches the active account, restoring its last selected workspace. */
    selectAccount(accountId: string): Effect.Effect<void>;
    /** Shows a problem found outside this service, such as a name that is not valid. */
    showNotice(notice: string): Effect.Effect<void>;
    /**
     * Puts a workspace the person just joined with `session` into its
     * account's list, and with `andSelect`, selects and remembers it, as a
     * create does. For the `Join` service.
     */
    joined(session: SignedInSession, workspace: Workspace, andSelect: boolean): Effect.Effect<void>;
    /**
     * Takes a workspace out of `session`'s account's list at once and loads
     * that list again: the person left it, was removed, or their guest
     * access ended. The selection then moves on by itself (see
     * `selectedWorkspace`). Nothing happens, in the list or the cache,
     * unless `session`'s token is still the account's signed-in token.
     */
    workspaceGone(session: SignedInSession, workspaceId: string): Effect.Effect<void>;
    /**
     * The person left the workspace with `session`: as `workspaceGone`,
     * and its unsent messages are deleted too (the window warned first).
     */
    left(session: SignedInSession, workspaceId: string): Effect.Effect<void>;
    /**
     * Runs `follower` after every change, right after the window is told,
     * like `Accounts.follow`: for main-process services that follow the
     * selection, which `Workspaces` must not depend on. It runs inside the
     * change, so it must not wait for the server; it forks such work.
     */
    follow(follower: Effect.Effect<void>): Effect.Effect<void>;
  }
>()("@zeke/desktop/Workspaces") {
  static readonly layer = Layer.effect(Workspaces, makeWorkspaces);
}
