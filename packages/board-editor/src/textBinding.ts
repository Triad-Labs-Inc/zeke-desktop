import { writeWhiteboardText } from "@zeke/doc-format/whiteboardEditing";
import type * as Y from "yjs";

type Delta = ReadonlyArray<{
  readonly insert?: unknown;
  readonly delete?: number | undefined;
  readonly retain?: number | undefined;
}>;

/**
 * Where the offset `index` of a text is once `delta` changed it. Text put
 * in right at `index` goes after it, so a caret stays by the words its
 * owner is typing.
 */
export const offsetAfter = (index: number, delta: Delta): number => {
  /** How far into the old text the walk is, and how much longer the new one is so far. */
  let old = 0;
  let shift = 0;
  for (const part of delta) {
    if (old >= index) break;
    if (part.retain !== undefined) old += part.retain;
    else if (typeof part.insert === "string") shift += part.insert.length;
    else if (part.delete !== undefined) {
      shift -= Math.min(part.delete, index - old);
      old += part.delete;
    }
  }
  return index + shift;
};

export interface TextBindingOptions {
  readonly field: HTMLTextAreaElement;
  readonly text: Y.Text;
  /** Runs a write to the text as this person's edit (`BoardEdits.type`). */
  readonly edit: (write: (text: Y.Text, origin: unknown) => void) => void;
  /** Whether the text may grow (`BoardEdits.allowsTextLength`). */
  readonly allowsLength: (length: number, current: number) => boolean;
  /** The text field shows something else now. */
  readonly onChange: () => void;
}

/**
 * Keeps a text field and an item's text the same, both ways. What is typed
 * is written as the smallest change, and what others write is put in
 * around the caret.
 *
 * While an input method composes (Japanese, an accent, dictation) the
 * field is the input method's: changing it would end the composition. So
 * nothing is written and others' edits wait. When it ends, what was
 * composed goes in where its place is by then.
 */
export class TextBinding {
  readonly #options: TextBindingOptions;
  /** The text the field showed when it and the document last agreed. */
  #agreed: string;
  #composing = false;
  /** While composing: for each unit of `#agreed`, where it is now, or -1 once someone deleted it. */
  #places: Array<number> | null = null;
  #writing = false;

