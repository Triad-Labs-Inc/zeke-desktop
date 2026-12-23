import { useEffect, useEffectEvent } from "react";
import { isEditableTarget } from "./editableTarget.ts";
import { escapeClosesPreview } from "./previewEscape.ts";

/**
 * Escape goes back from an older version to the current document, as it
 * closes a file preview, unless a field has it or a menu, dialog (a
 * presentation is one) or popover is open to close first.
 */
export function useEscapeToGoBack(onBack: () => void) {
  const goBack = useEffectEvent(onBack);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!escapeClosesPreview(event) || isEditableTarget(event.target)) return;
      event.preventDefault();
      goBack();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}
