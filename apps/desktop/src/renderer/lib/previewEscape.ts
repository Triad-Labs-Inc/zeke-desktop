/**
 * Whether a window-level Escape should close a file preview. It does not
 * when the key belongs to an input method, was already handled (such as by
 * a presentation), or an open menu, dialog or popover is there to close first.
 */
export const escapeClosesPreview = (event: KeyboardEvent): boolean =>
  event.key === "Escape" &&
  !event.defaultPrevented &&
  !event.isComposing &&
  event.keyCode !== 229 &&
  document.querySelector(
    '[role="menu"], [role="dialog"], [role="alertdialog"], [data-state="open"]',
  ) === null;
