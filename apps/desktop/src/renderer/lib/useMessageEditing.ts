import { useMemo, useRef, useState } from "react";
import type { NamedPerson } from "./mentions.ts";
import type { JustSavedEdit } from "./messageEdits.ts";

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
 * - {@link save} closes the box and, in the same render, shows the text
 *   saved ({@link justSaved}) until a view of the main process takes
 *   over ({@link viewArrived}): the box never gives way to the old text
 *   for a frame. Another place forgets it too.
 */
export interface MessageEditing {
  /** The message whose edit box is open, or `null`. */
  readonly editingId: string | null;
  readonly start: (messageId: string) => void;
  readonly close: () => void;
  /**
   * Closes the box, shows `edit` as just saved and runs `call`, the save,
   * which says whether the main process took it (its answer's view names
   * the edit). One it did not take stops showing at once.
   */
  readonly save: (edit: JustSavedEdit, call: () => Promise<boolean>) => void;
  /**
   * For each view of the main process the list draws: forgets the edits
   * just saved that the view now speaks for. That is one the view shows
   * itself (`isShownByView`), and any whose save has answered: the answer
   * is not the moment to forget, since the view that holds the edit can
   * reach the window a frame after it, but every view after the answer is
   * at least as new as it.
   */
  readonly viewArrived: (isShownByView: (edit: JustSavedEdit) => boolean) => void;
  /** The edits saved here that no view speaks for yet, by message id. */
  readonly justSaved: ReadonlyMap<string, JustSavedEdit>;
  readonly drafts: DraftStore;
  readonly opener: () => Element | null;
  /** The open edit box tells where it is, for {@link focusOpenBox}; call the answer when it goes. */
  readonly boxMounted: (box: HTMLElement) => () => void;
  /**
   * Gives the focus to the open edit box's text, if one is open: the Up
   * arrow of a message box whose list already has one. Says whether it did.
   */
  readonly focusOpenBox: () => boolean;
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

const nothingSaved: ReadonlyMap<string, JustSavedEdit> = new Map();

/**
 * The edit box of a list (see {@link MessageEditing}), for the place
 * `placeKey` names (the channel on screen); a new place starts with no box,
 * no drafts and nothing just saved. `start`, `close` and `save` keep their
 * identity while the place does, so the memoised rows do not render again
 * because of them.
 */
export function useMessageEditing(placeKey: string): MessageEditing {
  const [open, setOpen] = useState<{ placeKey: string; messageId: string | null }>({
    placeKey,
    messageId: null,
  });
  const [saved, setSaved] = useState<{
    placeKey: string;
    edits: ReadonlyMap<string, JustSavedEdit>;
  }>({ placeKey, edits: nothingSaved });
  const opener = useRef<Element | null>(null);
  const openBox = useRef<HTMLElement | null>(null);
  // The edits just saved whose save has answered. By identity, so a later
  // save of the same message is not taken for the earlier one.
  const answered = useRef(new WeakSet<JustSavedEdit>());
  const editing = useMemo(() => {
    const forget = (isOver: (edit: JustSavedEdit) => boolean) =>
      setSaved((current) => {
        if (current.placeKey !== placeKey) {
          return current;
        }
        const edits = new Map([...current.edits].filter(([, edit]) => !isOver(edit)));
        return edits.size === current.edits.size ? current : { placeKey, edits };
      });
    return {
      drafts: draftsInMemory(),
      start: (messageId: string) => {
        opener.current = document.activeElement;
        setOpen({ placeKey, messageId });
      },
      close: () => setOpen({ placeKey, messageId: null }),
      save: (edit: JustSavedEdit, call: () => Promise<boolean>) => {
        setOpen({ placeKey, messageId: null });
        setSaved((current) => ({
          placeKey,
          edits: new Map(current.placeKey === placeKey ? current.edits : []).set(
            edit.messageId,
            edit,
          ),
        }));
        void call().then(
          (taken) => {
            if (taken) {
              answered.current.add(edit);
            } else {
              forget((other) => other === edit);
            }
          },
          () => forget((other) => other === edit),
        );
      },
      viewArrived: (isShownByView: (edit: JustSavedEdit) => boolean) =>
        forget((edit) => answered.current.has(edit) || isShownByView(edit)),
      opener: () => opener.current,
      boxMounted: (box: HTMLElement) => {
        openBox.current = box;
        return () => {
          if (openBox.current === box) {
            openBox.current = null;
          }
        };
      },
      focusOpenBox: () => {
        const text = openBox.current?.isConnected
          ? openBox.current.querySelector("textarea")
          : null;
        if (text == null) {
          return false;
        }
        text.focus({ preventScroll: true });
        openBox.current?.scrollIntoView({ block: "nearest" });
        return true;
      },
    };
  }, [placeKey]);
  const editingId = open.placeKey === placeKey ? open.messageId : null;
  const justSaved = saved.placeKey === placeKey ? saved.edits : nothingSaved;
  return useMemo(() => ({ ...editing, editingId, justSaved }), [editing, editingId, justSaved]);
}
