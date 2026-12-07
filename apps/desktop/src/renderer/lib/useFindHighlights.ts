import { type RefObject, useEffect, useEffectEvent, useRef } from "react";
import { useReducedMotion } from "./useReducedMotion.ts";

/** What find marks in a list: its matches, the one stepped to, and when to scroll to it. */
export interface FindHighlight {
  readonly matchIds: ReadonlyArray<string>;
  readonly activeId: string | null;
  /**
   * Counts the asks to bring the active row into view (a new query, a
   * step, even to the same row); nothing else scrolls the list, so older
   * pages loading under find never move it.
   */
  readonly scrollRequest: number;
}

/**
 * Marks the rows of `content` that find matched (`data-find-match` of
 * `match`, or `active` for the one stepped to, which `styles.css` tints)
 * and brings the active one to the middle of the list on each
 * `scrollRequest`. On the rows' own
 * elements, not through their props: the rows are memoised on what they
 * draw, so a step re-renders none of them, and the marks never touch a
 * row's text, an edit box or `useListScroll`'s reveal.
 */
export function useFindHighlights(
  content: RefObject<HTMLElement | null>,
  find: FindHighlight | undefined,
) {
  const matchIds = find?.matchIds;
  const activeId = find?.activeId ?? null;
  const scrollRequest = find?.scrollRequest;
  const still = useReducedMotion();
  // Whether any row carries a mark, so a list with find closed does no work.
  const marked = useRef(false);
  // After every render: rows drawn since (an older page, a new message) get theirs too.
  useEffect(() => {
    const root = content.current;
    if (root === null || (matchIds === undefined && !marked.current)) {
      return;
    }
    const matched = new Set(matchIds ?? []);
    for (const row of root.querySelectorAll<HTMLElement>("[data-message-id]")) {
      const id = row.dataset["messageId"] ?? "";
      const mark = id === activeId ? "active" : matched.has(id) ? "match" : undefined;
      if (mark === undefined) {
        delete row.dataset["findMatch"];
      } else {
        row.dataset["findMatch"] = mark;
      }
    }
    marked.current = matchIds !== undefined;
  });

  const scrollToActive = useEffectEvent(() => {
    if (activeId === null) {
      return;
    }
    for (const row of content.current?.querySelectorAll<HTMLElement>("[data-message-id]") ?? []) {
      if (row.dataset["messageId"] === activeId) {
        row.scrollIntoView({ block: "center", behavior: still ? "auto" : "smooth" });
        return;
      }
    }
  });
  useEffect(() => {
    if (scrollRequest !== undefined) {
      scrollToActive();
    }
  }, [scrollRequest]);
}
