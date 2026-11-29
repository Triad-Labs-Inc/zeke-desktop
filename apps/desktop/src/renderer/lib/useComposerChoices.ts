import type { ComposerChoicesViewEncoded } from "@zeke/shared";
import { createContext, useContext, useMemo } from "react";
import { useMainProcessView } from "./useMainProcessView.ts";

/**
 * The message box's choices on this computer, from the main process
 * (`src/main/composer`): whether the formatting row shows ("Aa"), and the
 * emoji used last. The app shell asks once (`useComposerChoices`) and
 * hands them to every box through {@link ComposerChoicesContext}, so the
 * channel's box and a thread's box show the same row and change together.
 */
export interface ComposerChoices {
  /** Whether the formatting row shows; shown until the main process says otherwise. */
  readonly formattingShown: boolean;
  /** The emoji picked last, newest first. */
  readonly recentEmoji: ReadonlyArray<string>;
  /** Shows or hides the row on this computer. */
  readonly setFormattingShown: (shown: boolean) => void;
  /** Puts `emoji` first among the recently used. */
  readonly rememberEmoji: (emoji: string) => void;
}

/** Before the app shell provides them (and in tests of a lone box): the row shown, nothing used. */
const notConnected: ComposerChoices = {
  formattingShown: true,
  recentEmoji: [],
  setFormattingShown: () => {},
  rememberEmoji: () => {},
};

export const ComposerChoicesContext = createContext<ComposerChoices>(notConnected);

/** The choices the message box goes by (see {@link ComposerChoices}). */
export const useComposerChoicesContext = () => useContext(ComposerChoicesContext);

const getComposerChoices = () => window.zeke.getComposerChoices();
const onComposerChoicesChanged = (listener: (view: ComposerChoicesViewEncoded) => void) =>
  window.zeke.onComposerChoicesChanged(listener);

/** Asks the main process for the choices and follows them; for the app shell. */
export function useComposerChoices(): ComposerChoices {
  // The view's notice is left out: the main process never sets one (a
  // choice it cannot write still holds for the run, and is logged), and
  // the box has no place for one.
  const { view, act } = useMainProcessView(
    "message box's choices",
    getComposerChoices,
    onComposerChoicesChanged,
  );
  return useMemo(
    () => ({
      formattingShown: view?.formattingShown ?? true,
      recentEmoji: view?.recentEmoji ?? [],
      setFormattingShown: (shown) => void act(() => window.zeke.setFormattingShown(shown)),
      rememberEmoji: (emoji) => void act(() => window.zeke.rememberEmoji(emoji)),
    }),
    [view, act],
  );
}
