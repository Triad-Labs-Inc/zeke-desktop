import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { replacementOf, type TextSelection } from "./textFormatting.ts";

/** The parts of a text area's state the formatting row reads. */
export interface TextEdits {
  /** The selection as last seen, for the row's pressed buttons. */
  readonly selection: { readonly start: number; readonly end: number };
  /** The text area's text and selection now. */
  readonly current: () => TextSelection | undefined;
  /**
   * Puts `next` (the text and selection an edit of `lib/textFormatting.ts`
   * returned) in the text area, as one step of the browser's undo where
   * the browser allows it. Says whether it did: nothing is applied to a
   * read-only box or during an input method's composition.
   *
   * `replaced` is the stretch of the text now that a paste or a cut takes the place of. Without
   * it the texts alone say what changed, and of a name written twice that can be the other one.
   */
  readonly apply: (
    next: TextSelection,
    replaced?: { readonly start: number; readonly end: number },
  ) => boolean;
}

/**
 * Edits of the message box's text from its formatting row, shortcuts and
 * emoji picker.
 *
 * The text area is controlled by React, and setting its value from code
 * empties the browser's undo history. So an edit selects the stretch
 * that changes (`replacementOf`) and has the browser insert the new text
 * there (`document.execCommand("insertText")`, the one way a page can add
 * a step to a text field's own undo; deprecated, but kept by every
 * browser for this): the browser fires its `input` event, React's
 * `onChange` hands the new text to the box, and Cmd+Z undoes the edit as
 * it would a paste. Where the command does nothing (jsdom, or a browser
 * that dropped it), `setText` puts the text in and undo starts afresh.
 * The new selection is set at once, and again after React's next render,
 * which can move the caret to the end when it writes the value. Nothing
 * is applied while an input method composes (`isComposing`).
 */
export function useTextEdits(
  textarea: RefObject<HTMLTextAreaElement | null>,
  /** `caret` is where the change ends in `text`. */
  setText: (text: string, caret: number) => void,
  isComposing: () => boolean,
): TextEdits {
  const [selection, setSelection] = useState({ start: 0, end: 0 });
  const pendingSelection = useRef<{ start: number; end: number } | null>(null);

  useLayoutEffect(() => {
    const element = textarea.current;
    const pending = pendingSelection.current;
    if (element === null || pending === null) {
      return;
    }
    pendingSelection.current = null;
    element.setSelectionRange(pending.start, pending.end);
  });

  const noteSelection = useCallback(() => {
    const element = textarea.current;
    if (element === null) {
      return;
    }
    const { selectionStart, selectionEnd } = element;
    setSelection((known) =>
      known.start === selectionStart && known.end === selectionEnd
        ? known
        : { start: selectionStart, end: selectionEnd },
    );
  }, [textarea]);

  // The selection moves with typing, the arrow keys, the mouse and code;
  // the text area tells each through one of these events.
  useEffect(() => {
    const element = textarea.current;
    if (element === null) {
      return undefined;
    }
    const onDocumentSelection = () => {
      if (document.activeElement === element) {
        noteSelection();
      }
    };
    const events = ["select", "selectionchange", "input", "keyup", "mouseup", "focus"] as const;
    for (const name of events) {
      element.addEventListener(name, noteSelection);
    }
    document.addEventListener("selectionchange", onDocumentSelection);
    return () => {
      for (const name of events) {
        element.removeEventListener(name, noteSelection);
      }
      document.removeEventListener("selectionchange", onDocumentSelection);
    };
  }, [textarea, noteSelection]);

  const current = () => {
    const element = textarea.current;
    if (element === null) {
      return undefined;
    }
    return {
      text: element.value,
      selectionStart: element.selectionStart,
      selectionEnd: element.selectionEnd,
    };
  };

  const apply: TextEdits["apply"] = (next, replaced) => {
    const element = textarea.current;
    // During an input method's composition the text area's text is the
    // input method's: an edit then would mix with what it confirms.
    if (element === null || element.readOnly || isComposing()) {
      return false;
    }
    const { start, end, inserted } =
      replaced === undefined
        ? replacementOf(element.value, next.text)
        : {
            ...replaced,
            inserted: next.text.slice(
              replaced.start,
              next.text.length - (element.value.length - replaced.end),
            ),
          };
    element.focus();
    if (start !== end || inserted !== "") {
      element.setSelectionRange(start, end);
      const canCommand = typeof document.execCommand === "function";
      const done =
        canCommand &&
        (inserted === ""
          ? document.execCommand("delete")
          : document.execCommand("insertText", false, inserted));
      if (!done || element.value !== next.text) {
        setText(next.text, start + inserted.length);
      }
    }
    element.setSelectionRange(next.selectionStart, next.selectionEnd);
    pendingSelection.current = { start: next.selectionStart, end: next.selectionEnd };
    setSelection({ start: next.selectionStart, end: next.selectionEnd });
    return true;
  };

  return { selection, current, apply };
}
