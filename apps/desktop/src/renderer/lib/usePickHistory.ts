import { type RefObject, useEffect, useRef } from "react";
import type { NamedPerson } from "./mentions.ts";
import {
  emptyPickHistory,
  isHistoryStep,
  type PickHistory,
  recalledPicks,
  rememberPicks,
} from "./pickHistory.ts";
import type { DraftStore } from "./useMessageEditing.ts";

/** What the message box asks of its pick history. */
export interface PickHistoryControls {
  /**
   * The picks for `next`, the text a change of `before` made: those the
   * text had when remembered, for an undo or a redo that brings it back,
   * else `fallback()`.
   */
  readonly picksFor: (
    before: string,
    next: string,
    fallback: () => ReadonlyArray<NamedPerson>,
  ) => ReadonlyArray<NamedPerson>;
  /** Sets the draft's picks, `text` being the text they were made for, and remembers them. */
  readonly setPicks: (text: string, picks: ReadonlyArray<NamedPerson>) => void;
}

/**
 * The message box's pick history (`lib/pickHistory.ts`): the text area's
 * undo and redo bring a deleted or cut chip back with its person.
 *
 * Which change is an undo or a redo comes from the `inputType` of the text
 * area's last `input` event, with the text it made: a capturing listener
 * on the element runs before every other listener of the event, React's
 * `onChange` and UI SDK's included. A text this hook did not see made (a
 * draft kept, an edit's start, a send's text put back) is remembered at
 * its first change: one compare with the last text it saw.
 */
export function usePickHistory(
  textarea: RefObject<HTMLTextAreaElement | null>,
  drafts: DraftStore,
  draftKey: string,
): PickHistoryControls {
  const history = useRef<PickHistory | undefined>(undefined);
  // The last text this hook saw the draft hold, and which draft.
  const lastSeen = useRef<{ readonly draftKey: string; readonly text: string } | undefined>(
    undefined,
  );
  const lastInput = useRef<{ readonly type: string; readonly text: string } | undefined>(undefined);
  useEffect(() => {
    const element = textarea.current;
    if (element === null) {
      return undefined;
    }
    const onInput = (event: Event) => {
      lastInput.current =
        event instanceof InputEvent ? { type: event.inputType, text: element.value } : undefined;
    };
    element.addEventListener("input", onInput, { capture: true });
    return () => element.removeEventListener("input", onInput, { capture: true });
  }, [textarea]);

  const remember = (text: string, picks: ReadonlyArray<NamedPerson>) => {
    history.current = rememberPicks(
      history.current ?? emptyPickHistory(draftKey),
      draftKey,
      text,
      picks,
    );
  };

  const picksFor: PickHistoryControls["picksFor"] = (before, next, fallback) => {
    const seen = lastSeen.current;
    if (seen === undefined || seen.draftKey !== draftKey || seen.text !== before) {
      // A text put in the box from elsewhere: remember it with its picks.
      remember(before, drafts.pickedOf(draftKey));
    }
    lastSeen.current = { draftKey, text: next };
    const input = lastInput.current;
    lastInput.current = undefined;
    const recalled =
      input !== undefined && input.text === next && isHistoryStep(input.type)
        ? recalledPicks(history.current ?? emptyPickHistory(draftKey), draftKey, next)
        : undefined;
    return recalled ?? fallback();
  };

  const setPicks: PickHistoryControls["setPicks"] = (text, picks) => {
    drafts.setPicked(draftKey, picks);
    remember(text, picks);
    lastSeen.current = { draftKey, text };
  };

  return { picksFor, setPicks };
}
