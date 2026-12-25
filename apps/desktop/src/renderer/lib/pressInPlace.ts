import { type RefObject, useLayoutEffect } from "react";

/** As long as a slow double-click takes. */
const momentMs = 500;

/**
 * Lets a press in `box` through, by pointer or key, only once the box has been
 * in its place for a moment. Whatever a press decides goes away, and the next
 * thing to decide slides under the pointer: the second half of a double-click
 * would decide that one too, unread.
 *
 * What the person scrolls stays pressable. A box that only grows is still in
 * its place, as one of its edges is.
 */
export const usePressInPlace = (box: RefObject<HTMLElement | null>, isOn = true): void => {
  useLayoutEffect(() => {
    const element = box.current;
    if (!isOn || element === null) {
      return undefined;
    }
    let since = performance.now();
    let place = element.getBoundingClientRect();
    let hasResized = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const look = () => {
      clearTimeout(timer);
      timer = undefined;
      const now = element.getBoundingClientRect();
      const hasMoved = Math.abs(now.top - place.top) > 1 && Math.abs(now.bottom - place.bottom) > 1;
      if (hasMoved && hasResized) {
        since = performance.now();
      }
      place = now;
      hasResized = false;
    };
    // After the frame, once everything that answers a change by scrolling has.
    const lookSoon = () => {
      timer ??= setTimeout(look);
    };
    const onClick = (event: MouseEvent) => {
      look();
      if (performance.now() - since < momentMs) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };

    // Nothing says that an element moved, but only a change of size around it moves it.
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(() => {
            hasResized = true;
            lookSoon();
          });
    for (let at: Element | null = element; at !== null; at = at.parentElement) {
      for (const near of at.parentElement?.children ?? []) {
        observer?.observe(near);
      }
    }
    element.addEventListener("click", onClick, true);
    window.addEventListener("scroll", lookSoon, { capture: true, passive: true });
    return () => {
      clearTimeout(timer);
      observer?.disconnect();
      element.removeEventListener("click", onClick, true);
      window.removeEventListener("scroll", lookSoon, { capture: true });
    };
  }, [box, isOn]);
};
