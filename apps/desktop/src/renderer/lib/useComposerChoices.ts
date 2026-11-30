import { type ComposerChoicesViewEncoded, defaultQuickReactions } from "@zeke/shared";
import { createContext, useContext, useMemo } from "react";
import { useMainProcessView } from "./useMainProcessView.ts";

/**
 * The message box's choices on this computer, from the main process
 * (`src/main/composer`): whether the formatting row shows ("Aa"), and the
 * emoji used last, and the quick reactions of the bar over a message. The app shell asks once (`useComposerChoices`) and
 * hands them to every box through {@link ComposerChoicesContext}, so the
 * channel's box and a thread's box show the same row and change together.
 */
export interface ComposerChoices {
  /** Whether the formatting row shows; shown until the main process says otherwise. */
  readonly formattingShown: boolean;
  /** The emoji picked last, newest first. */
  readonly recentEmoji: ReadonlyArray<string>;
  /**
   * The bar's quick reactions, exactly three, the most used first. Only
   * the bar reads them (`RowBar`), which mounts on one row at a time, so
   * a change renders that row alone.
   */
  readonly quickReactions: ReadonlyArray<string>;
  /** Shows or hides the row on this computer. */
  readonly setFormattingShown: (shown: boolean) => void;
  /** Puts `emoji` first among the recently used. */
  readonly rememberEmoji: (emoji: string) => void;
  /** Counts a reaction the person added, for the quick reactions; never for one taken back. */
  readonly rememberReaction: (emoji: string) => void;
}

/** Before the app shell provides them (and in tests of a lone box): the row shown, nothing used. */
const notConnected: ComposerChoices = {
  formattingShown: true,
  recentEmoji: [],
  quickReactions: defaultQuickReactions,
  setFormattingShown: () => {},
  rememberEmoji: () => {},
  rememberReaction: () => {},
};

export const ComposerChoicesContext = createContext<ComposerChoices>(notConnected);

/** The choices the message box goes by (see {@link ComposerChoices}). */
export const useComposerChoicesContext = () => useContext(ComposerChoicesContext);

const getComposerChoices = () => window.zeke.getComposerChoices();
const onComposerChoicesChanged = (listener: (view: ComposerChoicesViewEncoded) => void) =>
  window.zeke.onComposerChoicesChanged(listener);

/** Asks the main process for the choices and follows them; for the app shell. */
export function useComposerChoices(): ComposerChoices {
  // The view has no notice: a choice the main process cannot write still
  // holds for the run, and is logged there.
  const { view, act } = useMainProcessView(
    "message box's choices",
    getComposerChoices,
    onComposerChoicesChanged,
  );
  return useMemo(
    () => ({
      formattingShown: view?.formattingShown ?? true,
      recentEmoji: view?.recentEmoji ?? [],
      quickReactions: view?.quickReactions ?? defaultQuickReactions,
      setFormattingShown: (shown) => void act(() => window.zeke.setFormattingShown(shown)),
      rememberEmoji: (emoji) => void act(() => window.zeke.rememberEmoji(emoji)),
      rememberReaction: (emoji) => void act(() => window.zeke.rememberReaction(emoji)),
    }),
    [view, act],
  );
}
