import type { Editor } from "@tiptap/core";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type RefObject,
} from "react";

type Snapshot = Readonly<Record<string, unknown>>;

export const shallowEqual = (a: Snapshot, b: Snapshot): boolean => {
  if (a === b) return true;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.is(a[key], b[key]));
};

/**
 * `read()` after every editor transaction, kept in React state only when it
 * differs (shallowly) from the last value. A menu that is closed reads
 * closed on every keystroke and never re-renders. Returns `refresh` for
 * changes the editor does not see, such as Escape closing a menu.
 */
export const useEditorSnapshot = <T extends Snapshot>(
  editor: Editor,
  read: () => T,
): readonly [T, () => void] => {
  const readRef = useRef(read);
  useLayoutEffect(() => {
    readRef.current = read;
  });
  const [snapshot, setSnapshot] = useState(read);
  const latest = useRef(snapshot);
  const refresh = useCallback(() => {
    const next = readRef.current();
    if (!shallowEqual(latest.current, next)) {
      latest.current = next;
      setSnapshot(next);
    }
  }, []);
  useEffect(() => {
    editor.on("transaction", refresh);
    refresh();
    return () => {
      editor.off("transaction", refresh);
    };
  }, [editor, refresh]);
  return [snapshot, refresh];
};

export type Anchor = { readonly top: number; readonly bottom: number; readonly left: number };

/** A range of the doc and where it sits: what an open menu snapshot holds. */
export type Anchored = { readonly from: number; readonly to: number } & Anchor;

/** For a menu's mousedown: keeps focus, and so the editor's selection, where it is. */
export const keepSelection = (event: MouseEvent): void => {
  event.preventDefault();
};

/**
 * Where positions `from` to `to` sit, relative to `container`: the top and
 * bottom of their lines and the horizontal middle when they share a line.
 */
export const anchorOf = (
  editor: Editor,
  container: HTMLElement | null,
  from: number,
  to: number,
): Anchor => {
  if (container === null) return { top: 0, bottom: 0, left: 0 };
  try {
    const start = editor.view.coordsAtPos(from);
    const end = editor.view.coordsAtPos(to, -1);
    const box = container.getBoundingClientRect();
    const sameLine = Math.abs(start.top - end.top) < 2;
    return {
      top: Math.round(Math.min(start.top, end.top) - box.top),
      bottom: Math.round(Math.max(start.bottom, end.bottom) - box.top),
      left: Math.round((sameLine ? (start.left + end.right) / 2 : start.left) - box.left),
    };
  } catch {
    // A view that is not laid out (hidden, or not yet attached) has no coordinates.
    return { top: 0, bottom: 0, left: 0 };
  }
};

/**
 * A ref for a floating element, placed against `anchor` inside `container`
 * and kept within the container's width. "above" flips below when there is
 * no room. Written to the element's style directly, after measuring it, so
 * placing it needs no second render. Placed again when the element itself
 * resizes, such as the link form opening or showing an error, and when the
 * container resizes. A narrower container can wrap the anchored text, so
 * container resizes also call `onContainerResize` to re-read the anchor.
 */
export const usePlacement = <T extends HTMLElement>(
  container: RefObject<HTMLElement | null>,
  anchor: Anchor | null,
  placement: "above" | "below-start",
  onContainerResize?: () => void,
): RefObject<T | null> => {
  const floating = useRef<T>(null);
  const onContainerResizeRef = useRef(onContainerResize);
  useLayoutEffect(() => {
    onContainerResizeRef.current = onContainerResize;
  });
  const top = anchor?.top;
  const bottom = anchor?.bottom;
  const left = anchor?.left;
  useLayoutEffect(() => {
    const node = floating.current;
    const box = container.current;
    if (
      node === null ||
      box === null ||
      top === undefined ||
      bottom === undefined ||
      left === undefined
    ) {
      return undefined;
    }
    const place = () => {
      const gap = 8;
      const width = node.offsetWidth;
      const height = node.offsetHeight;
      const wanted = placement === "below-start" ? left : left - width / 2;
      const x = Math.max(0, Math.min(wanted, box.clientWidth - width));
      const above = top - height - gap;
      const y = placement === "above" && above >= 0 ? above : bottom + gap;
      node.style.left = `${Math.round(x)}px`;
      node.style.top = `${Math.round(y)}px`;
    };
    place();
    // jsdom and older engines have no ResizeObserver.
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver((entries) => {
            if (entries.some((entry) => entry.target === box)) onContainerResizeRef.current?.();
            place();
          });
    observer?.observe(node);
    observer?.observe(box);
    return () => {
      observer?.disconnect();
    };
  }, [container, top, bottom, left, placement]);
  return floating;
};
