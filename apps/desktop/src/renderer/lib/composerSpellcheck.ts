import { useSyncExternalStore } from "react";

/**
 * Whether the message box underlines misspelled words, as Settings ›
 * General's "Spellcheck in message composer" says: on unless turned off.
 * Kept in the window's own `localStorage`, like `sidebarPreferences.ts`:
 * nothing the server or another computer needs. Storage that is blocked
 * or holds something else only means the default; a write it refuses is
 * kept for the session.
 */
const storageKey = "zeke.composer.spellcheck";

/** In-session value when `localStorage` refuses writes. */
let fallback: boolean | undefined;
const listeners = new Set<() => void>();

function readSpellcheck(): boolean {
  if (fallback !== undefined) {
    return fallback;
  }
  try {
    return window.localStorage.getItem(storageKey) !== "off";
  } catch {
    return true;
  }
}

/** Turns spellcheck in every message box on or off, now and after a restart. */
export function setComposerSpellcheck(on: boolean) {
  try {
    window.localStorage.setItem(storageKey, on ? "on" : "off");
    fallback = undefined;
  } catch {
    fallback = on;
  }
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  // Another window of the app (or devtools) changing it.
  const onStorage = (event: StorageEvent) => {
    if (event.key === storageKey) {
      listener();
    }
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

/** Whether message boxes check spelling, following every change. */
export function useComposerSpellcheck(): boolean {
  return useSyncExternalStore(subscribe, readSpellcheck);
}
