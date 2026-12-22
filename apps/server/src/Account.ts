import { type Database, type DeletedAccount, deleteUserAccount } from "@zeke/db";
import { AccountOwnsSharedWorkspace, type WorkspacesUnavailable } from "@zeke/shared";
import { Context, Effect } from "effect";
import { databaseFailures, runOn, workspacesUnavailable } from "./Workspaces.ts";

/**
 * Self-service account deletion service. `Server.ts` chooses the live
 * implementation backed by Postgres or {@link Account.unavailable} when the
 * Worker has no database; tests can provide their own implementation.
 */
export interface AccountService {
  readonly deleteAccount: (
    userId: string,
  ) => Effect.Effect<DeletedAccount, AccountOwnsSharedWorkspace | WorkspacesUnavailable>;
}

const unavailable: AccountService = {
  deleteAccount: () => Effect.fail(workspacesUnavailable),
};

/** A `Context.Reference`, like `AnalyticsPreferences`: a handler not given one gets `unavailable`. */
export const Account = Object.assign(
  Context.Reference<AccountService>("@zeke/server/Account", {
    defaultValue: () => unavailable,
  }),
  {
    unavailable,
    fromDatabase: (database: Database["Service"]): AccountService => {
      const run = runOn(database);
      return {
        deleteAccount: (userId) =>
          run(deleteUserAccount(userId)).pipe(
            Effect.catchTags({
              ...databaseFailures,
              AccountOwnsSharedWorkspaceError: (error) =>
                Effect.fail(
                  new AccountOwnsSharedWorkspace({
                    message:
                      "Transfer ownership of or delete workspaces with other members before deleting your account.",
                    workspaceIds: error.workspaceIds,
                  }),
                ),
            }),
          ),
      };
    },
  },
);
