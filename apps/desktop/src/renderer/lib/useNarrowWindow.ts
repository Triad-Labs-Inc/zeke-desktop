import { useSyncExternalStore } from "react";

/**
 * The window widths below which a page folds to fit (#455, board F31):
 * the Slides editor's side columns fold under 1,180 px, the docs sidebar
 * under 1,100 px, and under 760 px a deck shows read-only. Each is
 * followed as the window resizes; `false` where the page cannot ask (no
 * `matchMedia`), so the wide layout shows.
 */
export const narrowEditorBreakpoint = 1_180;
export const narrowSidebarBreakpoint = 1_100;
export const readOnlySlidesBreakpoint = 760;

/**
 * One `MediaQueryList` per query for each `matchMedia`, so reading the
 * snapshot on every render asks the browser nothing new. Keyed by the
 * function itself: a test that stubs `matchMedia` gets lists of its own.
 */
const mediaLists = new WeakMap<typeof window.matchMedia, Map<string, MediaQueryList>>();

const mediaListOf = (query: string): MediaQueryList | null => {
  const matchMedia = typeof window.matchMedia === "function" ? window.matchMedia : null;
  if (matchMedia === null) {
    return null;
  }
  let lists = mediaLists.get(matchMedia);
  if (lists === undefined) {
    lists = new Map();
    mediaLists.set(matchMedia, lists);
  }
  let list = lists.get(query);
  if (list === undefined) {
    list = matchMedia.call(window, query);
    lists.set(query, list);
  }
  return list;
};

/** True while the window is narrower than `width` CSS pixels. */
const narrowerThan = (width: number) => {
  const query = `(max-width: ${width - 0.02}px)`;
  const subscribe = (listener: () => void) => {
    const media = mediaListOf(query);
    if (media === null) {
      return () => {};
    }
    media.addEventListener("change", listener);
    return () => media.removeEventListener("change", listener);
  };
  const matches = () => mediaListOf(query)?.matches ?? false;
  return () => useSyncExternalStore(subscribe, matches);
};

/** The window is under 1,180 px: an editor's side columns fold so its page stays large. */
export const useNarrowEditor: () => boolean = narrowerThan(narrowEditorBreakpoint);

/** The window is under 1,100 px: the docs sidebar folds away. */
export const useNarrowSidebar: () => boolean = narrowerThan(narrowSidebarBreakpoint);

/** The window is under 760 px: a deck shows read-only and asks for a wider window. */
export const useReadOnlySlidesWindow: () => boolean = narrowerThan(readOnlySlidesBreakpoint);
