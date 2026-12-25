import type { KeyboardEvent } from "react";

/**
 * Arrow keys in Studio's thread lists, as in a file tree: up and down step
 * from row to row, right opens a fold or steps into it, left closes it or
 * steps out, Home and End go to the ends. In the sidebar "out" is the main
 * thread; in the Threads pane, whose rows have an `aria-level`, it is the
 * thread a row is directly inside of. Rows say what they are with attributes:
 * `data-studio-thread-row` on what takes the focus, `data-studio-thread-fold`
 * on the button that folds it, `data-studio-thread-branch` around a main
 * thread and what is inside it.
 */

const rowSelector = "[data-studio-thread-row]";

const foldOf = (row: HTMLElement): HTMLElement | null =>
  row.hasAttribute("aria-expanded")
    ? row
    : (row.parentElement?.querySelector<HTMLElement>("[data-studio-thread-fold]") ?? null);

const levelOf = (row: HTMLElement | undefined): number =>
  Number(row?.getAttribute("aria-level") ?? 0);

export const moveInStudioThreads = (event: KeyboardEvent<HTMLElement>): void => {
  const row = event.target;
  if (
    !(row instanceof HTMLElement) ||
    !row.matches(rowSelector) ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey
  ) {
    return;
  }
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>(rowSelector)];
  const index = rows.indexOf(row);
  const fold = foldOf(row);
  const level = levelOf(row);
  const outer =
    level > 0
      ? rows.slice(0, index).findLast((above) => levelOf(above) < level)
      : row.closest("[data-studio-thread-branch]")?.querySelector<HTMLElement>(rowSelector);
  const isOpen = fold?.getAttribute("aria-expanded") === "true";
  switch (event.key) {
    case "ArrowDown":
      rows[index + 1]?.focus();
      break;
    case "ArrowUp":
      rows[index - 1]?.focus();
      break;
    case "Home":
      rows[0]?.focus();
      break;
    case "End":
      rows.at(-1)?.focus();
      break;
    case "ArrowRight":
      if (fold !== null && !isOpen) fold.click();
      else if (fold !== null || levelOf(rows[index + 1]) > level) rows[index + 1]?.focus();
      break;
    case "ArrowLeft":
      if (isOpen) fold?.click();
      else outer?.focus();
      break;
    default:
      return;
  }
  event.preventDefault();
};
