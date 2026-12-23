import { useSyncExternalStore } from "react";

/**
 * Whether the window is dark now, followed as it changes: for a canvas,
 * which cannot read the page's `.dark` tokens. The system's appearance and
 * the theme chosen in Settings both reach the page as this one query
 * (`systemAppearance.ts`). `false` where the page cannot ask (no `matchMedia`).
 */

const query = "(prefers-color-scheme: dark)";

const mediaOf = () => (typeof window.matchMedia === "function" ? window.matchMedia(query) : null);

const subscribe = (listener: () => void) => {
  const media = mediaOf();
  if (media === null) {
    return () => {};
  }
  media.addEventListener("change", listener);
  return () => media.removeEventListener("change", listener);
};

const isDark = () => mediaOf()?.matches ?? false;

export const useDarkAppearance = (): boolean => useSyncExternalStore(subscribe, isDark);
