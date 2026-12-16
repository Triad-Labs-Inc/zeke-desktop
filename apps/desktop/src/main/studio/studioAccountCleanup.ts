import { Effect } from "effect";
import type { StudioAnswer } from "../../studioIpc.ts";
import type { Accounts } from "../accounts/Accounts.ts";
import type { StudioStoreService } from "./store/StudioStore.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";
import { formatStudioStoreError, studioDisabledAnswer } from "./studioProjection.ts";

/**
 * Explicit account-level Studio data inspection and complete removal.
 *
 * Sign-out deliberately keeps local Studio databases and files on disk so
 * signing back in restores private chats and library files. Complete removal
 * requires the account to be signed out first, then tears down active scopes,
 * clears cached provider state, removes ALL SQLite databases + `-wal`/`-shm`/
 * `-journal` sidecars for that account, and trashes its managed Studio folder
 * tree (including staged previews) — leaving zero residual files on disk.
 */

export const hasStudioAccountDataOp = (deps: {
  readonly enabled: boolean;
  readonly accounts: typeof Accounts.Service;
  readonly directories: StudioDirectoriesService;
  readonly store: StudioStoreService;
  readonly accountId: string;
}): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    if (!deps.enabled) {
      return false;
    }
    const accountsView = yield* deps.accounts.view;
    const account = accountsView.accounts.find((a) => a.id === deps.accountId);
    if (account === undefined || account.status !== "signed-out") {
      return false;
    }
    const [hasDirs, hasDbs] = yield* Effect.all([
      deps.directories.hasAccountDirectories(deps.accountId),
      deps.store.hasAccountData(deps.accountId),
    ]);
    return hasDirs || hasDbs;
  });

export const deleteStudioAccountDataOp = (deps: {
  readonly enabled: boolean;
  readonly accounts: typeof Accounts.Service;
  readonly directories: StudioDirectoriesService;
  readonly store: StudioStoreService;
  readonly teardownAccountScopes: (accountId: string, reason: string) => Effect.Effect<void>;
  readonly clearAccountCapabilities: (accountId: string) => Effect.Effect<void>;
  readonly accountId: string;
}): Effect.Effect<StudioAnswer<{ readonly trashedAccount: boolean }>> =>
  Effect.gen(function* () {
    if (!deps.enabled) {
      return studioDisabledAnswer();
    }
    const accountsView = yield* deps.accounts.view;
    const account = accountsView.accounts.find((a) => a.id === deps.accountId);
    if (account === undefined) {
      return {
        ok: false as const,
        error: "not_found" as const,
        message: "Account was not found.",
      };
    }
    if (account.status !== "signed-out") {
      return {
        ok: false as const,
        error: "invalid_state" as const,
        message: "Sign out of this account before deleting its local Studio files.",
      };
    }
    yield* deps.teardownAccountScopes(deps.accountId, "account_data_deleted");
    yield* deps.clearAccountCapabilities(deps.accountId);
    const deletedStoreFiles = yield* deps.store.deleteAccountData(deps.accountId).pipe(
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
  });
