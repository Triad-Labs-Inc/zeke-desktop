/**
 * The attribute on a media node view's own controls (buttons, fields,
 * handles): ProseMirror leaves their events alone, so Backspace in a
 * caption never deletes the block and a click on a button never selects it.
 */
export const mediaControlAttr = { "data-media-control": "" } as const;

/** A node view's `stopEvent`: true for events from inside a media control. */
export const stopNodeViewEvent = ({ event }: { readonly event: Event }): boolean =>
  event.target instanceof Element && event.target.closest("[data-media-control]") !== null;
