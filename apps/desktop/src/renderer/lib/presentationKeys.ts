/** What a key does while presenting, in the window and in presenter view alike. */
export type PresentationKeyAction = "next" | "previous" | "first" | "last" | "end";

/**
 * Arrow keys, Page Up and Down, Space and Return move between slides; Home
 * and End go to the first and last; Escape ends. A key held with ⌘, ⌃ or
 * ⌥ does nothing here.
 */
export const presentationKeyAction = (
  event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey">,
): PresentationKeyAction | null => {
  if (event.key === "Escape") {
    return "end";
  }
  if (event.metaKey || event.ctrlKey || event.altKey) {
    return null;
  }
  switch (event.key) {
    case "ArrowRight":
    case "ArrowDown":
    case "PageDown":
    case " ":
    case "Enter":
      return "next";
    case "ArrowLeft":
    case "ArrowUp":
    case "PageUp":
    case "Backspace":
      return "previous";
    case "Home":
      return "first";
    case "End":
      return "last";
    default:
      return null;
  }
};
