import type { SlackViewEncoded } from "@zeke/shared";
import { useEffect, useEffectEvent, useRef } from "react";
import type { SlackController } from "./useSlack.ts";

/** How long typing pauses before the search goes to the server. */
const searchPauseMillis = 250;

/**
 * The loads of a paged tab of Settings › Slack (Members, Apps, Channels), the
 * same for each: the main process holds the tab's pages only while it is
 * on screen, so this tells it on mount and unmount (`report`); it asks for
 * the first page whenever the main process holds none (`held` false) and
 * no request is out, and again after a pause in typing (the search box is
 * the tabs row's, so `query` comes from there), or at once when the tab's
 * `filter` changes (what the tab asks for besides the text, as the main
 * process's tab kind takes it, compared with `sameFilter`: the people
 * tabs' `SlackPeopleShow`, `null` for Channels). An ask that cannot start
 * yet (no session, the workspace not on screen) is kept by the main
 * process, which starts it once it can; a failure shows with Try again
 * instead, which is the `searchAgain` this answers. Settings keys each
 * tab by its workspace, so another workspace mounts it afresh.
 */
export const useSlackTabLoads = <Filter>({
  slack,
  held,
  heldQuery,
  query,
  filter,
  heldFilter,
  sameFilter,
  report,
  search,
}: {
  slack: SlackController;
  /** Whether the main process holds the tab's pages. */
  held: boolean;
  /** The search the pages held answer, when they are held. */
  heldQuery: string | undefined;
  query: string;
  /** What the tab asks for besides the text. */
  filter: Filter;
  /** The `filter` the pages held answer, when they are held. */
  heldFilter: Filter | undefined;
  /** Whether two filters ask for the same pages. */
  sameFilter: (one: Filter, other: Filter) => boolean;
  /** Tells the main process the tab is on screen, or no longer is. */
  report: (shown: boolean) => Promise<SlackViewEncoded>;
  /** Asks the main process for the first page of a search, with the tab's filter as it is now. */
  search: (query: string) => Promise<SlackViewEncoded>;
}) => {
  const { act } = slack;
  // What was last asked for: the filter and the search.
  const lastAsked = useRef<{ readonly query: string; readonly filter: Filter } | undefined>(
    heldQuery === undefined || heldFilter === undefined
      ? undefined
      : { query: heldQuery, filter: heldFilter },
  );
  // The caller's equality, which may be a new function each render.
  const sameAsAsked = useEffectEvent((asked: { readonly filter: Filter }, now: Filter) =>
    sameFilter(asked.filter, now),
  );
  const reportNow = useEffectEvent(report);
  const searchNow = useEffectEvent((asked: string) => {
    lastAsked.current = { query: asked, filter };
    void act(() => search(asked));
  });

  // The main process holds the tab only while it is on screen.
  useEffect(() => {
    void act(() => reportNow(true));
    return () => {
      reportNow(false).catch((error: unknown) => {
        console.error("Could not say a Slack tab closed", error);
      });
    };
  }, [act]);

  // Nothing held and no request out (the tab opened, or the main process
  // dropped it): ask at once for the search in the box.
  const askHeld = useEffectEvent(() => searchNow(query));
  useEffect(() => {
    if (!held) {
      askHeld();
    }
  }, [held]);

  // A new filter at once; each search after a pause in typing.
  useEffect(() => {
    const asked = lastAsked.current;
    const sameFilterAsked = asked !== undefined && sameAsAsked(asked, filter);
    if (!held || (asked?.query === query && sameFilterAsked)) {
      return undefined;
    }
    if (!sameFilterAsked) {
      searchNow(query);
      return undefined;
    }
    const timer = setTimeout(() => searchNow(query), searchPauseMillis);
    return () => clearTimeout(timer);
  }, [held, query, filter]);

  return {
    searchAgain: () => {
      lastAsked.current = { query, filter };
      void act(() => search(query));
    },
  };
};
