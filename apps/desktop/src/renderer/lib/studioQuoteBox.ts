import { createStore } from "zustand/vanilla";

/**
 * What the conversation and Studio's message box tell each other of quotes: the box what it
 * holds, so each passage stays tinted where it was said, and the conversation what to add or
 * take out. Both are only there while the box is.
 */

/** A passage of one reply. */
export interface StudioPassage {
  readonly messageId: string;
  readonly text: string;
  /** Where it starts in the reply's text, to tell it from the same words elsewhere. */
  readonly at: number;
}

export interface StudioBoxQuote {
  readonly id: string;
  readonly text: string;
  /** `null` once the draft was read again, as after a restart: then only its words say where. */
  readonly source: StudioPassage | null;
}

export interface StudioQuoteBox {
  readonly quotes: ReadonlyArray<StudioBoxQuote>;
  readonly add: ((passage: StudioPassage) => void) | null;
  readonly remove: ((id: string) => void) | null;
}

const none: StudioQuoteBox = { quotes: [], add: null, remove: null };

export const studioQuoteBox = createStore<StudioQuoteBox>(() => none);

export const clearStudioQuoteBox = (): void => studioQuoteBox.setState(none, true);
