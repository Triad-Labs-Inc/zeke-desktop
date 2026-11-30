/**
 * Whether a modal dialog or alert dialog is open anywhere in the window.
 *
 * ui-sdk gives the content of a modal dialog and of every alert dialog
 * `aria-modal="true"` (`contentAttrs` in its popup features), and marks a
 * closing one `data-closed` until its exit animation ends and it unmounts.
 * Popovers and menus are not modal, so they do not count. Settings asks
 * this before opening by a key or the menu: opening it would hide what the
 * dialog belongs to, and the dialog's typed text with it.
 */
export const modalDialogIsOpen = () =>
  document.querySelector('[aria-modal="true"]:not([data-closed])') !== null;

/**
 * Whether `target` (a key event's) is inside a dialog, alert dialog, menu
 * or list box: an Escape from there is theirs to close, never what holds
 * them (an edit box, the thread panel). It goes by the element itself, so
 * it holds wherever they render: in place, in the top layer, or elsewhere
 * in the page than what opened them (the emoji picker, the link box).
 */
export const isInsidePopup = (target: EventTarget | null) =>
  target instanceof Element &&
  target.closest('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]') !== null;
