import { Effect } from "effect";
import type { StudioAnswer } from "../../studioIpc.ts";
import type { Accounts } from "../accounts/Accounts.ts";
import type { ConnectionStoreService } from "../connections/ConnectionStore.ts";
import type { Workspaces } from "../workspaces/Workspaces.ts";
import type { StudioStoreService } from "./store/StudioStore.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";
import { formatStudioStoreError, studioDisabledAnswer } from "./studioProjection.ts";

/**
 * Explicit account-level Studio data inspection and complete removal.
 *
 * Sign-out deliberately keeps local Studio databases and files on disk so
 * signing back in restores private chats and library files. Production
 * `Accounts.signOut` removes the account record from `AccountStore` (while
 * expired sessions remain with `status: "signed-out"`). Both signed-out states
 * are eligible for explicit removal whenever local Studio data exists or the
 * account is explicitly signed out, while currently signed-in accounts and
 * unknown account IDs with no local data are strictly refused.
 *
 * Complete removal is serialized against re-authentication: it fences the
 * account out of scope opens, tears down active scopes, re-verifies the
 * account did not concurrently sign back in, clears cached provider state,
 * deletes its app connections (gone since sign-out, unless that failed),
 * deletes ALL SQLite databases + `-wal`/`-shm`/`-journal` sidecars (including
 * any legacy unprefixed scope DBs for known workspaces), and trashes the
 * account's managed Studio directory tree (including staged previews).
 * Folders attached to projects are never touched: only their rows go with
 * the database, and every trash is contained in `studioRoot`, which an
 * attached folder can neither sit in nor hold (`studioCodebases.ts`).
 */

const isAccountSignedIn = (
  accountsView: {
    readonly accounts: ReadonlyArray<{ readonly id: string; readonly status: string }>;
  },
  accountId: string,
): boolean => {
  const account = accountsView.accounts.find((a) => a.id === accountId);
  return account !== undefined && account.status !== "signed-out";
};

/**
 * Clears any stale sign-out fence and returns a fresh post-check `accountsView`
 * so callers never authorize against a pre-`holdsToken` snapshot when an active
 * sign-out removes the session token concurrently.
 */
export const clearStaleSignOutFencesOp = (deps: {
  readonly accounts: typeof Accounts.Service;
  readonly signingOutAccountIds: Set<string>;
  readonly signingOutTokens: Map<string, string>;
  readonly initialAccountsView: {
    readonly accounts: ReadonlyArray<{ readonly id: string; readonly status: string }>;
  };
}): Effect.Effect<{
  readonly accounts: ReadonlyArray<{ readonly id: string; readonly status: string }>;
}> =>
  Effect.gen(function* () {
    let currentView = deps.initialAccountsView;
    for (const accountId of Array.from(deps.signingOutAccountIds)) {
      if (!isAccountSignedIn(currentView, accountId)) {
        deps.signingOutAccountIds.delete(accountId);
        deps.signingOutTokens.delete(accountId);
        continue;
      }
      const token = deps.signingOutTokens.get(accountId);
      if (token !== undefined) {
        const stillHeld = yield* deps.accounts.holdsToken({ accountId, token });
        currentView = yield* deps.accounts.view;
        if (!stillHeld && deps.signingOutTokens.get(accountId) === token) {
          deps.signingOutAccountIds.delete(accountId);
          deps.signingOutTokens.delete(accountId);
        }
      }
    }
    return currentView;
  });

const resolveKnownWorkspaceIds = (
  workspaces: typeof Workspaces.Service,
  remembered: ReadonlySet<string> | undefined,
  accountId: string,
): Effect.Effect<ReadonlyArray<string>> =>
  Effect.map(workspaces.view, (wsView) => {
    const fromView =
      wsView.accounts.find((entry) => entry.accountId === accountId)?.workspaces.map((w) => w.id) ??
      [];
    return Array.from(new Set([...fromView, ...(remembered ?? [])]));
  });

export const hasStudioAccountDataOp = (deps: {
  readonly enabled: boolean;
  readonly accounts: typeof Accounts.Service;
  readonly workspaces: typeof Workspaces.Service;
  readonly directories: StudioDirectoriesService;
  readonly store: StudioStoreService;
  readonly rememberedWorkspaceIds?: ReadonlySet<string> | undefined;
  readonly isDeletingAccount?: (accountId: string) => boolean;
  readonly accountId: string;
}): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    if (!deps.enabled || deps.isDeletingAccount?.(deps.accountId) === true) {
      return false;
    }
    const [knownWorkspaceIds, knownScopeHashes] = yield* Effect.all([
      resolveKnownWorkspaceIds(deps.workspaces, deps.rememberedWorkspaceIds, deps.accountId),
      deps.directories.listAccountScopeHashes(deps.accountId),
    ]);
    const [hasDirs, hasDbs] = yield* Effect.all([
      deps.directories.hasAccountDirectories(deps.accountId),
      deps.store.hasAccountData(deps.accountId, knownWorkspaceIds, knownScopeHashes),
    ]);
    return hasDirs || hasDbs;
  });

