import { useMemo, useRef, useState } from "react";
import type { NamedPerson } from "./mentions.ts";

/**
 * What the text box keeps of a draft and the people picked in it, by key:
 * the message box's drafts (`MessagesController`) or an edit box's
 * ({@link MessageEditing.drafts}). Only the text box reads and writes it.
 */
export interface DraftStore {
  readonly draftOf: (key: string) => string;
  readonly setDraft: (key: string, text: string) => void;
  readonly pickedOf: (key: string) => ReadonlyArray<NamedPerson>;
  readonly setPicked: (key: string, picked: ReadonlyArray<NamedPerson>) => void;
}

/**
 * The edit box of one list of messages: the main list and the thread
 * panel each have their own. One box at a time per list.
 *
 * - {@link start} opens it on a message, in place of any other: the box
 *   that closes keeps what was typed in it as that message's draft when it
 *   differs from where it started, so starting a second edit asks nothing
 *   and loses nothing; one left unchanged keeps nothing.
 * - Its drafts are window state, kept only while the list's channel (or
 *   the panel's thread) stays on screen: another channel closes the box
 *   and forgets them, and the saved message stays as it was.
 * - {@link opener} is what had the focus when the box opened, for the
 *   focus to go back to once it closes.
 */
export interface MessageEditing {
  /** The message whose edit box is open, or `null`. */
  readonly editingId: string | null;
  readonly start: (messageId: string) => void;
  readonly close: () => void;
  readonly drafts: DraftStore;
  readonly opener: () => Element | null;
}

/** Drafts in memory, keyed by message id. */
function draftsInMemory(): DraftStore {
  const texts = new Map<string, string>();
  const picks = new Map<string, ReadonlyArray<NamedPerson>>();
  return {
    draftOf: (key) => texts.get(key) ?? "",
    setDraft: (key, text) => {
      if (text === "") {
        texts.delete(key);
        picks.delete(key);
      } else {
        texts.set(key, text);
      }
    },
    pickedOf: (key) => picks.get(key) ?? [],
    setPicked: (key, picked) => {
      if (picked.length === 0) {
        picks.delete(key);
      } else {
        picks.set(key, picked);
      }
    },
  };
}

/**
 * The edit box of a list (see {@link MessageEditing}), for the place
 * `placeKey` names (the channel on screen); a new place starts with no box
 * and no drafts. `start` and `close` keep their identity while the place
 * does, so the memoised rows do not render again because of them.
 */
export function useMessageEditing(placeKey: string): MessageEditing {
  const [open, setOpen] = useState<{ placeKey: string; messageId: string | null }>({
    placeKey,
    messageId: null,
  });
  const opener = useRef<Element | null>(null);
  const editing = useMemo(
    () => ({
      drafts: draftsInMemory(),
      start: (messageId: string) => {
        opener.current = document.activeElement;
        setOpen({ placeKey, messageId });
      },
      close: () => setOpen({ placeKey, messageId: null }),
      opener: () => opener.current,
    }),
    [placeKey],
  );
  const editingId = open.placeKey === placeKey ? open.messageId : null;
  return useMemo(() => ({ ...editing, editingId }), [editing, editingId]);
}
