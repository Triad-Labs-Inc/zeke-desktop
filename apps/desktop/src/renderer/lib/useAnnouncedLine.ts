import { useState } from "react";

/**
 * Whether a failure line is to be announced when it shows (`shown`):
 * only one that appears on a row already drawn, a failure that happens
 * while the person looks at the list or the page. A line there since its row
 * was first drawn (a channel opened on failures already there, a row
 * loaded later) is read with its row, not announced, or opening a channel
 * would announce every one. Once such a line goes, the next one announces.
 * Set during render, React's way to adjust state from what it renders.
 */
export const useAnnouncedLine = (shown: boolean): boolean => {
  const [sinceFirstDraw, setSinceFirstDraw] = useState(shown);
  if (sinceFirstDraw && !shown) {
    setSinceFirstDraw(false);
  }
  return shown && !sinceFirstDraw;
};

/**
 * {@link useAnnouncedLine} for a row's several lines of one kind, each
 * named by a key (a reaction's emoji): of the keys `shown` now, those to
 * be announced. A key there since the row was first drawn is not, until
 * its line goes and comes back.
 */
export const useAnnouncedLines = (shown: ReadonlyArray<string>): ReadonlySet<string> => {
  const [sinceFirstDraw, setSinceFirstDraw] = useState<ReadonlySet<string>>(() => new Set(shown));
  const kept = [...sinceFirstDraw].filter((key) => shown.includes(key));
  if (kept.length < sinceFirstDraw.size) {
    setSinceFirstDraw(new Set(kept));
  }
  return new Set(shown.filter((key) => !sinceFirstDraw.has(key)));
};
