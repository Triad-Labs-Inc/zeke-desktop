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

/** True while the window is narrower than `width` CSS pixels. */
const narrowerThan = (width: number) => {
  const query = `(max-width: ${width - 0.02}px)`;
  const mediaOf = () => (typeof window.matchMedia === "function" ? window.matchMedia(query) : null);
  const subscribe = (listener: () => void) => {
    const media = mediaOf();
    if (media === null) {
      return () => {};
    }
    media.addEventListener("change", listener);
    return () => media.removeEventListener("change", listener);
  };
  const matches = () => mediaOf()?.matches ?? false;
  return () => useSyncExternalStore(subscribe, matches);
};

/** The window is under 1,180 px: an editor's side columns fold so its page stays large. */
export const useNarrowEditor: () => boolean = narrowerThan(narrowEditorBreakpoint);

/** The window is under 1,100 px: the docs sidebar folds away. */
export const useNarrowSidebar: () => boolean = narrowerThan(narrowSidebarBreakpoint);

/** The window is under 760 px: a deck shows read-only and asks for a wider window. */
export const useReadOnlySlidesWindow: () => boolean = narrowerThan(readOnlySlidesBreakpoint);
