import type { GapMark, SlideBox, SlideResizeHandle } from "@zeke/shared/studioSlidesGeometry";
import type { PointerEvent } from "react";
import { cn } from "../../lib/utils.ts";

/**
 * The marks drawn over selected objects: one frame with square handles and,
 * for a single object, a rotate knob; a thin outline for each of several.
 * Sizes are screen pixels, so they stay the same at any zoom.
 */

/** Screen pixels between an object and its selection frame. */
const framePadPx = 4;

const handleCursor: Readonly<Record<SlideResizeHandle, string>> = {
  nw: "cursor-nwse-resize",
  se: "cursor-nwse-resize",
  ne: "cursor-nesw-resize",
  sw: "cursor-nesw-resize",
  n: "cursor-ns-resize",
  s: "cursor-ns-resize",
  e: "cursor-ew-resize",
  w: "cursor-ew-resize",
};

const handleLabel: Readonly<Record<SlideResizeHandle, string>> = {
  nw: "top left",
  n: "top",
  ne: "top right",
  e: "right",
  se: "bottom right",
  s: "bottom",
  sw: "bottom left",
  w: "left",
};

/** Where a handle sits on its frame, as fractions of its width and height. */
const handleSpot = (handle: SlideResizeHandle) => ({
  left: handle.includes("w") ? 0 : handle.includes("e") ? 1 : 0.5,
  top: handle.includes("n") ? 0 : handle.includes("s") ? 1 : 0.5,
});

/** Positions a turned box on screen, `pad` pixels out from its edges. */
const boxStyle = (box: SlideBox, scale: number, pad: number) => ({
  left: box.x * scale - pad,
  top: box.y * scale - pad,
  width: box.width * scale + pad * 2,
  height: box.height * scale + pad * 2,
  transform: box.rotation !== 0 ? `rotate(${box.rotation}deg)` : undefined,
});

/** The thin line, without handles, round a text box being edited. */
export function EditFrame({ box, scale }: { readonly box: SlideBox; readonly scale: number }) {
  return (
    <div
      data-testid="slides-edit-frame"
      className="absolute border border-slide-selection shadow-slide-selection"
      style={boxStyle(box, scale, framePadPx)}
    />
  );
}

/** The thin outline each object keeps when several are selected. */
export function BoxOutline({ box, scale }: { readonly box: SlideBox; readonly scale: number }) {
  return (
    <div
      data-testid="slides-object-outline"
      className="absolute border border-slide-selection shadow-slide-selection"
      style={boxStyle(box, scale, 0)}
    />
  );
}

/**
 * A commenter's selection (board C18): a thin ink outline round what is
 * selected, with no handle or knob, since nothing can be moved, resized
 * or turned.
 */
export function CommentSelectionFrame({
  box,
  scale,
}: {
  readonly box: SlideBox;
  readonly scale: number;
}) {
  return (
    <div
      data-testid="slides-selection-frame"
      data-look="comment"
      // In dark, your selection's ink with its light ring, to read on light and dark slides alike.
      className="absolute border border-foreground dark:border-slide-selection dark:shadow-slide-selection"
      style={boxStyle(box, scale, framePadPx)}
    />
  );
}

export function SelectionFrame({
  box,
  scale,
  handles,
  knob,
  interactive,
  onHandlePointerDown,
  onKnobPointerDown,
}: {
  readonly box: SlideBox;
  readonly scale: number;
  readonly handles: ReadonlyArray<SlideResizeHandle>;
  readonly knob: boolean;
  readonly interactive: boolean;
  readonly onHandlePointerDown: (
    event: PointerEvent<HTMLElement>,
    handle: SlideResizeHandle,
  ) => void;
  readonly onKnobPointerDown: (event: PointerEvent<HTMLElement>) => void;
}) {
  return (
    <div
      data-testid="slides-selection-frame"
      className="absolute border-[1.5px] border-slide-selection shadow-slide-selection"
      style={boxStyle(box, scale, framePadPx)}
    >
      {interactive
        ? handles.map((handle) => {
            const spot = handleSpot(handle);
            return (
              // A 16 px target around each 8 px handle.
              <div
                key={handle}
                data-handle={handle}
                aria-label={`Resize from the ${handleLabel[handle]}`}
                onPointerDown={(event) => onHandlePointerDown(event, handle)}
                className={cn(
                  "pointer-events-auto absolute flex size-4 -translate-x-1/2 -translate-y-1/2 items-center justify-center",
                  handleCursor[handle],
                )}
                style={{ left: `${spot.left * 100}%`, top: `${spot.top * 100}%` }}
              >
                <span className="size-2 border-[1.5px] border-slide-selection bg-slide-handle shadow-slide-selection" />
              </div>
            );
          })
        : null}
      {interactive && knob ? (
        <>
          <span className="absolute left-1/2 top-[-16px] h-[11px] w-[1.5px] -translate-x-1/2 bg-slide-selection shadow-slide-selection" />
          <div
            data-handle="rotate"
            aria-label="Rotate"
            onPointerDown={onKnobPointerDown}
            className="pointer-events-auto absolute left-1/2 top-[-31px] flex size-5 -translate-x-1/2 cursor-grab items-center justify-center"
          >
            <span className="size-2.5 rounded-full border-[1.5px] border-slide-selection bg-slide-handle shadow-slide-selection" />
          </div>
        </>
      ) : null}
    </div>
  );
}

/** A gap a move matched: a clay line across it and a pill with its size. */
export function GapMarker({ gap, scale }: { readonly gap: GapMark; readonly scale: number }) {
  const across = gap.axis === "x";
  const length = (gap.to - gap.from) * scale;
  const middle = ((gap.from + gap.to) / 2) * scale;
  return (
    <>
      <div
        data-testid="slides-gap"
        className={across ? "absolute h-px bg-clay" : "absolute w-px bg-clay"}
        style={
          across
            ? { left: gap.from * scale, top: gap.at * scale, width: length }
            : { top: gap.from * scale, left: gap.at * scale, height: length }
        }
      />
      <span
        className="absolute -translate-x-1/2 -translate-y-1/2 rounded bg-clay px-[5px] py-px text-[10px]/[14px] font-semibold text-clay-foreground"
        style={
          across ? { left: middle, top: gap.at * scale } : { left: gap.at * scale, top: middle }
        }
      >
        {Math.round(gap.size)}
      </span>
    </>
  );
}
