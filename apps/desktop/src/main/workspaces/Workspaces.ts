import {
  type AccountStatus,
  type AccountsView,
  InvalidWorkspaceRequest,
  NotSignedIn,
  type Workspace,
  WorkspaceActionNotAllowed,
  workspaceNameMaxLength,
  WorkspaceNotFound,
  type WorkspaceSelection,
  type WorkspacesView,
  type WorkspaceView,
} from "@zeke/shared";
import { Context, Effect, Layer, Ref, Result, Semaphore } from "effect";
import { Accounts, type SignedInSession } from "../accounts/Accounts.ts";
import { ServerApi, ServerUnreachable, type WorkspaceCallFailure } from "../ServerApi.ts";
import { readSelection, SelectionFile, writeSelection } from "./SelectionFile.ts";
import {
  addCreatedWorkspace,
  finishLoad,
  followAccounts,
  isListed,
  listsForView,
  noLists,
  type PutResult,
  refuseSession,
  removeWorkspace,
  replaceRenamedWorkspace,
  selectedWorkspace,
  type StartedLoad,
  startLoads,
  type WorkspaceLists,
} from "./workspaceLists.ts";

/**
 * The workspaces of every signed-in account, as the window may know them.
 * It follows `Accounts` (see `workspaceLists.ts` for the rules on which
 * token is used and which answers count), creates and renames workspaces,
 * and remembers the workspace the person chose.
 *
 * Every action reports its problems in the view's `notice`, as a plain
 * sentence, like `Accounts`.
 */

/** Hears about every change, to pass it on to the window. */
export class WorkspacesListener extends Context.Service<
  WorkspacesListener,
  { changed(view: WorkspacesView): Effect.Effect<void> }
>()("@zeke/desktop/WorkspacesListener") {}