export const deleteStudioAccountDataOp = (deps: {
  readonly enabled: boolean;
  readonly accounts: typeof Accounts.Service;
  readonly workspaces: typeof Workspaces.Service;
  readonly directories: StudioDirectoriesService;
  readonly store: StudioStoreService;
  readonly rememberedWorkspaceIds?: ReadonlySet<string> | undefined;
  readonly beginAccountDeletion?: (accountId: string) => void;
  readonly endAccountDeletion?: (accountId: string) => void;
  readonly teardownAccountScopes: (accountId: string, reason: string) => Effect.Effect<void>;
  readonly clearAccountCapabilities: (accountId: string) => Effect.Effect<void>;
  readonly connections: Pick<ConnectionStoreService, "forgetAccount">;
  readonly accountId: string;
}): Effect.Effect<StudioAnswer<{ readonly trashedAccount: boolean }>> =>
  Effect.gen(function* () {
    if (!deps.enabled) {
      return studioDisabledAnswer();
    }
    const accountsView = yield* deps.accounts.view;
    const account = accountsView.accounts.find((a) => a.id === deps.accountId);
    if (account !== undefined && account.status !== "signed-out") {
      return {
        ok: false as const,
        error: "invalid_state" as const,
        message: "Sign out of this account before deleting its local Studio files.",
      };
    }
    const [knownWorkspaceIds, knownScopeHashes] = yield* Effect.all([
      resolveKnownWorkspaceIds(deps.workspaces, deps.rememberedWorkspaceIds, deps.accountId),
      deps.directories.listAccountScopeHashes(deps.accountId),
    ]);
    if (account === undefined) {
      // Production `Accounts.signOut` removes the account entry from `AccountStore`, so
      // allow removal when local Studio data exists on disk while still returning `not_found`
      // for genuinely unknown account IDs with no local Studio data.
      const [hasDirs, hasDbs] = yield* Effect.all([
        deps.directories.hasAccountDirectories(deps.accountId),
        deps.store.hasAccountData(deps.accountId, knownWorkspaceIds, knownScopeHashes),
      ]);
      if (!hasDirs && !hasDbs) {
        return {
          ok: false as const,
          error: "not_found" as const,
          message: "Account was not found.",
        };
      }
    }

    deps.beginAccountDeletion?.(deps.accountId);
    return yield* Effect.gen(function* () {
      yield* deps.teardownAccountScopes(deps.accountId, "account_data_deleted");
      // Re-verify after async teardown that the account did not concurrently sign back in
      // before deleting any SQLite databases or managed Studio folders on disk.
      const freshAccountsView = yield* deps.accounts.view;
      if (isAccountSignedIn(freshAccountsView, deps.accountId)) {
        return {
          ok: false as const,
          error: "invalid_state" as const,
          message: "Account signed back in; local Studio files were kept.",
        };
      }
      yield* deps.clearAccountCapabilities(deps.accountId);
      const isForgotten = yield* deps.connections.forgetAccount(deps.accountId).pipe(
        Effect.as(true),
        Effect.catch(() => Effect.succeed(false)),
      );
      if (!isForgotten) {
        return {
          ok: false as const,
          error: "storage_error" as const,
          message: "Zeke could not delete this account's app sign-ins. Try again.",
        };
      }
      const durableScopeHashes = yield* deps.directories.listAccountScopeHashes(deps.accountId);
      const allScopeHashes = Array.from(new Set([...knownScopeHashes, ...durableScopeHashes]));
      const deletedStoreFiles = yield* deps.store
        .deleteAccountData(deps.accountId, knownWorkspaceIds, allScopeHashes)
        .pipe(
          Effect.map((count) => ({ ok: true as const, count })),
          Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
        );
      if (!deletedStoreFiles.ok) {
        return {
          ok: false as const,
          error: "storage_error" as const,
          message: formatStudioStoreError(deletedStoreFiles.error).message,
        };
      }
      return yield* deps.directories.trashAccountDirectories(deps.accountId).pipe(
        Effect.map((trashedDirs) => ({
          ok: true as const,
          data: { trashedAccount: trashedDirs || deletedStoreFiles.count > 0 },
        })),
        Effect.catch((error) =>
          Effect.succeed({
            ok: false as const,
            error: "storage_error" as const,
            message: error.message,
          }),
        ),
      );
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          deps.endAccountDeletion?.(deps.accountId);
        }),
      ),
    );
  });
