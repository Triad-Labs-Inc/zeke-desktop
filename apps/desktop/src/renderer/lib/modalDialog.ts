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
