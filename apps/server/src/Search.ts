import {
  type Database,
  type SearchResultsDetails,
  searchWorkspace,
  type WorkspaceMember,
  type WorkspaceSearchQuery,
} from "@zeke/db";
import type { WorkspacesUnavailable } from "@zeke/shared/Server";
import { Context, Effect } from "effect";
import { databaseFailures, runOn, workspacesUnavailable } from "./Workspaces.ts";

/**
 * Workspace search, for the route in `searchRoutes.ts` after sign-in and
 * `Workspaces.memberOf`. `Server.ts` picks the implementation, and tests
 * provide their own. A failed query is logged only by its category
 * (`databaseFailures`), never with the words searched.
 */
export class Search extends Context.Service<
  Search,
  {
    /**
     * A page of one tab of search across the workspace
     * (`searchWorkspace` in `@zeke/db`), only of what the person may read
     * now.
     */
    readonly search: (
      member: WorkspaceMember,
      query: WorkspaceSearchQuery,
    ) => Effect.Effect<SearchResultsDetails, WorkspacesUnavailable>;
  }
>()("@zeke/server/Search") {
  /**
   * For a server without a database: every call answers 503. The route
   * never gets this far on such a server, since `Workspaces.memberOf`
   * answers first.
   */
  static readonly unavailable = Search.of({
    search: () => Effect.fail(workspacesUnavailable),
  });

  /** For a server with a database. */
  static readonly fromDatabase = (database: Database["Service"]) => {
    const run = runOn(database);
    return Search.of({
      search: (member, query) =>
        run(searchWorkspace(member, query)).pipe(Effect.catchTags(databaseFailures)),
    });
  };
}
