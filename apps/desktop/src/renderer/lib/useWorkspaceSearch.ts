import type { WorkspaceSearchOptions } from "@zeke/shared";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { SearchHitEncoded, SearchResultsEncoded } from "../../searchIpc.ts";

/** Shown when the main process does not answer at all. */
const noAnswer = "Zeke could not search right now. Try again.";

/** What a search shows: loading, its hits so far, or why there are none. */
export type WorkspaceSearchState =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | {
      readonly status: "loaded";
      readonly hits: ReadonlyArray<SearchHitEncoded>;
      readonly nextCursor: SearchResultsEncoded["nextCursor"];
      readonly loadingMore: boolean;
      /** Why "Load more" failed, or `null`. */
      readonly moreError: string | null;
    }
  | { readonly status: "error"; readonly message: string };

/** What the page asks for: `key` names the search (`SearchPlan`), so a new one starts afresh. */
export interface WorkspaceSearchRequest {
  readonly key: string;
  readonly options: WorkspaceSearchOptions;
}

interface Held {
  readonly key: string;
  readonly state: WorkspaceSearchState;
}

export interface WorkspaceSearch {
  readonly state: WorkspaceSearchState;
  /** Asks for the same search again (Try again). */
  readonly retry: () => void;
  /** The next page, appended (Load more). */
  readonly loadMore: () => void;
}

/**
 * Runs the page's search (`request`, `null` for none) through
 * `window.zeke.searchWorkspace`, and the pages after it. Every ask is
 * numbered: an answer that arrives after a newer ask (another search, a
 * tab, a filter) is dropped, so stale results never paint over newer ones.
 * While `request.key` has no answer yet, the state is `loading`, never an
 * older search's hits.
 */
export function useWorkspaceSearch(
  accountId: string,
  workspaceId: string,
  request: WorkspaceSearchRequest | null,
): WorkspaceSearch {
  const [held, setHeld] = useState<Held>({ key: "", state: { status: "idle" } });
  const asked = useRef(0);
  const key = request?.key ?? null;

  /** Asks for one page of `searchKey`; `onAnswer` hears only the latest ask's answer. */
  const run = (
    searchKey: string,
    options: WorkspaceSearchOptions,
    onAnswer: (next: Held) => void,
  ) => {
    asked.current += 1;
    const number = asked.current;
    window.zeke.searchWorkspace(accountId, workspaceId, options).then(
      (answer) => {
        if (asked.current !== number) {
          return;
        }
        onAnswer({
          key: searchKey,
          state:
            answer.status === "loaded"
              ? {
                  status: "loaded",
                  hits: answer.results.hits,
                  nextCursor: answer.results.nextCursor,
                  loadingMore: false,
                  moreError: null,
                }
              : { status: "error", message: answer.message },
        });
      },
      (error: unknown) => {
        console.error("Could not search the workspace", error);
        if (asked.current === number) {
          onAnswer({ key: searchKey, state: { status: "error", message: noAnswer } });
        }
      },
    );
  };

  // The options of the search `key` names, read when it starts.
  const start = useEffectEvent((searchKey: string) => {
    if (request !== null && request.key === searchKey) {
      run(searchKey, request.options, setHeld);
    }
  });

  useEffect(() => {
    if (key === null) {
      return;
    }
    start(key);
  }, [key]);

  const state: WorkspaceSearchState =
    key === null ? { status: "idle" } : held.key === key ? held.state : { status: "loading" };

  const retry = () => {
    if (request === null) {
      return;
    }
    setHeld({ key: request.key, state: { status: "loading" } });
    run(request.key, request.options, setHeld);
  };

  const loadMore = () => {
    if (
      request === null ||
      state.status !== "loaded" ||
      state.nextCursor === null ||
      state.loadingMore
    ) {
      return;
    }
    const before = state;
    const cursor = state.nextCursor;
    const searchKey = request.key;
    setHeld({ key: searchKey, state: { ...before, loadingMore: true, moreError: null } });
    run(searchKey, { ...request.options, cursor }, (next) =>
      setHeld(
        next.state.status === "loaded"
          ? {
              key: searchKey,
              state: {
                ...next.state,
                hits: [...before.hits, ...next.state.hits],
              },
            }
          : {
              key: searchKey,
              state: {
                ...before,
                loadingMore: false,
                moreError: next.state.status === "error" ? next.state.message : noAnswer,
              },
            },
      ),
    );
  };

  return { state, retry, loadMore };
}