/** What people read when a workspace action goes wrong. No ids, codes or jargon. */
export const notices = {
  unreachable: "Zeke could not reach the server. Check your connection, then try again.",
  notAllowed: "Only the owner of this workspace can rename it.",
  gone: "That workspace no longer exists, or you are no longer in it.",
  invalidName: `A workspace name needs 1 to ${workspaceNameMaxLength} characters, with at least one letter, number or symbol, and no tabs, line breaks or invisible control characters.`,
  signInAgain: "This account needs you to sign in again. Open Accounts to sign in.",
  notReady: "Zeke has not confirmed this account with the server yet. Try again in a moment.",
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

const toView = ({ id, name, role }: Workspace): WorkspaceView => ({ id, name, role });

/** A failure, for the log: its name or reason. Never a token or a body. */
const describeFailure = (failure: WorkspaceCallFailure) =>
  failure instanceof ServerUnreachable ? failure.reason : failure.name;

/** Whether `Accounts` still says the account is signed in with this token. */
const stillSignedIn = (sessions: ReadonlyArray<SignedInSession>, session: SignedInSession) =>
  sessions.some(
    (candidate) => candidate.accountId === session.accountId && candidate.token === session.token,
  );

/**
 * Whether the server has not confirmed the account yet: it is being
 * checked, or could not be reached. Its token is not used meanwhile.
 */
const isUnconfirmed = (status: AccountStatus | undefined) =>
  status === "checking" || status === "unreachable";

/** The implementation of the `Workspaces` service, declared below. */
const makeWorkspaces = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const server = yield* ServerApi;
  const listener = yield* WorkspacesListener;
  // Loads started by an accounts change run in the layer's scope.
  const scope = yield* Effect.scope;
  const selectionFile = yield* SelectionFile;

  const lists = yield* Ref.make<WorkspaceLists>(noLists);
  const notice = yield* Ref.make<string | null>(null);
  const remembered = yield* Ref.make<WorkspaceSelection | null>(
    yield* readSelection(selectionFile),
  );
  // Choices are remembered one at a time, so the file ends with the last.
  const selectionLock = yield* Semaphore.make(1);
  // Changes that read the accounts run one at a time; see `withAccounts`.
  const accountsLock = yield* Semaphore.make(1);

  const view: Effect.Effect<WorkspacesView> = Effect.gen(function* () {
    const accountLists = listsForView(yield* Ref.get(lists));
    return {
      _tag: "WorkspacesView",
      accounts: accountLists,
      selected: selectedWorkspace(accountLists, yield* Ref.get(remembered)),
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
   */
  const withAccounts = <A>(
    change: (
      state: WorkspaceLists,
      accountsView: AccountsView,
      sessions: ReadonlyArray<SignedInSession>,
    ) => readonly [A, WorkspaceLists],
  ) =>
    Effect.gen(function* () {
      const accountsView = yield* accounts.view;
      const sessions = yield* accounts.signedInSessions;
      return yield* modifyLists((state) => change(state, accountsView, sessions));
    }).pipe(Semaphore.withPermit(accountsLock));

  /** Asks `Accounts`, the one place that drops a token, to check the accounts again. */
  const checkAccountsLater = Effect.forkIn(accounts.checkAccounts, scope).pipe(Effect.asVoid);

  const runLoad = ({ accountId, token, load }: StartedLoad) =>
    Effect.gen(function* () {
      const answer = yield* server.listWorkspaces(token).pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        yield* updateLists((state) =>
          finishLoad(state, accountId, load, {
            kind: "loaded",
            workspaces: answer.success.workspaces.map(toView),
          }),
        );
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

  /**
   * Follows the accounts. `Accounts` runs it inside each of its changes,
   * so the loads it starts run in the background.
   */
  const accountsChanged = Effect.gen(function* () {
    const started = yield* withAccounts((state, accountsView, sessions) =>
      followAccounts(state, accountsView.accounts, sessions),
    );
    yield* Effect.forkIn(runLoads(started), scope);
  });

  /**
   * The account's session for an action, or `undefined` after showing
   * why there is none.
   */
  const sessionFor = (accountId: string) =>
    Effect.gen(function* () {
      const session = (yield* accounts.signedInSessions).find(
        (candidate) => candidate.accountId === accountId,
      );
      if (session !== undefined) {
        return session;
      }
      const account = (yield* accounts.view).accounts.find(
        (candidate) => candidate.id === accountId,
      );
      yield* setNotice(isUnconfirmed(account?.status) ? notices.notReady : notices.signInAgain);
      return undefined;
    });

  const remember = (selection: WorkspaceSelection) =>
    Ref.set(remembered, selection).pipe(
      Effect.andThen(publish),
      Effect.andThen(writeSelection(selectionFile, selection)),
      Semaphore.withPermit(selectionLock),
    );

  /**
   * Shows a failed create or rename, and repairs what the failure says is
   * out of date. The action's `session` may be out of date itself by now:
   * nothing is changed or sent unless the account still holds that token.
   */
  const actionFailed = (session: SignedInSession, failure: WorkspaceCallFailure) =>
    Effect.gen(function* () {
      yield* Effect.logWarning(`A workspace action failed: ${describeFailure(failure)}`);
      yield* setNotice(noticeFor(failure));
      if (failure instanceof NotSignedIn) {
        yield* updateLists((state) => refuseSession(state, session.accountId, session.token));
        yield* checkAccountsLater;
      }
      if (failure instanceof WorkspaceNotFound) {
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

  const rename = (accountId: string, workspaceId: string, name: string) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const session = yield* sessionFor(accountId);
      if (session === undefined) {
        return;
      }
      const answer = yield* server
        .renameWorkspace(session.token, workspaceId, name)
        .pipe(Effect.result);
      if (Result.isFailure(answer)) {
        yield* actionFailed(session, answer.failure);
        return;
      }
      yield* putAnswer(session, answer.success, replaceRenamedWorkspace);
    });

  const select = (accountId: string, workspaceId: string) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const selection = { accountId, workspaceId };
      if (!isListed(listsForView(yield* Ref.get(lists)), selection)) {
        return;
      }
      yield* remember(selection);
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

  const workspaceGone = (session: SignedInSession, workspaceId: string) =>
    Effect.gen(function* () {
      const started = yield* withAccounts((state, _accountsView, sessions) =>
        startLoads(
          removeWorkspace(state, session, workspaceId),
          sessions.filter((candidate) => candidate.accountId === session.accountId),
        ),
      );
      yield* runLoads(started);
    });

  // Follow every accounts change from now on, starting with the current accounts.
  yield* accounts.follow(accountsChanged);
  yield* accountsChanged;

  return Workspaces.of({
    view,
    refresh,
    create,
    rename,
    select,
    showNotice: setNotice,
    joined,
    workspaceGone,
    follow: (follower) => Ref.update(followers, (current) => [...current, follower]),
  });
});

export class Workspaces extends Context.Service<
  Workspaces,
  {
    readonly view: Effect.Effect<WorkspacesView>;
    /**
     * The window's "Try again": checks again any account the server has not
     * confirmed, then loads every signed-in account's list again.
     */
    readonly refresh: Effect.Effect<void>;
    /** Creates a workspace for the account, and selects it. */
    create(accountId: string, name: string): Effect.Effect<void>;
    rename(accountId: string, workspaceId: string, name: string): Effect.Effect<void>;
    /** Shows the workspace and remembers it. A pair not in the lists changes nothing. */
    select(accountId: string, workspaceId: string): Effect.Effect<void>;
    /** Shows a problem found outside this service, such as a name that is not valid. */
    showNotice(notice: string): Effect.Effect<void>;
    /**
     * Puts a workspace the person just joined with `session` into its
     * account's list, and with `andSelect`, selects and remembers it, as a
     * create does. For the members and invites services.
     */
    joined(session: SignedInSession, workspace: Workspace, andSelect: boolean): Effect.Effect<void>;
    /**
     * Takes a workspace out of `session`'s account's list at once and loads
     * that list again: the person left it, was removed, or their guest
     * access ended. The selection then moves on by itself (see
     * `selectedWorkspace`).
     */
    workspaceGone(session: SignedInSession, workspaceId: string): Effect.Effect<void>;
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
