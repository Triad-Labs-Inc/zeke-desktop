/** Whether a key press belongs to a text field, so editor shortcuts leave it alone. */
export const isEditableTarget = (target: EventTarget | null): boolean =>
  (target instanceof HTMLElement && target.isContentEditable) ||
  (target instanceof Element &&
    target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]') !==
      null);