  constructor(options: TextBindingOptions) {
    this.#options = options;
    this.#agreed = options.text.toJSON();
    const { field, text } = options;
    field.value = this.#agreed;
    text.observe(this.#onText);
    field.addEventListener("input", this.#onInput);
    field.addEventListener("compositionstart", this.#onCompositionStart);
    field.addEventListener("compositionend", this.#onCompositionEnd);
  }

  get isComposing(): boolean {
    return this.#composing;
  }

  /** Lets the field go. A composition still open is written first; `edit` ignores it when the item is gone. */
  destroy(): void {
    const { field, text } = this.#options;
    if (this.#composing) this.#compose();
    text.unobserve(this.#onText);
    field.removeEventListener("input", this.#onInput);
    field.removeEventListener("compositionstart", this.#onCompositionStart);
    field.removeEventListener("compositionend", this.#onCompositionEnd);
  }

  readonly #onInput = () => {
    const { onChange } = this.#options;
    if (!this.#composing) this.#write();
    onChange();
  };

  readonly #onCompositionStart = () => {
    this.#composing = true;
    this.#places = null;
  };

  readonly #onCompositionEnd = () => {
    this.#compose();
    this.#options.onChange();
  };

  #write() {
    const { field, text, edit, allowsLength } = this.#options;
    const next = field.value;
    if (next.length > this.#agreed.length && !allowsLength(next.length, this.#agreed.length)) {
      // As far from the end as it is now: after what the refused text would have replaced.
      const caret = Math.max(0, this.#agreed.length - (next.length - field.selectionEnd));
      this.#show(this.#agreed, caret, caret);
      return;
    }
    this.#ownEdit(() => edit((target, origin) => writeWhiteboardText(target, next, origin)));
    this.#agreed = text.toJSON();
    if (this.#agreed !== next) this.#show(this.#agreed, field.selectionStart, field.selectionEnd);
  }

  #ownEdit(run: () => void) {
    this.#writing = true;
    try {
      run();
    } finally {
      this.#writing = false;
    }
  }

  /** Writes what was composed into the text as it is by now. */
  #compose() {
    this.#composing = false;
    const places = this.#places;
    this.#places = null;
    if (places === null) {
      this.#write();
      return;
    }
    const { field, text, edit, allowsLength } = this.#options;
    const before = this.#agreed;
    const after = field.value;
    const { start, end } = sameEnds(before, after);
    const current = text.toJSON();
    // After the last unit before it that is still there, or else before the first one after it.
    const previous = places.slice(0, start).findLast(isKept);
    const following = places.slice(start).find(isKept);
    const insertAt = previous !== undefined ? previous + 1 : (following ?? 0);
    const replaced = new Set(places.slice(start, before.length - end).filter(isKept));
    const composed = after.slice(start, after.length - end);
    let next = "";
    let caret = 0;
    for (let index = 0; index <= current.length; index += 1) {
      if (index === insertAt) {
        next += composed;
        caret = next.length;
      }
      if (index < current.length && !replaced.has(index)) next += current[index]!;
    }
    if (next.length <= current.length || allowsLength(next.length, current.length)) {
      this.#ownEdit(() => edit((target, origin) => writeWhiteboardText(target, next, origin)));
    } else {
      caret = insertAt;
    }
    this.#agreed = text.toJSON();
    this.#show(this.#agreed, caret, caret);
  }

  readonly #onText = (event: Y.YTextEvent) => {
    if (this.#writing) return;
    const { field, text, onChange } = this.#options;
    const { delta } = event;
    if (this.#composing) {
      this.#places ??= Array.from({ length: this.#agreed.length }, (_, index) => index);
      this.#places = this.#places.map((place) =>
        place === -1 || isDeleted(place, delta) ? -1 : offsetOf(place, delta),
      );
      return;
    }
    this.#agreed = text.toJSON();
    this.#show(
      this.#agreed,
      offsetAfter(field.selectionStart, delta),
      offsetAfter(field.selectionEnd, delta),
    );
    onChange();
  };

  #show(value: string, start: number, end: number) {
    const { field } = this.#options;
    const direction = field.selectionDirection;
    if (field.value !== value) field.value = value;
    field.setSelectionRange(start, end, direction);
  }
}

/** Whether a cut before the unit at `index` would part the two halves of a character. */
const splits = (index: number, text: string) => {
  const code = text.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff;
};

/** How many units two texts share at their start and at their end, never half a character. */
const sameEnds = (
  before: string,
  after: string,
): { readonly start: number; readonly end: number } => {
  const shorter = Math.min(before.length, after.length);
  let start = 0;
  while (start < shorter && before[start] === after[start]) start += 1;
  let end = 0;
  while (
    end < shorter - start &&
    before[before.length - 1 - end] === after[after.length - 1 - end]
  ) {
    end += 1;
  }
  if (start > 0 && (splits(start, before) || splits(start, after))) start -= 1;
  if (end > 0 && (splits(before.length - end, before) || splits(after.length - end, after))) {
    end -= 1;
  }
  return { start, end };
};

/** Whether a unit of the old text is still there. */
const isKept = (place: number) => place !== -1;

/** Whether `delta` deletes the unit at `index`. */
const isDeleted = (index: number, delta: Delta): boolean => {
  let old = 0;
  for (const part of delta) {
    if (part.retain !== undefined) old += part.retain;
    else if (part.delete !== undefined) {
      if (index >= old && index < old + part.delete) return true;
      old += part.delete;
    }
    if (old > index) return false;
  }
  return false;
};

/** Where the unit at `index` is after `delta`: unlike a caret there, it moves with text put in before it. */
const offsetOf = (index: number, delta: Delta): number => offsetAfter(index + 1, delta) - 1;
