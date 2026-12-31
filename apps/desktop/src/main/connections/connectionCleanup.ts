import { Effect, Fiber, Semaphore } from "effect";
import { Accounts } from "../accounts/Accounts.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";
import { ConnectionStore } from "./ConnectionStore.ts";

/**
 * Keeps `ConnectionStore` to the accounts and workspaces the person still has.
 *
 * Signing out of an account deletes all its connections, their names and rules
 * too: useless without the sign-ins, and they say what someone uses. A session
 * that ended by itself (a 401) deletes nothing, as nobody chose that; such an
 * account has no open workspace, so nothing can be used meanwhile.
 *
 * A grant goes with its workspace, so being invited again starts without apps.
 */
export const keepConnectionsToAccounts = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const workspaces = yield* Workspaces;
  const connections = yield* ConnectionStore;
  const scope = yield* Effect.scope;

  const forget = (accountId: string) =>
    connections
      .forgetAccount(accountId)
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning(
            `Deleting a signed-out account's app connections failed (${error.operation})`,
          ),
        ),
      );

  /**
   * The token each account is signing out with. It stays signed in until the server has answered,
   * and must not get its connections back meanwhile; a new sign-in has another token.
   */
  const signingOut = new Map<string, string>();
  let known: ReadonlySet<string> = new Set();
  const accountsLock = yield* Semaphore.make(1);
  const followAccounts = Effect.gen(function* () {
    const current = (yield* accounts.view).accounts;
    const ids = new Set(current.map((account) => account.id));
    const gone = [...known].filter((id) => !ids.has(id));
    known = ids;
    yield* Effect.forEach(gone, forget, { discard: true });
    for (const id of gone) signingOut.delete(id);
    yield* Effect.forEach(
      (yield* accounts.signedInSessions).filter(
        ({ accountId, token }) => signingOut.get(accountId) !== token,
      ),
      ({ accountId }) => connections.allowAccount(accountId),
      { discard: true },
    );
  }).pipe(Semaphore.withPermit(accountsLock));

  const workspacesLock = yield* Semaphore.make(1);
  const followWorkspaces = Effect.gen(function* () {
    for (const list of yield* workspaces.listsOfAllAccounts) {
      // Any other list may be an old or an empty one, which says nothing about what was lost.
      if (list.status === "loaded") {
        yield* connections
          .keepWorkspaces(
            list.accountId,
            list.workspaces.map((workspace) => workspace.id),
          )
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning(
                `Dropping app connections of lost workspaces failed (${error.operation})`,
              ),
            ),
          );
      }
    }
  }).pipe(Semaphore.withPermit(workspacesLock));

  // Before the account leaves `accounts.json`, so a crash in between leaves nothing behind.
  // In a fiber of its own, as deleting can't be interrupted and signing out waits only so long.
  yield* accounts.beforeSignOut((session) =>
    Effect.gen(function* () {
      // A new sign-in to the same account may have come first, and keeps what is its own.
      if (yield* accounts.holdsToken(session)) {
        signingOut.set(session.accountId, session.token);
        yield* forget(session.accountId);
      }
    }).pipe(Semaphore.withPermit(accountsLock), Effect.forkIn(scope), Effect.flatMap(Fiber.join)),
  );
  // Both apart from the change that caused them, as the files may wait for the disk or the keychain.
  yield* accounts.follow(Effect.forkIn(followAccounts, scope).pipe(Effect.asVoid));
  yield* workspaces.follow(Effect.forkIn(followWorkspaces, scope).pipe(Effect.asVoid));
  yield* followAccounts;
  yield* Effect.forkIn(followWorkspaces, scope);
});
