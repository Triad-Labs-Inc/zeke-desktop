import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MentionPickerOpener } from "../components/mention-picker.tsx";
import {
  clearStudioQuoteBox,
  type StudioBoxQuote,
  type StudioPassage,
  studioQuoteBox,
} from "./studioQuoteBox.ts";
import { placeOutsideCode, studioDraftOfParts, studioMessageParts } from "./studioQuoteParts.ts";

/** One text area of the message box, as the rest of the box needs it. */
export interface StudioDraftField {
  readonly textarea: RefObject<HTMLTextAreaElement | null>;
  readonly menu: MentionPickerOpener;
  /** The draft before and after the caret in it. */
  readonly draftAround: () => readonly [string, string];
}

export interface StudioBoxPart {
  readonly id: string;
  readonly kind: "text" | "quote";
  readonly text: string;
  readonly source: StudioPassage | null;
}

interface Kept {
  readonly draftKey: string;
  /** The draft the parts were made from, or last wrote. */
  readonly draft: string;
  readonly parts: ReadonlyArray<StudioBoxPart>;
  /** The text area that last had the focus. */
  readonly activeId: string;
}

let made = 0;
const newId = () => `part-${(made += 1)}`;

/**
 * The parts of a draft that somebody else wrote: another thread's, one put back after a failure,
 * or none once it was sent. The text area in use becomes the last one, so it keeps the focus.
 */
const readParts = (draftKey: string, draft: string, before: Kept | null): Kept => {
  const read = studioMessageParts(draft);
  const isHere = before?.parts.some(({ id, kind }) => id === before.activeId && kind === "text");
  const lastId = before !== null && isHere === true ? before.activeId : newId();
  const sources = before?.draftKey === draftKey ? before.parts : [];
  return {
    draftKey,
    draft,
    activeId: lastId,
    parts: read.map(({ kind, text }, index) => ({
      id: index === read.length - 1 ? lastId : newId(),
      kind,
      text,
      source: sources.find((part) => part.kind === kind && part.text === text)?.source ?? null,
    })),
  };
};

/**
 * Studio's message box as text areas with quotes between them. The parts are kept beside the draft
 * they write and read from it only when it is another: a `>` typed by hand stays text.
 */
