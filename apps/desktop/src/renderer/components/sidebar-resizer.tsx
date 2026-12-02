import { type KeyboardEvent, type PointerEvent, useRef } from "react";
import { sidebarDefaultWidth, sidebarMaxWidth, sidebarMinWidth } from "../../sidebarWidth.ts";
import { type SidebarWidth, sidebarWidthAfterKey } from "../lib/useSidebarWidth.ts";

/**
 * The sidebar's right edge, which resizes it: a vertical separator the
 * person drags (the width follows the pointer, and is remembered when the
 * press ends), or focuses with Tab and moves with the arrow keys (Shift
 * for bigger steps), Home and End (the narrowest and the widest) and
 * Enter (back to 300); a double click goes back to 300 too. Each key's
 * width is remembered at once. It sits over the sidebar's border, 8
 * pixels wide, and shows the focus ring and, on hover, a line.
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
    current.width = current.startWidth + event.clientX - current.startX;
    sidebar.show(current.width);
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
    sidebar.commit(current.width);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const next = sidebarWidthAfterKey(sidebar.width, event.key, event.shiftKey);
    if (next === undefined) {
      return;
    }
    event.preventDefault();
    sidebar.commit(next);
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
      className="group/resizer absolute inset-y-0 -right-1 z-10 flex w-2 cursor-col-resize justify-center outline-none"
    >
      <span
        aria-hidden="true"
        className="h-full w-px bg-transparent group-hover/resizer:bg-border-strong group-focus-visible/resizer:w-0.5 group-focus-visible/resizer:bg-ring"
      />
    </div>
  );
}
