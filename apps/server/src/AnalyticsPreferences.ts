import { type Database, findAnalyticsEnabled, saveAnalyticsEnabled } from "@zeke/db";
import type { WorkspacesUnavailable } from "@zeke/shared/Server";
import { Context, Effect } from "effect";
import { databaseFailures, runOn, workspacesUnavailable } from "./Workspaces.ts";

/**
 * Whether the server may record product analytics about a person: read and
 * saved by the account's own route (`accountRoutes.ts`), and asked before
 * every event about a person leaves (`analytics/postHogAnalytics.ts`).
 */
export interface AnalyticsPreferencesService {
  /** The person's choice: `true` when they never made one. */
  readonly find: (userId: string) => Effect.Effect<boolean, WorkspacesUnavailable>;
  readonly save: (userId: string, enabled: boolean) => Effect.Effect<void, WorkspacesUnavailable>;
}

/** For a server without a database: every call answers 503. */
const unavailable: AnalyticsPreferencesService = {
  find: () => Effect.fail(workspacesUnavailable),
  save: () => Effect.fail(workspacesUnavailable),
};

/** A `Context.Reference`, like `Analytics`: a handler that is not given one has none. */
export const AnalyticsPreferences = Object.assign(
  Context.Reference<AnalyticsPreferencesService>("@zeke/server/AnalyticsPreferences", {
    defaultValue: () => unavailable,
  }),
  {
    unavailable,
    /** For a server with a database. */
    fromDatabase: (database: Database["Service"]): AnalyticsPreferencesService => {
      const run = runOn(database);
      return {
        find: (userId) =>
          run(findAnalyticsEnabled(userId)).pipe(Effect.catchTags(databaseFailures)),
        save: (userId, enabled) =>
          run(saveAnalyticsEnabled(userId, enabled)).pipe(Effect.catchTags(databaseFailures)),
      };
    },
  },
);
