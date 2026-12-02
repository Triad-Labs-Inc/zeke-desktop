import { type KeyboardEvent, type PointerEvent, useRef } from "react";
import {
  clampSidebarWidth,
  sidebarDefaultWidth,
  sidebarMaxWidth,
  sidebarMinWidth,
} from "../../sidebarWidth.ts";
import { type SidebarWidth, sidebarWidthAfterKey } from "../lib/useSidebarWidth.ts";

/**
 * The sidebar's right edge, which resizes it: a vertical separator the
 * person drags (the width follows the pointer, and is remembered when the
 * press ends), or focuses with Tab and moves with the arrow keys (Shift
 * for bigger steps), Home and End (the narrowest and the widest) and
 * Enter (back to 300); a double click goes back to 300 too. The keys'
 * width is remembered a moment after the last key. It is the sidebar's last 8 pixels, inside
 * the column so no part of it lies under the main column's header (a
 * drag region on macOS, which takes every press over it), and shows the
 * focus ring and, on hover, a line beside the border.
 *
 * During a drag the width is written straight onto the column (its parent)
 * and the separator, so a move renders nothing; the app shell's state
 * takes the width when the press ends.
 */
export function SidebarResizer({ sidebar }: { sidebar: SidebarWidth }) {
  // The press under way: where it started, and the width it shows now
  // (for the press's end, which the state may lag behind by a frame).
  const drag = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
    width: number;
  } | null>(null);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) {
      return;
    }
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: sidebar.width,
      width: sidebar.width,
    };
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (current === null || current.pointerId !== event.pointerId) {
      return;
    }
    current.width = clampSidebarWidth(current.startWidth + event.clientX - current.startX);
    const handle = event.currentTarget;
    handle.setAttribute("aria-valuenow", String(current.width));
    if (handle.parentElement !== null) {
      handle.parentElement.style.width = `${current.width}px`;
    }
  };
  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (current === null || current.pointerId !== event.pointerId) {
      return;
    }
    drag.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    // A press with no move (a click, each click of a double click) changes nothing.
    if (current.width !== current.startWidth) {
      sidebar.commit(current.width);
    }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const next = sidebarWidthAfterKey(sidebar.width, event.key, event.shiftKey);
    if (next === undefined) {
      return;
    }
    event.preventDefault();
    sidebar.commitSoon(next);
  };

  return (
    // A focusable separator is a control in ARIA: it takes the arrow keys.
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize sidebar"
      aria-valuenow={sidebar.width}
      aria-valuemin={sidebarMinWidth}
      aria-valuemax={sidebarMaxWidth}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={() => sidebar.commit(sidebarDefaultWidth)}
      onKeyDown={onKeyDown}
      className="group/resizer absolute inset-y-0 right-0 z-10 flex w-2 cursor-col-resize justify-end outline-none"
    >
      <span
        aria-hidden="true"
        className="h-full w-px bg-transparent group-hover/resizer:bg-border-strong group-focus-visible/resizer:w-0.5 group-focus-visible/resizer:bg-ring"
      />
    </div>
  );
}
