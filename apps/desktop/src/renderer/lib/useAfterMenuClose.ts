import { useRef } from "react";

/**
 * Runs what a menu item chose once the menu has finished closing
 * (`onOpenChangeComplete`), so the focus is back on the menu's button
 * before a dialog or Settings takes it, and can return there after.
 * Spread `onOpenChange` and `onOpenChangeComplete` on the menu, put
 * `trigger` on its button, and call `afterClose` from an item's `onSelect`.
 */
export function useAfterMenuClose() {
  const after = useRef<(() => void) | undefined>(undefined);
  const trigger = useRef<HTMLButtonElement>(null);
  return {
    trigger,
    afterClose: (run: () => void) => {
      after.current = run;
    },
    onOpenChange: (open: boolean) => {
      // A menu opened again while it was closing never finishes that
      // close: what was to follow it must not follow a later one.
      if (open) after.current = undefined;
    },
    onOpenChangeComplete: (open: boolean) => {
      const run = after.current;
      after.current = undefined;
      if (!open && run !== undefined) {
        // The menu may give the focus back after this runs: the button
        // holds it first, so a dialog or Settings can return it there.
        trigger.current?.focus();
        run();
      }
    },
  };
}
