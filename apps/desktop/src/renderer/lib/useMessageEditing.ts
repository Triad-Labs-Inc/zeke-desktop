import { useLayoutEffect, useMemo, useRef, useState } from "react";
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
 * - A save the main process did not take (its call answers `false`, or
 *   fails) puts what was typed back, as a send does: the box opens again
 *   with it as its draft and says it was not saved ({@link notSaved}).
 *   When the person has opened another box in the list meanwhile, the
 *   text waits as the message's draft instead, and the message's row says
 *   it was not saved, with Edit, which opens the box on it.
 */
export interface MessageEditing {
  /** The message whose edit box is open, or `null`. */
  readonly editingId: string | null;
  /**
   * The messages whose last save the main process did not take, until
   * their box closes again (saved or cancelled).
   */
  readonly notSaved: ReadonlySet<string>;
  readonly start: (messageId: string) => void;
  readonly close: () => void;
  /**
   * Closes the box, shows `edit` as just saved and runs `call`, the save,
   * which says whether the main process took it (its answer's view names
   * the edit). One it did not take stops showing at once, and `typed`,
   * what the box held, comes back.
   */
  readonly save: (edit: JustSavedEdit, call: () => Promise<boolean>, typed: TypedDraft) => void;
  /**
   * Whether the box of `messageId`, opening, takes the focus: always when
   * the person opened it; opened again by a refused save, only if the
   * focus was then nowhere or on the message's own row (where the box put
   * it back when it closed), never if the person was writing elsewhere.
   * Answers once for a box opened again.
   */
  readonly takesFocusOnOpen: (messageId: string) => boolean;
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

/** What an edit box held: its text, names and all, and who was picked in it. */
export interface TypedDraft {
  readonly text: string;
  readonly picked: ReadonlyArray<NamedPerson>;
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
  const [open, setOpen] = useState<OpenBox>({ placeKey, messageId: null, notSaved: noneNotSaved });
  const [saved, setSaved] = useState<{
    placeKey: string;
    edits: ReadonlyMap<string, JustSavedEdit>;
  }>({ placeKey, edits: nothingSaved });
  const opener = useRef<Element | null>(null);
  const openBox = useRef<HTMLElement | null>(null);
  // The edits just saved whose save has answered. By identity, so a later
  // save of the same message is not taken for the earlier one.
  const answered = useRef(new WeakSet<JustSavedEdit>());
  // What is on screen now, for a save that answers later.
  const shown = useRef({ placeKey, editingId: null as string | null });
  // The box a refused save opened again, until the box reads it.
  const reopened = useRef<{ messageId: string; takesFocus: boolean } | null>(null);
  const editing = useMemo(() => {
    const forget = (isOver: (edit: JustSavedEdit) => boolean) =>
      setSaved((current) => {
        if (current.placeKey !== placeKey) {
          return current;
        }
        const edits = new Map([...current.edits].filter(([, edit]) => !isOver(edit)));
        return edits.size === current.edits.size ? current : { placeKey, edits };
      });
    /** The box closes, on a message no longer waiting to be saved again. */
    const closeOn = (messageId: string | null) =>
      setOpen((current) => ({
        placeKey,
        messageId: null,
        notSaved:
          current.placeKey === placeKey ? without(current.notSaved, messageId) : noneNotSaved,
      }));
    const drafts = draftsInMemory();
    /**
     * The main process did not take the save of `edit`: back to the box
     * with what was typed, unless the person has opened another box in
     * this list meanwhile; then it waits as that message's draft.
     */
    const refused = (edit: JustSavedEdit, typed: TypedDraft) => {
      forget((other) => other === edit);
      if (shown.current.placeKey !== placeKey) {
        // The person switched place while it was out: the text goes with
        // the place, as every edit draft does on a channel change (the
        // drafts live in this place's memo), and the message keeps its
        // saved text.
        return;
      }
      const openNow = shown.current.editingId;
      if (openNow !== edit.messageId) {
        drafts.setDraft(edit.messageId, typed.text);
        drafts.setPicked(edit.messageId, typed.picked);
      }
      if (openNow === null) {
        const active = document.activeElement;
        opener.current = active;
        const onOwnRow =
          active?.closest("[data-message-id]")?.getAttribute("data-message-id") === edit.messageId;
        reopened.current = {
          messageId: edit.messageId,
          takesFocus: active === null || active === document.body || onOwnRow,
        };
      }
      setOpen((current) =>
        current.placeKey !== placeKey
          ? current
          : {
              placeKey,
              messageId: current.messageId ?? edit.messageId,
              notSaved: new Set(current.notSaved).add(edit.messageId),
            },
      );
    };
    return {
      drafts,
      start: (messageId: string) => {
        opener.current = document.activeElement;
        setOpen((current) => ({
          placeKey,
          messageId,
          notSaved: current.placeKey === placeKey ? current.notSaved : noneNotSaved,
        }));
      },
      close: () => closeOn(shown.current.editingId),
      save: (edit: JustSavedEdit, call: () => Promise<boolean>, typed: TypedDraft) => {
        closeOn(edit.messageId);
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
              refused(edit, typed);
            }
          },
          () => refused(edit, typed),
        );
      },
      takesFocusOnOpen: (messageId: string) => {
        const again = reopened.current;
        if (again?.messageId !== messageId) {
          return true;
        }
        reopened.current = null;
        return again.takesFocus;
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
  const notSaved = open.placeKey === placeKey ? open.notSaved : noneNotSaved;
  const justSaved = saved.placeKey === placeKey ? saved.edits : nothingSaved;
  useLayoutEffect(() => {
    shown.current = { placeKey, editingId };
  }, [placeKey, editingId]);
  return useMemo(
    () => ({ ...editing, editingId, notSaved, justSaved }),
    [editing, editingId, notSaved, justSaved],
  );
}

/** The open box of a place, and the messages whose save it did not take. */
interface OpenBox {
  readonly placeKey: string;
  readonly messageId: string | null;
  readonly notSaved: ReadonlySet<string>;
}

const noneNotSaved: ReadonlySet<string> = new Set();

const without = (ids: ReadonlySet<string>, id: string | null): ReadonlySet<string> => {
  if (id === null || !ids.has(id)) {
    return ids;
  }
  const rest = new Set(ids);
  rest.delete(id);
  return rest;
};
