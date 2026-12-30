import type { KeyboardEvent } from "react";

function rowAfterKey(key: string, current: number, count: number): number | undefined {
  switch (key) {
    case "ArrowDown":
      return Math.min(current + 1, count - 1);
    case "ArrowUp":
      return Math.max(current - 1, 0);
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return undefined;
  }
}

/**
 * Moves focus between sidebar navigation rows matching `selector` on
 * ArrowUp, ArrowDown, Home, and End.
 */
export function moveBetweenSidebarRows(event: KeyboardEvent<HTMLElement>, selector: string) {
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>(selector)];
  const current = rows.findIndex((row) => row === document.activeElement);
  const next = current === -1 ? undefined : rowAfterKey(event.key, current, rows.length);
  if (next === undefined) {
    return;
  }
  event.preventDefault();
  rows[next]?.focus();
}
