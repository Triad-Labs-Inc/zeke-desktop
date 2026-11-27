import {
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
import { ServerApi, ServerUnreachable, type WorkspaceCallFailure } from "../accounts/ServerApi.ts";
import { readSelection, SelectionFile, writeSelection } from "./SelectionFile.ts";
import {
  finishLoad,
  followAccounts,
  isListed,
  listsForView,
  noLists,
  putWorkspace,
  refuseSession,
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
  invalidName: `A workspace name needs 1 to ${workspaceNameMaxLength} characters.`,
  signInAgain: "This account needs you to sign in again. Open Accounts to sign in.",
  notReady: "Zeke has not confirmed this account with the server yet. Try again in a moment.",
} as const;

/** The notice for a failed create or rename. */
export const noticeFor = (failure: WorkspaceCallFailure) => {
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

export class Workspaces extends Context.Service<
  Workspaces,
  {
    readonly view: Effect.Effect<WorkspacesView>;
    /** Loads every signed-in account's list again (the window's "Try again"). */
    readonly refresh: Effect.Effect<void>;
    /** Creates a workspace for the account, and selects it. */
    create(accountId: string, name: string): Effect.Effect<void>;
    rename(accountId: string, workspaceId: string, name: string): Effect.Effect<void>;
    /** Shows the workspace and remembers it. A pair not in the lists changes nothing. */
    select(accountId: string, workspaceId: string): Effect.Effect<void>;
    /** Shows a problem found outside this service, such as a name that is not valid. */
    showNotice(notice: string): Effect.Effect<void>;
  }
>()("@zeke/desktop/Workspaces") {
  static readonly layer = Layer.effect(Workspaces, makeWorkspaces());
}

function makeWorkspaces() {
  return Effect.gen(function* () {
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

    const view: Effect.Effect<WorkspacesView> = Effect.gen(function* () {
      const accountLists = listsForView(yield* Ref.get(lists));
      return {
        _tag: "WorkspacesView",
        accounts: accountLists,
        selected: selectedWorkspace(accountLists, yield* Ref.get(remembered)),
        notice: yield* Ref.get(notice),
      };
    });

    const publish = view.pipe(Effect.flatMap((current) => listener.changed(current)));

    // Every change goes through these, which tell the window.
    const modifyLists = <A>(modify: (state: WorkspaceLists) => readonly [A, WorkspaceLists]) =>
      Ref.modify(lists, modify).pipe(Effect.tap(() => publish));
    const updateLists = (update: (state: WorkspaceLists) => WorkspaceLists) =>
      modifyLists((state) => [undefined, update(state)] as const);
    const setNotice = (text: string | null) => Ref.set(notice, text).pipe(Effect.andThen(publish));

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

    /** Follows one accounts change. It runs inside that change, so loads run in the background. */
    const accountsChanged = (accountsView: AccountsView) =>
      Effect.gen(function* () {
        const sessions = yield* accounts.signedInSessions;
        const started = yield* modifyLists((state) =>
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
        const waiting = account?.status === "checking" || account?.status === "unreachable";
        yield* setNotice(waiting ? notices.notReady : notices.signInAgain);
        return undefined;
      });

    const remember = (selection: WorkspaceSelection) =>
      Ref.set(remembered, selection).pipe(
        Effect.andThen(publish),
        Effect.andThen(writeSelection(selectionFile, selection)),
        Semaphore.withPermit(selectionLock),
      );

    /** Shows a failed create or rename, and repairs what the failure says is out of date. */
    const actionFailed = (session: SignedInSession, failure: WorkspaceCallFailure) =>
      Effect.gen(function* () {
        yield* Effect.logWarning(`A workspace action failed: ${describeFailure(failure)}`);
        yield* setNotice(noticeFor(failure));
        if (failure instanceof NotSignedIn) {
          yield* updateLists((state) => refuseSession(state, session.accountId, session.token));
          yield* checkAccountsLater;
        }
        if (failure instanceof WorkspaceNotFound) {
          yield* runLoads(yield* modifyLists((state) => startLoads(state, [session])));
        }
      });

    /** Puts the server's answer into the list, then runs the load that replaces one still out. */
    const putAnswer = (accountId: string, workspace: Workspace) =>
      Effect.gen(function* () {
        const started = yield* modifyLists((state) =>
          putWorkspace(state, accountId, toView(workspace)),
        );
        yield* Effect.forkIn(runLoads(started), scope);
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
        yield* putAnswer(accountId, answer.success);
        yield* remember({ accountId, workspaceId: answer.success.id });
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
        yield* putAnswer(accountId, answer.success);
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
      const sessions = yield* accounts.signedInSessions;
      yield* runLoads(yield* modifyLists((state) => startLoads(state, sessions)));
    });

    // Follow every accounts change from now on, starting with the current accounts.
    yield* accounts.follow(accountsChanged);
    yield* accountsChanged(yield* accounts.view);

    return Workspaces.of({
      view,
      refresh,
      create,
      rename,
      select,
      showNotice: setNotice,
    });
  });
}
