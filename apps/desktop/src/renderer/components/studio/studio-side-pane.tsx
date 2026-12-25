import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import { isEditableTarget } from "../../lib/editableTarget.ts";
import { escapeClosesPreview } from "../../lib/previewEscape.ts";

const minPaneWidthPx = 360;
const maxPaneWidthPx = 960;
const minAdjacentWidthPx = 320;

const clampWidth = (px: number, minWidth: number, maxWidth: number): number =>
  Math.max(minWidth, Math.min(maxWidth, px));

/** Whether a page of this width has no room for a pane beside the chat, so it covers it. */
export const isStudioPageCompact = (width: number): boolean =>
  width > 0 && width < minAdjacentWidthPx + minPaneWidthPx;

/**
 * A Studio pane beside the chat that is not a file, such as the diff viewer
 * or the Commit & PR panel. It behaves as the file preview does: a divider
 * to drag (or arrow keys), a full-pane overlay when the page is too narrow
 * for both, an expanded mode that folds the chat away (Escape folds it back
 * first), and Escape to close.
 */
export function StudioSidePane({
  label,
  defaultWidthRatio,
  defaultWidthPx,
  expanded = false,
  onToggleExpand,
  onClose,
  focusBanner,
  children,
}: {
  readonly label: string;
  /** The pane's share of its parent until the divider is moved. */
  readonly defaultWidthRatio?: number;
  /** A fixed opening width instead of a share, such as a narrow panel's. */
  readonly defaultWidthPx?: number;
  readonly expanded?: boolean;
  readonly onToggleExpand?: (() => void) | undefined;
  readonly onClose: () => void;
  readonly focusBanner?: ReactNode;
  readonly children: ReactNode;
}) {
  const asideRef = useRef<HTMLElement | null>(null);
  const [userWidth, setUserWidth] = useState<number | null>(null);
  const [containerWidth, setContainerWidth] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{ readonly startX: number; readonly startWidth: number } | null>(null);

  useEffect(() => {
    const parent = asideRef.current?.parentElement;
    if (parent === null || parent === undefined || typeof ResizeObserver === "undefined") {
      return undefined;
    }
    const observer = new ResizeObserver((entries) => {
      const entryWidth = entries[0]?.contentRect.width;
      const measured = Math.round(
        entryWidth !== undefined && entryWidth > 0 ? entryWidth : parent.clientWidth,
      );
      if (measured > 0) {
        setContainerWidth(measured);
      }
    });
    observer.observe(parent);
    return () => observer.disconnect();
  }, []);

  // A hidden column (Settings over the workspace) measures 0: keep the last real width.
  const hasMeasurement = containerWidth !== null && containerWidth > 0;
  const isCompact = hasMeasurement && isStudioPageCompact(containerWidth);
  const maxSplitWidth = hasMeasurement
    ? Math.max(minPaneWidthPx, containerWidth - minAdjacentWidthPx)
    : maxPaneWidthPx;
  const openingWidth =
    defaultWidthPx ??
    (defaultWidthRatio !== undefined && hasMeasurement
      ? Math.min(Math.round(containerWidth * defaultWidthRatio), maxPaneWidthPx)
      : 520);
  const width = clampWidth(userWidth ?? openingWidth, minPaneWidthPx, maxSplitWidth);
  const isExpanded = expanded && !isCompact;

  const escapeFolds = isExpanded && onToggleExpand !== undefined;
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (asideRef.current?.closest("[hidden]") !== null || !escapeClosesPreview(event)) {
        return;
      }
      if (isEditableTarget(event.target)) {
        return;
      }
      event.preventDefault();
      if (escapeFolds) {
        onToggleExpand();
      } else {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [escapeFolds, onClose, onToggleExpand]);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (isCompact) {
      return;
    }
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragRef.current = { startX: event.clientX, startWidth: width };
    setDragging(true);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (drag !== null) {
      setUserWidth(
        clampWidth(drag.startWidth + drag.startX - event.clientX, minPaneWidthPx, maxSplitWidth),
      );
    }
  };
  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (dragRef.current !== null) {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
      dragRef.current = null;
      setDragging(false);
    }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      const step = event.key === "ArrowLeft" ? 24 : -24;
      setUserWidth(clampWidth(width + step, minPaneWidthPx, maxSplitWidth));
    }
  };

  return (
    <aside
      ref={asideRef}
      aria-label={label}
      data-preview-layout={isCompact ? "compact" : "split"}
      data-preview-expanded={isExpanded ? "true" : undefined}
      data-preview-motion={dragging ? "still" : "ease"}
      style={
        isCompact
          ? undefined
          : isExpanded
            ? hasMeasurement
              ? { width: `${containerWidth}px` }
              : undefined
            : { width: `${width}px` }
      }
      className={
        isCompact
          ? "absolute inset-0 z-20 flex min-h-0 min-w-0 flex-col border-l border-pane-border bg-background"
          : isExpanded
            ? `relative flex min-h-0 min-w-0 flex-col bg-background ${hasMeasurement ? "shrink-0" : "flex-1"}`
            : "relative flex min-h-0 shrink-0 flex-col border-l border-pane-border bg-background"
      }
    >
      {isExpanded && focusBanner !== undefined ? focusBanner : null}
      {!isCompact && !isExpanded ? (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={`Resize ${label.toLowerCase()}`}
          aria-valuemin={minPaneWidthPx}
          aria-valuemax={maxSplitWidth}
          aria-valuenow={width}
          tabIndex={0}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onKeyDown={onKeyDown}
          className="absolute top-0 bottom-0 -left-1 z-10 w-2 cursor-col-resize hover:bg-ring/30 focus-visible:bg-ring/50 focus-visible:outline-none"
        />
      ) : null}
      {children}
    </aside>
  );
}
