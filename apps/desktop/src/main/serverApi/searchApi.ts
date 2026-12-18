import { SearchResults, type WorkspaceSearchOptions, workspaceSearchPath } from "@zeke/shared";
import { type Effect, Schema } from "effect";
import { desktopDocKinds } from "../../desktopDocKinds.ts";
import { noSuchWorkspace } from "../serverRefusals.ts";
import { bearer, type ServerApiTransport } from "./transport.ts";
import type { WorkspaceCallFailure } from "./types.ts";

const decodeSearchResults = Schema.decodeUnknownEffect(SearchResults);

export interface SearchApi {
  /**
   * A page of workspace search results for the token's person, at
   * `GET …/workspaces/<workspaceId>/search` (`workspaceSearchPath`): only
   * what they may read now. A bad query is a 400 `InvalidWorkspaceRequest`.
   */
  searchWorkspace(
    token: string,
    workspaceId: string,
    options: WorkspaceSearchOptions,
  ): Effect.Effect<SearchResults, WorkspaceCallFailure>;
}

export const makeSearchApi = ({ sendReadingRefusals }: ServerApiTransport): SearchApi => ({
  searchWorkspace: (token, workspaceId, options) =>
    sendReadingRefusals(
      // This build opens workbooks too: the Docs tab finds them.
      workspaceSearchPath(workspaceId, { ...options, kinds: desktopDocKinds }),
      { method: "GET", headers: bearer(token) },
      [noSuchWorkspace],
      decodeSearchResults,
    ),
});
