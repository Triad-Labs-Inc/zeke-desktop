import { useEffect, useSyncExternalStore } from "react";
import { emojiNames, loadEmojiData } from "./emojiData.ts";

/**
 * The name of every emoji the picker knows ("Thumbs up", from Emojibase,
 * `emojiNames`), shared by the whole window once loaded. The data is a
 * chunk of its own (`loadEmojiData`), so nothing loads it at start: the
 * first component that needs a name ({@link useEmojiNames}: the picker's
 * "Recently used", a row of reaction pills, the bar's quick reactions)
 * starts the load, and every one of them renders once more when it ends.
 * Until then, and for an emoji the data does not know, a caller shows the
 * emoji itself in place of its name.
 */

let names: ReadonlyMap<string, string> | null = null;
let loading: Promise<ReadonlyMap<string, string>> | null = null;
const listeners = new Set<() => void>();

/** Loads the names once per run; a load that fails is not kept, so the next asks again. */
export const loadEmojiNames = (): Promise<ReadonlyMap<string, string>> => {
  if (names !== null) {
    return Promise.resolve(names);
  }
  loading ??= loadEmojiData().then(
    (data) => {
      const loaded = emojiNames(data);
      names = loaded;
      for (const listener of listeners) {
        listener();
      }
      return loaded;
    },
    (error: unknown) => {
      loading = null;
      throw error;
    },
  );
  return loading;
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const current = () => names;

/** The emoji's names once loaded, else `null`; starts the load. */
export function useEmojiNames(): ReadonlyMap<string, string> | null {
  const shown = useSyncExternalStore(subscribe, current);
  useEffect(() => {
    if (names === null) {
      loadEmojiNames().catch((error: unknown) => console.error("Could not load the emoji", error));
    }
  }, []);
  return shown;
}

/**
 * The emoji's names once loaded, else `null`, without starting the load:
 * for the message box, which starts it only when the person starts
 * writing (`loadEmojiNames` on focus), so a window that only reads never
 * loads them.
 */
export function useLoadedEmojiNames(): ReadonlyMap<string, string> | null {
  return useSyncExternalStore(subscribe, current);
}
