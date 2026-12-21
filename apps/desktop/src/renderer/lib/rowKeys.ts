import type { MessageBarStore } from "./messageBar.ts";

/**
 * The keys a list of messages acts on its rows with: E (`message-edit.tsx`),
 * Backspace and Delete (`message-delete.tsx`) and U (`message-marking.tsx`),
 * one shortcut per list that reads the row from the list's bar store,
 * never per-row state.
 */

/**
 * Whether a key of the rows may act now: no menu or dialog open, and the
 * focus not inside one (a text field is UI SDK's own check: a key typed
 * there is text), nor inside an edit box.
 */
const nothingOnTop = () => {
  const active = document.activeElement;
  return (
    active?.closest(
      '[role="menu"], [role="dialog"], [role="alertdialog"], dialog, [data-message-edit]',
    ) == null && document.querySelector('[role="menu"]') === null
  );
};

/**
 * Whether the focus is where a destructive key may act on the list whose
 * rows are in `inner`: inside that list (its scroller, `data-list-scroller`,
 * or the rows), or nowhere (the page's body). A button elsewhere in the
 * window (the sidebar, the other list) keeps Backspace and Delete to
 * itself, wherever the pointer rests.
 */
const focusInListOrNowhere = (inner: HTMLElement) => {
  const active = document.activeElement;
  if (active === null || active === document.body) {
    return true;
  }
  const list = inner.closest("[data-list-scroller]") ?? inner;
  return list.contains(active);
};

/**
 * The message a key of the rows acts on in the list whose rows are in
 * `inner`: the row holding the focus (the row, its bar or anything in it),
 * else the row under the pointer (the bar store's), when it is marked
 * `data-can-edit`, `data-can-delete` or `data-can-mark-unread` (`flag`) and its edit box is not
 * open (`data-editing`). `undefined` with a menu or dialog open, the focus
 * in an edit box, or while the list is hidden (Settings); for Delete
 * (`canDelete`) also while the focus is outside the list and not nowhere
 * (`focusInListOrNowhere`).
 */
export const rowUnderKey = (
  inner: HTMLElement | null,
  bar: MessageBarStore,
  flag: "canEdit" | "canDelete" | "canMarkUnread" | "canSave" | "canPin",
): string | undefined => {
  if (inner === null || inner.closest("[hidden]") !== null || !nothingOnTop()) {
    return undefined;
  }
  if (flag === "canDelete" && !focusInListOrNowhere(inner)) {
    return undefined;
  }
  const focused = document.activeElement?.closest("[data-message-id]");
  const row = focused ?? bar.pointedRow();
  if (
    !(row instanceof HTMLElement) ||
    !inner.contains(row) ||
    row.dataset[flag] !== "true" ||
    row.dataset["editing"] === "true"
  ) {
    return undefined;
  }
  return row.dataset["messageId"];
};
