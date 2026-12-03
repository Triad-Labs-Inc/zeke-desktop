import { NotSignedIn, type WorkspaceStorageView } from "@zeke/shared";
import { storagePoolContactLink } from "@zeke/shared/storagePool";
import { Context, Effect, Layer, Ref, Result, Semaphore } from "effect";
import { Accounts, SystemBrowser } from "../accounts/Accounts.ts";
import { describeFailure } from "../accounts/accountSessions.ts";
import { ServerApi } from "../ServerApi.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";
import {
  finishLoad,
  followSelection,
  noWorkspaceStorage,
  type StartedStorageLoad,
  startLoad,
  storageForView,
  type WorkspaceStorageState,
} from "./workspaceStorageLists.ts";

/**
 * The selected workspace's file storage, as owners and admins see it in
 * Settings › Messages (`GET …/storage`, `WorkspaceStorage.ts` in
 * `@zeke/shared`): read only while that section is on screen, again when
 * the window asks (`refresh`, on its focus), and for the workspace
 * selected (`Workspaces.follow`), with the rules of
 * `workspaceStorageLists.ts`. The server decides who may read it; the
 * window lists the section only for owners and admins.
 *
 * It also opens the one address of "contact Zeke" (`contactZeke`), the
 * link in the line the message box shows when the storage is full: the
 * window names no address, and the main process opens only
 * `storagePoolContactLink`.
 *
 * Never log a name or an id: every log line is a fixed sentence.
 */

/** Hears about every change, to pass it on to the window. */
export class WorkspaceStorageListener extends Context.Service<
  WorkspaceStorageListener,
  { changed(view: WorkspaceStorageView): Effect.Effect<void> }
>()("@zeke/desktop/WorkspaceStorageListener") {}

const makeWorkspaceStorage = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const workspaces = yield* Workspaces;
  const server = yield* ServerApi;
  const browser = yield* SystemBrowser;
  const listener = yield* WorkspaceStorageListener;
  const scope = yield* Effect.scope;

  const state = yield* Ref.make<WorkspaceStorageState>(noWorkspaceStorage);
  const followLock = yield* Semaphore.make(1);

  const view: Effect.Effect<WorkspaceStorageView> = Ref.get(state).pipe(
    Effect.map((current) => ({ _tag: "WorkspaceStorageView", workspace: storageForView(current) })),
  );

  const publish = view.pipe(Effect.flatMap((current) => listener.changed(current)));

  const modifyState = <A>(
    modify: (current: WorkspaceStorageState) => readonly [A, WorkspaceStorageState],
  ) => Ref.modify(state, modify).pipe(Effect.tap(() => publish));

  const runLoad = (load: StartedStorageLoad): Effect.Effect<void> =>
    Effect.gen(function* () {
      const answer = yield* server
        .getWorkspaceStorage(load.token, load.workspaceId)
        .pipe(Effect.result);
      if (Result.isFailure(answer)) {
        yield* Effect.logWarning(
          `Loading the workspace's storage failed: ${describeFailure(answer.failure)}`,
        );
        if (answer.failure instanceof NotSignedIn) {
          yield* Effect.forkIn(accounts.checkAccounts, scope);
        }
      }
      yield* modifyState((current) => [
        undefined,
        finishLoad(current, load.load, Result.isSuccess(answer) ? answer.success : undefined),
      ]);
    });

  const reload = Effect.gen(function* () {
    const started = yield* modifyState(startLoad);
    if (started !== undefined) {
      yield* runLoad(started);
    }
  });

  const selectionChanged = Effect.gen(function* () {
    const selected = (yield* workspaces.view).selected;
    const sessions = yield* accounts.signedInSessions;
    const started = yield* modifyState((current) =>
      followSelection(
        current,
        selected === null
          ? null
          : {
              accountId: selected.accountId,
              workspaceId: selected.workspaceId,
              token: sessions.find((session) => session.accountId === selected.accountId)?.token,
            },
      ),
    );
    if (started !== undefined) {
      yield* Effect.forkIn(runLoad(started), scope);
    }
  }).pipe(Semaphore.withPermit(followLock));

  const show = (shown: boolean) =>
    Effect.gen(function* () {
      const before = yield* Ref.get(state);
      yield* modifyState((current) => [undefined, { ...current, shown }]);
      if (shown && !before.shown) {
        yield* reload;
      }
    });

  const contactZeke = browser
    .open(storagePoolContactLink)
    .pipe(
      Effect.catchTag("BrowserNotOpened", () =>
        Effect.logWarning("The mail app could not be opened to contact Zeke."),
      ),
    );

  yield* workspaces.follow(selectionChanged);
  yield* selectionChanged;

  return WorkspaceStorage.of({ view, refresh: reload, show, contactZeke });
});

export class WorkspaceStorage extends Context.Service<
  WorkspaceStorage,
  {
    readonly view: Effect.Effect<WorkspaceStorageView>;
    /** Reads the selected workspace's storage again, while the section is shown. */
    readonly refresh: Effect.Effect<void>;
    /** Whether Settings › Messages is on screen: the storage is read only then. */
    show(shown: boolean): Effect.Effect<void>;
    /** Opens a mail to Zeke (`storagePoolContactLink`) in the system's mail app. */
    readonly contactZeke: Effect.Effect<void>;
  }
>()("@zeke/desktop/WorkspaceStorage") {
  static readonly layer = Layer.effect(WorkspaceStorage, makeWorkspaceStorage);
}
