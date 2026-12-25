import { type ClipboardEvent, type KeyboardEvent, type RefObject, useEffect } from "react";
import {
  arrowOverChip,
  type BoxSelection,
  caretOutOfChip,
  chipToSelect,
  copiedMentions,
  mentionsClipboardType,
  pastedMentions,
  selectedChipOf,
} from "./mentionChips.ts";
import { type ComposerChip, type NamedPerson, withPickAt } from "./mentions.ts";
import { insertText } from "./textFormatting.ts";
import type { TextEdits } from "./useTextEdits.ts";

/** What the message box hands its chips' behaviour. */
export interface ComposerChipsInput {
  readonly textarea: RefObject<HTMLTextAreaElement | null>;
  readonly edits: TextEdits;
  /** The chips the box shows now (`draftMentionsOf`), none while it shows another text. */
  readonly chips: ReadonlyArray<ComposerChip>;
  /** Whom the box may mention (the picker's people): the only chips a paste may bring. */
  readonly candidates: ReadonlyArray<NamedPerson>;
  /** The draft's picks now, and a way to replace them. */
  readonly pickedOf: () => ReadonlyArray<NamedPerson>;
  readonly setPicked: (picked: ReadonlyArray<NamedPerson>) => void;
  /** How the box puts a pick among its others (`withPickAt` unless it has a way of its own). */
  readonly pickAt?: typeof withPickAt;
  /** Whether an input method composes (the box's own flag, beside the event's). */
  readonly isComposing: () => boolean;
  /** Whether the mention picker is open: its keys are its own. */
  readonly isPickerOpen: () => boolean;
}

/** The chips' handlers for the text area, and the chip the selection holds. */
export interface ComposerChipsControls {
  /** The chip the selection holds exactly, which the chips' layer draws selected. */
  readonly selectedChip: ComposerChip | undefined;
  /** First in the text area's key handler: says whether it took the key (then prevented). */
  readonly onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  readonly onCopy: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  readonly onCut: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  /** After the box's files had the paste: does nothing to a paste already taken. */
  readonly onPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
}

/**
 * The mention chips' behaviour in the message box (the rules are
 * `lib/mentionChips.ts`; `composer-chips.tsx` draws them):
 *
 * - A caret that lands inside a chip (a click, Up or Down arrow) goes to
 *   its nearer edge: to the caret a chip is one character.
 * - The arrows step over a chip, and with Shift extend over it whole;
 *   Backspace just after it (Delete just before it) selects it, so the
 *   next press, the text area's own, deletes it whole. With a modifier (a
 *   word or a line at a time), while an input method composes, or while
 *   the picker is open, the text area or the picker has the key.
 * - Copy and cut write, beside the plain text, the chips the selection
 *   holds whole (`mentionsClipboardType`); a cut then deletes through
 *   `useTextEdits`, so undo brings it back. With no chip the text area
 *   copies as always.
 * - A paste that carries chips puts its text in through `useTextEdits`
 *   (one step of undo) and picks each chip's person where their name now
 *   is (`withPickAt`), as the picker would, only for the people the box may
 *   mention (`pastedMentions`), and only when the text went in.
 */
export function useComposerChips(input: ComposerChipsInput): ComposerChipsControls {
  const { textarea, edits, chips, isComposing } = input;
  const selectedChip = selectedChipOf(chips, edits.selection);
  const { start, end } = edits.selection;
  const caretTo = start === end ? caretOutOfChip(chips, start) : undefined;
  useEffect(() => {
    const element = textarea.current;
    if (
      caretTo === undefined ||
      element === null ||
      isComposing() ||
      document.activeElement !== element ||
      element.selectionStart !== element.selectionEnd
    ) {
      return;
    }
    element.setSelectionRange(caretTo, caretTo);
  }, [caretTo, textarea, isComposing]);

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const element = textarea.current;
    // An input method's keydown is marked composing, or key code 229 in older Chromium.
    const composing = isComposing() || event.nativeEvent.isComposing || event.keyCode === 229;
    if (
      chips.length === 0 ||
      element === null ||
      composing ||
      input.isPickerOpen() ||
      event.altKey ||
      event.metaKey ||
      event.ctrlKey
    ) {
      return false;
    }
    const selection: BoxSelection = {
      start: element.selectionStart,
      end: element.selectionEnd,
      direction: element.selectionDirection,
    };
    let next: BoxSelection | undefined;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      next = arrowOverChip(
        chips,
        selection,
        event.key === "ArrowLeft" ? "left" : "right",
        event.shiftKey,
      );
    } else if ((event.key === "Backspace" || event.key === "Delete") && !event.shiftKey) {
      const chip = chipToSelect(chips, selection, event.key);
      next = chip === undefined ? undefined : { ...chip, direction: "none" };
    }
    if (next === undefined) {
      return false;
    }
    event.preventDefault();
    element.setSelectionRange(next.start, next.end, next.direction);
    return true;
  };

  const copy = (event: ClipboardEvent<HTMLTextAreaElement>, mode: "copy" | "cut") => {
    const element = textarea.current;
    if (element === null) {
      return;
    }
    const { selectionStart, selectionEnd, value } = element;
    const data = copiedMentions(value, selectionStart, selectionEnd, chips);
    if (data === undefined) {
      return;
    }
    event.preventDefault();
    event.clipboardData.setData("text/plain", value.slice(selectionStart, selectionEnd));
    event.clipboardData.setData(mentionsClipboardType, data);
    if (mode === "cut") {
      edits.apply(
        {
          text: value.slice(0, selectionStart) + value.slice(selectionEnd),
          selectionStart,
          selectionEnd: selectionStart,
        },
        { start: selectionStart, end: selectionEnd },
      );
    }
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    // Most pastes carry no chip: nothing more to read.
    if (
      event.isDefaultPrevented() ||
      !Array.from(event.clipboardData.types).includes(mentionsClipboardType)
    ) {
      return;
    }
    const plain = event.clipboardData.getData("text/plain");
    const pasted = pastedMentions(
      event.clipboardData.getData(mentionsClipboardType),
      plain,
      input.candidates,
    );
    const current = edits.current();
    if (pasted.length === 0 || current === undefined) {
      return;
    }
    event.preventDefault();
    const next = insertText(current, plain);
    if (!edits.apply(next, { start: current.selectionStart, end: current.selectionEnd })) {
      return;
    }
    const { pickAt = withPickAt } = input;
    let picks = input.pickedOf();
    for (const chip of pasted) {
      picks = pickAt(next.text, current.selectionStart + chip.start, picks, chip.person);
    }
    input.setPicked(picks);
  };

  return {
    selectedChip,
    onKeyDown,
    onCopy: (event) => copy(event, "copy"),
    onCut: (event) => copy(event, "cut"),
    onPaste,
  };
}
