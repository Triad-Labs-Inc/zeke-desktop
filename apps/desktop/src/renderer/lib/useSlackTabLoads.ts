import type { SlackViewEncoded } from "@zeke/shared";
import { useEffect, useEffectEvent, useRef } from "react";
import type { SlackController } from "./useSlack.ts";

/** How long typing pauses before the search goes to the server. */
const searchPauseMillis = 250;

/**
 * The loads of a paged tab of Settings › Slack (People, Channels), the
 * same for each: the main process holds the tab's pages only while it is
 * on screen, so this tells it on mount and unmount (`report`); it asks for
 * the first page whenever the main process holds none (`held` false) and
 * no request is out, and again after a pause in typing (the search box is
 * the tabs row's, so `query` comes from there). An ask that cannot start
 * yet (no session, the workspace not on screen) is kept by the main
 * process, which starts it once it can; a failure shows with Try again
 * instead, which is the `searchAgain` this answers. Settings keys each
 * tab by its workspace, so another workspace mounts it afresh.
 */
export const useSlackTabLoads = ({
  slack,
  held,
  heldQuery,
  query,
  report,
  search,
}: {
  slack: SlackController;
  /** Whether the main process holds the tab's pages. */
  held: boolean;
  /** The search the pages held answer, when they are held. */
  heldQuery: string | undefined;
  query: string;
  /** Tells the main process the tab is on screen, or no longer is. */
  report: (shown: boolean) => Promise<SlackViewEncoded>;
  /** Asks the main process for the first page of a search. */
  search: (query: string) => Promise<SlackViewEncoded>;
}) => {
  const { act } = slack;
  const lastAsked = useRef<string | undefined>(heldQuery);
  const reportNow = useEffectEvent(report);
  const searchNow = useEffectEvent((asked: string) => {
    lastAsked.current = asked;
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

  // Each search after a pause in typing.
  useEffect(() => {
    if (!held || lastAsked.current === query) {
      return undefined;
    }
    const timer = setTimeout(() => searchNow(query), searchPauseMillis);
    return () => clearTimeout(timer);
  }, [held, query]);

  return {
    searchAgain: () => {
      lastAsked.current = query;
      void act(() => search(query));
    },
  };
};
