import { useSyncExternalStore } from "react";

/**
 * Whether the person asked the system to reduce motion (macOS's Reduce
 * motion, `prefers-reduced-motion: reduce`), followed as it changes. With
 * it, an animated picture stands still in a message's tiles and opens
 * still in the large view, with Play (`message-files.tsx`,
 * `image-viewer.tsx`). `false` where the page cannot ask (no
 * `matchMedia`).
 */

const query = "(prefers-reduced-motion: reduce)";

const mediaOf = () => (typeof window.matchMedia === "function" ? window.matchMedia(query) : null);

const subscribe = (listener: () => void) => {
  const media = mediaOf();
  if (media === null) {
    return () => {};
  }
  media.addEventListener("change", listener);
  return () => media.removeEventListener("change", listener);
};

const reduces = () => mediaOf()?.matches ?? false;

export const useReducedMotion = (): boolean => useSyncExternalStore(subscribe, reduces);