export const useStudioQuoteParts = ({
  draftKey,
  draft,
  setDraft,
}: {
  readonly draftKey: string;
  readonly draft: string;
  readonly setDraft: (draft: string) => void;
}) => {
  const [kept, setKept] = useState(() => readParts(draftKey, draft, null));
  let now = kept;
  if (kept.draftKey !== draftKey || kept.draft !== draft) {
    now = readParts(draftKey, draft, kept);
    setKept(now);
  }
  const keptNow = useRef(now);
  useLayoutEffect(() => {
    keptNow.current = now;
  }, [now]);
  const fields = useRef(new Map<string, StudioDraftField>());
  /** Where the caret goes once the parts are drawn, counted from the end of the text. */
  const caretNext = useRef<{ readonly id: string; readonly fromEnd: number } | null>(null);

  const save = (parts: ReadonlyArray<StudioBoxPart>, activeId = keptNow.current.activeId) => {
    const next = studioDraftOfParts(parts);
    keptNow.current = { ...keptNow.current, draft: next, parts, activeId };
    setKept(keptNow.current);
    setDraft(next);
  };

  const fieldNow = (): StudioDraftField | undefined => {
    const { activeId, parts } = keptNow.current;
    return fields.current.get(activeId) ?? fields.current.get(parts.at(-1)?.id ?? "");
  };

  const focusPart = (id: string, fromEnd: number) => {
    const textarea = fields.current.get(id)?.textarea.current;
    if (textarea === null || textarea === undefined) return;
    const caret = Math.max(0, textarea.value.length - fromEnd);
    textarea.focus();
    textarea.setSelectionRange(caret, caret);
  };

  /** Puts a passage where the caret is, and the caret under it. */
  const add = (source: StudioPassage) => {
    const { parts, activeId } = keptNow.current;
    const at = Math.max(
      parts.findIndex(({ id }) => id === activeId),
      0,
    );
    const part = parts[at];
    const field = part === undefined ? undefined : fields.current.get(part.id);
    if (part === undefined || field === undefined) return;
    const around = field.draftAround();
    const whole = around.join("");
    const place = placeOutsideCode(whole, around[0].length);
    const [before, after] = [whole.slice(0, place), whole.slice(place)];
    const under: StudioBoxPart = {
      id: newId(),
      kind: "text",
      text: after.replace(/^\s*\n/u, ""),
      source: null,
    };
    caretNext.current = { id: under.id, fromEnd: Number.POSITIVE_INFINITY };
    save(
      [
        ...parts.slice(0, at),
        { ...part, text: before.trim() === "" ? "" : before.replace(/\n\s*$/u, "") },
        { id: newId(), kind: "quote", text: source.text, source },
        under,
        ...parts.slice(at + 1),
      ],
      under.id,
    );
  };

  /** Takes a quote out, and joins what was written around it. */
  const remove = (id: string) => {
    const { parts } = keptNow.current;
    const at = parts.findIndex((part) => part.id === id);
    const [above, below] = [parts[at - 1], parts[at + 1]];
    if (above === undefined || below === undefined) return;
    const isBroken = above.text !== "" && below.text !== "";
    caretNext.current = {
      id: above.id,
      fromEnd: fields.current.get(below.id)?.textarea.current?.value.length ?? 0,
    };
    save(
      [
        ...parts.slice(0, at - 1),
        { ...above, text: `${above.text}${isBroken ? "\n" : ""}${below.text}` },
        ...parts.slice(at + 2),
      ],
      above.id,
    );
  };

  useLayoutEffect(() => {
    const caret = caretNext.current;
    if (caret === null) return;
    caretNext.current = null;
    focusPart(caret.id, caret.fromEnd);
  });

  const calls = useRef({ add, remove });
  useLayoutEffect(() => {
    calls.current = { add, remove };
  });
  /** The quotes the reply was last told of: typing between them is no news to it. */
  const told = useRef<string | null>(null);
  useEffect(() => {
    const quotes = now.parts.flatMap(({ id, kind, text, source }): ReadonlyArray<StudioBoxQuote> =>
      kind === "quote" ? [{ id, text, source }] : [],
    );
    const key = quotes.map(({ id }) => id).join(" ");
    if (told.current === key) return;
    told.current = key;
    studioQuoteBox.setState({
      quotes,
      add: (passage) => calls.current.add(passage),
      remove: (id) => calls.current.remove(id),
    });
  }, [now]);
  useEffect(
    () => () => {
      told.current = null;
      clearStudioQuoteBox();
    },
    [],
  );

  return {
    parts: now.parts,
    remove,
    fieldNow,
    changeText: (id: string, text: string) =>
      save(keptNow.current.parts.map((part) => (part.id === id ? { ...part, text } : part))),
    /** Goes to the nearest text before or after a part. Answers whether there is one. */
    step: (id: string, by: -1 | 1): boolean => {
      const { parts } = keptNow.current;
      const at = parts.findIndex((part) => part.id === id);
      const text = (by === 1 ? parts.slice(at + 1) : parts.slice(0, at).toReversed()).find(
        ({ kind }) => kind === "text",
      );
      if (text === undefined) return false;
      focusPart(text.id, by === 1 ? Number.POSITIVE_INFINITY : 0);
      return true;
    },
    /** The quote right above a text. */
    quoteAbove: (id: string): string | undefined => {
      const { parts } = keptNow.current;
      return parts[parts.findIndex((part) => part.id === id) - 1]?.id;
    },
    focused: (id: string) => {
      if (keptNow.current.activeId === id) return;
      keptNow.current = { ...keptNow.current, activeId: id };
      setKept(keptNow.current);
    },
    /** Hands over a text area; answers with what takes it back. */
    register: (id: string, field: StudioDraftField) => {
      fields.current.set(id, field);
      return () => {
        if (fields.current.get(id) === field) fields.current.delete(id);
      };
    },
  };
};
