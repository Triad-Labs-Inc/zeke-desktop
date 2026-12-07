import type { WorkspaceSearchOptions } from "@zeke/shared";
import type { SearchAnswer, SearchResultTarget, SearchZekeApi } from "../src/searchIpc.ts";

/**
 * Workspace search's part of the fake `window.zeke` (`stubZeke`): each
 * search records itself in `searchCalls` and answers `searchAnswer` (no
 * hits by default); each open of a hit records itself in
 * `openSearchResultCalls` and resolves when `searchResultOpened` does (at
 * once by default); `stopOpeningCalls` counts the results showing again.
 */

export interface SearchCallRecord {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly options: WorkspaceSearchOptions;
}

export interface OpenSearchResultRecord {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly target: SearchResultTarget;
}

export interface FakeSearchOptions {
  readonly searchAnswer?: (
    options: WorkspaceSearchOptions,
    call: SearchCallRecord,
  ) => SearchAnswer | Promise<SearchAnswer>;
  readonly searchResultOpened?: (call: OpenSearchResultRecord) => Promise<void>;
}

/** No hits, on the tab asked. */
export const noHits = (options: WorkspaceSearchOptions): SearchAnswer => ({
  status: "loaded",
  results: { _tag: "SearchResults", tab: options.tab ?? "messages", hits: [], nextCursor: null },
});

export function fakeSearchApi(options: FakeSearchOptions) {
  const searchCalls: Array<SearchCallRecord> = [];
  const openSearchResultCalls: Array<OpenSearchResultRecord> = [];
  const stopOpening = { calls: 0 };
  const api: SearchZekeApi = {
    searchWorkspace: (accountId, workspaceId, searchOptions) => {
      const call = { accountId, workspaceId, options: searchOptions };
      searchCalls.push(call);
      return Promise.resolve(options.searchAnswer?.(searchOptions, call) ?? noHits(searchOptions));
    },
    openSearchResult: (accountId, workspaceId, target) => {
      const call = { accountId, workspaceId, target };
      openSearchResultCalls.push(call);
      return options.searchResultOpened?.(call) ?? Promise.resolve();
    },
    stopOpeningSearchResult: () => {
      stopOpening.calls += 1;
      return Promise.resolve();
    },
  };
  return { api, searchCalls, openSearchResultCalls, stopOpening };
}
