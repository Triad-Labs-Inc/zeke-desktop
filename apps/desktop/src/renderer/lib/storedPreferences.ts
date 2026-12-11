import { useState } from "react";

/**
 * Preferences kept in the window's own `localStorage`, one JSON value per
 * key: nothing the server or another computer needs. Storage that is
 * blocked, full or holds something else only means what `parse` answers
 * for it (the defaults), never an error.
 */

/** In-session fallback, as stored JSON, when `localStorage` refuses writes. */
const fallback = new Map<string, string>();

function readStored<P>(key: string, parse: (raw: string | null) => P): P {
  const kept = fallback.get(key);
  if (kept !== undefined) {
    return parse(kept);
  }
  try {
    return parse(window.localStorage.getItem(key));
  } catch {
    return parse(null);
  }
}

function writeStored(key: string, preferences: unknown) {
  const raw = JSON.stringify(preferences);
  try {
    window.localStorage.setItem(key, raw);
    fallback.delete(key);
  } catch {
    // Kept in memory for this run; the defaults come back after a restart.
    fallback.set(key, raw);
  }
}

/**
 * The preferences stored under `key`, and how to change them (saved at
 * once). Another `key` (another workspace) reads its own.
 */
export function useStoredPreferences<P>(
  key: string,
  parse: (raw: string | null) => P,
): [preferences: P, change: (next: P) => void] {
  const [state, setState] = useState(() => ({ key, preferences: readStored(key, parse) }));
  // React's way to follow a value without an effect.
  if (state.key !== key) {
    setState({ key, preferences: readStored(key, parse) });
  }
  const preferences = state.key === key ? state.preferences : readStored(key, parse);
  const change = (next: P) => {
    writeStored(key, next);
    setState({ key, preferences: next });
  };
  return [preferences, change];
}
