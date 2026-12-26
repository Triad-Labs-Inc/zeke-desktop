/**
 * Whether the reader saved a message for later, told to every open
 * conversation and thread at once. A save takes no `change` (the server
 * stamps nothing), so the change catch-up never brings it: whoever saves
 * or unsaves (the message's sheet, a pinned card, the Saved list) publishes the new
 * state here, and each open screen that holds the message shows it.
 */

export interface SavedMark {
  readonly channelId: string;
  readonly messageId: string;
  readonly isSaved: boolean;
}

export const createSavedMarks = () => {
  const listeners = new Set<(mark: SavedMark) => void>();
  return {
    publish: (mark: SavedMark) => {
      for (const listener of listeners) {
        listener(mark);
      }
    },
    subscribe: (listener: (mark: SavedMark) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
};

export type SavedMarks = ReturnType<typeof createSavedMarks>;
