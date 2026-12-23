import type { WhiteboardCommentPlace } from "@zeke/doc-format/whiteboardEditing";
import { memo, type Ref, useState } from "react";
import type { BoardController } from "./boardController.ts";
import {
  type BoardCommentPin,
  type BoardCommentPlaces,
  type BoardComments,
  pinPointOf,
  placeKey,
} from "./comments.ts";
import { NewPinIcon, ResolvedPinIcon } from "./icons.tsx";
import { toScreen } from "./view.ts";

const spokenPin = ({ number, replies }: BoardCommentPin, label: string): string => {
  const name = number === null ? "Resolved comment" : `Comment ${number}`;
  const on = `${label.charAt(0).toLowerCase()}${label.slice(1)}`;
  const answered = replies === 0 ? "" : `, ${replies} ${replies === 1 ? "reply" : "replies"}`;
  return `${name}, ${on}${answered}`;
};

/**
 * The pins of the board's comments: one stop for Tab, then the arrow keys
 * go from pin to pin in their order and bring each into view. The board
 * puts them in their places (`placeComments`).
 */
export const CommentPins = memo(function CommentPins({
  ref,
  controller,
  pins,
  places,
  openId,
  onOpen,
  onLeave,
}: {
  readonly ref: Ref<HTMLDivElement>;
  readonly controller: BoardController;
  readonly pins: BoardComments["pins"];
  readonly places: BoardCommentPlaces;
  readonly openId: string | null;
  readonly onOpen: (id: string) => void;
  /** Escape: the keys belong to the board again. */
  readonly onLeave: () => void;
}) {
  const [last, setLast] = useState<string | null>(null);
  const shown = pins.filter(({ id }) => (places.get(id)?.order ?? null) !== null);
  const stop = shown.find(({ id }) => id === last) ?? shown.find(({ id }) => id === openId);
  const stopId = (stop ?? shown[0])?.id;
  return (
    <div
      ref={ref}
      className="zeke-board-pins"
      role="group"
      aria-label="Comments on this board"
      data-board-keys="all"
      onKeyDown={(event) => {
        if (event.metaKey || event.ctrlKey || event.altKey) return;
        const at = shown.findIndex(({ id }) => id === stopId);
        const steps: Readonly<Record<string, number>> = {
          ArrowDown: at + 1,
          ArrowRight: at + 1,
          ArrowUp: at - 1,
          ArrowLeft: at - 1,
          Home: 0,
          End: shown.length - 1,
        };
        const next = steps[event.key];
        if (event.key === "Escape") {
          event.preventDefault();
          onLeave();
        } else if (next !== undefined) {
          event.preventDefault();
          const to = Math.max(0, Math.min(shown.length - 1, next));
          const pin = event.currentTarget.children[to];
          if (pin instanceof HTMLElement) pin.focus({ preventScroll: true });
        }
      }}
    >
      {shown.map((pin) => (
        <button
          key={pin.id}
          type="button"
          className="zeke-board-pin"
          data-comment={pin.id}
          aria-label={spokenPin(pin, places.get(pin.id)?.label ?? "")}
          aria-pressed={pin.id === openId}
          tabIndex={pin.id === stopId ? 0 : -1}
          onFocus={(event) => {
            setLast(pin.id);
            // A pin that is pressed shows already, and must stay under the pointer.
            if (event.currentTarget.matches(":focus-visible")) controller.showComment(pin.id);
          }}
          onClick={() => onOpen(pin.id)}
        >
          {pin.number ?? <ResolvedPinIcon />}
        </button>
      ))}
    </div>
  );
});

/** The pin of the comment being written. */
export const NewCommentPin = ({ ref }: { readonly ref: Ref<HTMLDivElement> }) => (
  <div ref={ref} className="zeke-board-pin" data-new="" aria-hidden="true">
    <NewPinIcon />
  </div>
);

const pinSize = 24;
/** Pins of one item stand side by side, none over another. */
const pinStep = pinSize + 2;
const boxGap = 8;
const edgeRoom = 10;
/** Kept clear for the tools at the bottom. */
const toolsHeight = 84;

const written = new WeakMap<HTMLElement, string>();
const moveTo = (element: HTMLElement, x: number, y: number) => {
  const transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
  // Most pins of a large board are off the screen, where they all share one place.
  if (written.get(element) === transform) return;
  written.set(element, transform);
  element.style.transform = transform;
};

/** Puts every pin where its item or spot shows now, and the box of a new comment beside its pin. */
export const placeComments = (
  controller: BoardController,
  { pins, newPin, box }: Readonly<Record<"pins" | "newPin" | "box", HTMLElement | null>>,
  draft: WhiteboardCommentPlace | null,
): void => {
  const { view, size, model } = controller;
  if (size.width === 0) return;
  const placement = controller.placement();
  const placed: Array<readonly [HTMLElement, WhiteboardCommentPlace | null]> = [];
  for (const pin of pins?.children ?? []) {
    if (pin instanceof HTMLElement) {
      placed.push([pin, controller.commentPlaceOf(pin.dataset["comment"] ?? "")]);
    }
  }
  const counts = new Map<string, number>();
  for (const place of [...placed.map(([, each]) => each), draft]) {
    if (place !== null) counts.set(placeKey(place), (counts.get(placeKey(place)) ?? 0) + 1);
  }
  /** Pins of one item end at its corner, those of one spot begin there; both in their order. */
  const taken = new Map<string, number>();
  const cornerFor = (place: WhiteboardCommentPlace) => {
    const point = pinPointOf(model, placement, place);
    if (point === null) return null;
    const key = placeKey(place);
    const before = taken.get(key) ?? 0;
    taken.set(key, before + 1);
    const after = (counts.get(key) ?? 1) - before - 1;
    const [x, y] = toScreen(view, point);
    return "itemId" in place
      ? { x: x - pinSize / 2 - after * pinStep, y: y - pinSize / 2 }
      : { x: x + before * pinStep, y: y - pinSize };
  };
  for (const [pin, place] of placed) {
    const corner = place === null ? null : cornerFor(place);
    const isShown =
      corner !== null &&
      corner.x > -pinSize - 8 &&
      corner.y > -pinSize - 8 &&
      corner.x < size.width + 8 &&
      corner.y < size.height + 8;
    if (isShown) moveTo(pin, corner.x, corner.y);
    else moveTo(pin, -4 * pinSize, -4 * pinSize);
  }
  if (draft === null || newPin === null) return;
  const corner = cornerFor(draft);
  newPin.hidden = corner === null;
  // On a phone the host writes it in a sheet of its own.
  if (box === null) {
    if (corner !== null) moveTo(newPin, corner.x, corner.y);
    return;
  }
  // Once its item was deleted, the box stays where it is.
  if (corner === null && written.has(box)) return;
  const { x, y } = corner ?? { x: size.width / 2, y: size.height / 2 };
  moveTo(newPin, x, y);
  const { offsetWidth: width, offsetHeight: height } = box;
  const right = x + pinSize + boxGap;
  const beside = right + width <= size.width - edgeRoom ? right : x - boxGap - width;
  moveTo(
    box,
    Math.max(edgeRoom, Math.min(size.width - width - edgeRoom, beside)),
    Math.max(edgeRoom, Math.min(size.height - height - toolsHeight, y - 2)),
  );
};
