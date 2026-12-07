import type { SearchResults, WorkspaceSearchOptions } from "@zeke/shared";

/**
 * The IPC of workspace search, apart from `ipc.ts` (which spreads these
 * names into `IpcChannel` and whose `ZekeApi` extends
 * {@link SearchZekeApi}), so that file stays small.
 */
export const SearchIpcChannel = {
  searchWorkspace: "search:workspace",
  openSearchResult: "search:open-result",
  stopOpeningSearchResult: "search:stop-opening",
} as const;

/** The channels the window invokes for search, like `inboxChannels`. */
export const searchChannels = [
  SearchIpcChannel.searchWorkspace,
  SearchIpcChannel.openSearchResult,
  SearchIpcChannel.stopOpeningSearchResult,
] as const;

export type SearchChannel = (typeof searchChannels)[number];

/** A page of results, as it crosses IPC (`SearchResults`). */
export type SearchResultsEncoded = typeof SearchResults.Encoded;

/** One hit of any tab, as it crosses IPC. */
export type SearchHitEncoded = SearchResultsEncoded["hits"][number];

/**
 * What a search answers: a page of results, or one calm sentence saying
 * why there is none (signed out, the workspace gone, offline). Never a
 * thrown error across IPC.
 */
export type SearchAnswer =
  | { readonly status: "loaded"; readonly results: SearchResultsEncoded }
  | { readonly status: "error"; readonly message: string };

/**
 * What a hit opens: a message or a file's message in its channel, with
 * its thread's parent (`null` for the main list); or a channel found by
 * name, both `null`.
 */
export type SearchResultTarget =
  | {
      readonly channelId: string;
      readonly parentMessageId: string | null;
      readonly messageId: string;
    }
  | { readonly channelId: string; readonly parentMessageId: null; readonly messageId: null };

/**
 * What `window.zeke` offers for search. Each call names the workspace it
 * acts on; the main process asks the server with that account's token.
 */
export interface SearchZekeApi {
  /**
   * A page of results for `options`: free text in `q`, with the `in:`
   * and `from:` names already resolved to ids by the window.
   */
  searchWorkspace(
    accountId: string,
    workspaceId: string,
    options: WorkspaceSearchOptions,
  ): Promise<SearchAnswer>;
  /**
   * Shows the hit's channel (joined, or a public one only viewed); for a
   * message, opens its thread for a reply or closes any thread, pages back
   * until it is loaded, and brings it into view, as a notification's click
   * does. Problems arrive as the messages view's notice.
   */
  openSearchResult(
    accountId: string,
    workspaceId: string,
    target: SearchResultTarget,
  ): Promise<void>;
  /**
   * The results show again: a hit's open still paging back stops, so its
   * message no longer pulls the window out of them.
   */
  stopOpeningSearchResult(): Promise<void>;
}
