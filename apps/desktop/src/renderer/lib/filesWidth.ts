import {
  createContext,
  type RefObject,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";
import { linkPreviewsHeightOf, type ShownLinkPreview } from "./linkPreviews.ts";
import {
  filesColumnMaxWidth,
  filesColumnWidth,
  filesHeightOf,
  type MessageFileValues,
} from "./messageFiles.ts";

/**
 * How wide a message's files may be in a list, for the row's estimated
 * height: a single picture scales down whole in a narrower column, and
 * fewer tiles fit in a row (two in the thread panel, four in a wide main
 * list), so the space reserved before a row is first drawn matches what
 * it draws, and nothing jumps.
 *
 * Each list measures its own column ({@link useFilesWidthStore}) and hands
 * it to its rows through {@link FilesWidthContext}; a row reads it only
 * through {@link useFilesHeight}, which renders the row only when its own
 * files' height changes: a row with no files never renders for a resize.
 */

/** One list's column width, read by its rows. */
export interface FilesWidthStore {
  readonly get: () => number;
  readonly subscribe: (listener: () => void) => () => void;
  readonly set: (width: number) => void;
}

export function createFilesWidthStore(initial: number): FilesWidthStore {
  let width = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => width,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set: (next) => {
      if (next === width) {
        return;
      }
      width = next;
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

export const FilesWidthContext = createContext<FilesWidthStore | null>(null);

/**
 * A store of the column width of the list whose content is `content`,
 * starting at `initial` (what the list is laid out at before it is
 * measured: the main list's widest column, the thread panel's 400
 * pixels' column) and following its size. A list hidden (0 wide: see
 * `isLaidOut` in `useListScroll.ts`) keeps its last width.
 */
export function useFilesWidthStore(
  content: RefObject<HTMLElement | null>,
  initial: number,
): FilesWidthStore {
  const [store] = useState(() => createFilesWidthStore(initial));
  useEffect(() => {
    const element = content.current;
    if (element === null || typeof ResizeObserver === "undefined") {
      return undefined;
    }
    const measure = () => {
      if (element.clientWidth > 0) {
        store.set(filesColumnWidth(element.clientWidth));
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [content, store]);
  return store;
}

const noSubscription = () => () => {};

/**
 * The height `files` take under a row's text in its list's column
 * (`filesHeightOf`), rendering the row only when that height changes.
 */
export const useFilesHeight = (files: ReadonlyArray<MessageFileValues>): number => {
  const store = useContext(FilesWidthContext);
  return useSyncExternalStore(store?.subscribe ?? noSubscription, () =>
    filesHeightOf(files, store?.get() ?? filesColumnMaxWidth),
  );
};

/**
 * The height a message's link previews take under its text in its list's
 * column (`linkPreviewsHeightOf`), rendering the row only when that
 * height changes, as {@link useFilesHeight} does.
 */
export const useLinkPreviewsHeight = (previews: ReadonlyArray<ShownLinkPreview>): number => {
  const store = useContext(FilesWidthContext);
  return useSyncExternalStore(store?.subscribe ?? noSubscription, () =>
    linkPreviewsHeightOf(previews, store?.get() ?? filesColumnMaxWidth),
  );
};
