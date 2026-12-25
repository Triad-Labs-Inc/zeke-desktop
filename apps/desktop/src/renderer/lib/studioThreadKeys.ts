import type { KeyboardEvent } from "react";

/**
 * Arrow keys in Studio's thread list, as in a file tree: up and down step
 * from row to row, right opens a fold or steps into it, left closes it or
 * steps out to the main thread, Home and End go to the ends. Tab still
 * reaches every button. Rows say what they are with attributes:
 * `data-studio-thread-row` on what takes the focus, `data-studio-thread-fold`
 * on the button that folds it, `data-studio-thread-branch` around a main
 * thread and what is inside it.
 */

const rowSelector = "[data-studio-thread-row]";

const foldOf = (row: HTMLElement): HTMLElement | null =>
  row.hasAttribute("aria-expanded")
    ? row
    : (row.parentElement?.querySelector<HTMLElement>("[data-studio-thread-fold]") ?? null);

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
  const main = row.closest("[data-studio-thread-branch]")?.querySelector<HTMLElement>(rowSelector);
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
      else if (fold !== null) rows[index + 1]?.focus();
      break;
    case "ArrowLeft":
      if (isOpen) fold?.click();
      else main?.focus();
      break;
    default:
      return;
  }
  event.preventDefault();
};
