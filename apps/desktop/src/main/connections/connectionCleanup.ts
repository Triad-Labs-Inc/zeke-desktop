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
  // One account at a time each, so that a file that can't be deleted holds up its own account only.
  const turns = new Map<string, Semaphore.Semaphore>();
  const inTurnOf = (accountId: string) => {
    const turn = turns.get(accountId) ?? Semaphore.makeUnsafe(1);
    turns.set(accountId, turn);
    return Semaphore.withPermit(turn);
  };

  /** The accounts Zeke has had since it started, until what was theirs is deleted. */
  const known = new Set<string>();
  /** Goes by how the account is now, so the order in which changes get their turn is no matter. */
  const followAccount = (accountId: string) =>
    Effect.gen(function* () {
      if (!(yield* accounts.view).accounts.some(({ id }) => id === accountId)) {
        known.delete(accountId);
        yield* forget(accountId);
        signingOut.delete(accountId);
        return;
      }
      const session = (yield* accounts.signedInSessions).find((one) => one.accountId === accountId);
      if (session !== undefined && signingOut.get(accountId) !== session.token) {
        yield* connections.allowAccount(accountId);
      }
    }).pipe(inTurnOf(accountId));

  const followAccounts = Effect.gen(function* () {
    for (const { id } of (yield* accounts.view).accounts) known.add(id);
    yield* Effect.forEach([...known], followAccount, { concurrency: "unbounded", discard: true });
  });

  const followWorkspacesOf = (accountId: string) =>
    Effect.gen(function* () {
      const list = (yield* workspaces.listsOfAllAccounts).find(
        (one) => one.accountId === accountId,
      );
      // Any other list may be an old or an empty one, which says nothing about what was lost.
      if (list?.status !== "loaded") return;
      yield* connections
        .keepWorkspaces(
          accountId,
          list.workspaces.map(({ id }) => id),
        )
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning(
              `Dropping app connections of lost workspaces failed (${error.operation})`,
            ),
          ),
        );
    }).pipe(inTurnOf(accountId));
  const followWorkspaces = Effect.gen(function* () {
    yield* Effect.forEach(
      yield* workspaces.listsOfAllAccounts,
      ({ accountId }) => followWorkspacesOf(accountId),
      { concurrency: "unbounded", discard: true },
    );
  });

  // Before the account leaves `accounts.json`, so a crash in between leaves nothing behind.
  // In a fiber of its own, as deleting can't be interrupted and signing out waits only so long.
  yield* accounts.beforeSignOut((session) =>
    Effect.gen(function* () {
      // A new sign-in to the same account may have come first, and keeps what is its own.
      if (yield* accounts.holdsToken(session)) {
        signingOut.set(session.accountId, session.token);
        yield* forget(session.accountId);
      }
    }).pipe(inTurnOf(session.accountId), Effect.forkIn(scope), Effect.flatMap(Fiber.join)),
  );
  // Both apart from the change that caused them, as the files may wait for the disk or the keychain.
  yield* accounts.follow(Effect.forkIn(followAccounts, scope).pipe(Effect.asVoid));
  yield* workspaces.follow(Effect.forkIn(followWorkspaces, scope).pipe(Effect.asVoid));
  yield* followAccounts;
  yield* Effect.forkIn(followWorkspaces, scope);
});
