import type { GeneratedUiProps } from "@zeke/shared/generatedUi";
import { EqualIcon } from "lucide-react";
import { type KeyboardEvent, type PointerEvent, useEffect, useRef, useState } from "react";
import { Button } from "../../components/ui/button.tsx";
import { cn } from "../utils.ts";
import { movePlace } from "./questionAnswers.ts";
import { useQuestion } from "./questionContext.ts";
import { QuestionFrame } from "./question-parts.tsx";

/** Where a key moves the row at `from`, or undefined for any other key. */
const keyTarget = (key: string, from: number, count: number): number | undefined => {
  switch (key) {
    case "ArrowUp":
      return Math.max(0, from - 1);
    case "ArrowDown":
      return Math.min(count - 1, from + 1);
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return undefined;
  }
};

/**
 * Rows to put in order: drag one, or move it with the arrow keys on its
 * handle. The list, which never moves, holds the pointer during a drag: a
 * row loses it when React moves the row's element.
 */
export function OrderedListQuestion({ props }: { props: GeneratedUiProps<"OrderedList"> }) {
  const question = useQuestion(props);
  const { draft, setDraft, disabled, controlId, labelId } = question;
  const places = draft.picked;
  const list = useRef<HTMLOListElement>(null);
  const refocus = useRef<string | undefined>(undefined);
  const [dragged, setDragged] = useState<string | undefined>(undefined);
  const [announcement, setAnnouncement] = useState("");
  const helpId = `${controlId}-help`;

  const labelOf = (place: string) => props.options[Number(place)]?.label ?? "";
  const move = (from: number, to: number) => {
    const place = places[from];
    if (place === undefined || from === to) {
      return;
    }
    setDraft({ ...draft, picked: movePlace(places, from, to) });
    setAnnouncement(`${labelOf(place)} is now ${to + 1} of ${places.length}`);
  };

  // Moving a row's element drops the focus from the handle inside it, so the
  // draw after a move by key gives it back.
  useEffect(() => {
    if (refocus.current !== undefined) {
      list.current?.querySelector<HTMLElement>(`[data-place="${refocus.current}"] button`)?.focus();
      refocus.current = undefined;
    }
  });

  const onHandleKey = (event: KeyboardEvent, from: number) => {
    const to = disabled ? undefined : keyTarget(event.key, from, places.length);
    if (to === undefined) {
      return;
    }
    event.preventDefault();
    if (to !== from) {
      refocus.current = places[from];
      move(from, to);
    }
  };

  const onPointerDown = (event: PointerEvent<HTMLOListElement>) => {
    const row = event.target instanceof Element ? event.target.closest("[data-place]") : null;
    if (disabled || event.button !== 0 || row === null) {
      return;
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragged(row.getAttribute("data-place") ?? undefined);
  };

  const onPointerMove = (event: PointerEvent<HTMLOListElement>) => {
    const from = dragged === undefined ? -1 : places.indexOf(dragged);
    if (from === -1) {
      return;
    }
    const middles = [...event.currentTarget.children].map((row) => {
      const { top, height } = row.getBoundingClientRect();
      return top + height / 2;
    });
    // Past a neighbour's middle, not merely over it: rows of different
    // heights would otherwise swap back and forth under a still pointer.
    let to = from;
    while (to + 1 < places.length && event.clientY > (middles[to + 1] ?? Infinity)) {
      to += 1;
    }
    while (to > 0 && event.clientY < (middles[to - 1] ?? -Infinity)) {
      to -= 1;
    }
    move(from, to);
  };

  const endDrag = () => setDragged(undefined);

  return (
    <QuestionFrame question={question} label={props.label} labels="group">
      <ol
        ref={list}
        aria-labelledby={labelId}
        className="flex flex-col gap-1.75 select-none"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        {places.map((place, index) => (
          <li
            key={place}
            data-place={place}
            className={cn(
              "flex min-h-9.5 touch-none items-center gap-2.75 rounded-md border bg-background py-1.5 pr-1.5 pl-2.75",
              disabled ? "opacity-50" : dragged === place ? "cursor-grabbing" : "cursor-grab",
              dragged === place && "border-border-strong shadow-md",
            )}
          >
            <span
              aria-hidden="true"
              className="min-w-3 shrink-0 text-detail text-muted-foreground tabular-nums"
            >
              {index + 1}
            </span>
            <span className="min-w-0 grow text-sm wrap-anywhere">{labelOf(place)}</span>
            <Button
              variant="ghost"
              size="icon-xs"
              disabled={disabled}
              aria-label={`Move ${labelOf(place)}, ${index + 1} of ${places.length}`}
              aria-describedby={helpId}
              onKeyDown={(event) => onHandleKey(event, index)}
              className="cursor-[inherit] text-muted-foreground"
            >
              <EqualIcon aria-hidden="true" />
            </Button>
          </li>
        ))}
      </ol>
      <p id={helpId} className="sr-only">
        Press the up or down arrow key to move it.
      </p>
      <p aria-live="polite" className="sr-only">
        {announcement}
      </p>
    </QuestionFrame>
  );
}
