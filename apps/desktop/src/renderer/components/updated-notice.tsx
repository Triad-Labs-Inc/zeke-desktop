import { XIcon } from "lucide-react";
import { useId, useRef } from "react";
import type { ReleaseNotesController } from "../lib/useReleaseNotes.ts";
import type { UpdatesController } from "../lib/useUpdates.ts";
import { releaseOf } from "./release-notes.tsx";
import { Button } from "./ui/button.tsx";
import { sidebarCardClass, sidebarCardHeadingClass } from "./update-ready.tsx";

/**
 * "Updated to Zeke 0.1.3", once, at the foot of the sidebar after Zeke
 * restarted into a new version (`justUpdated`), with the version's
 * headline. See what's new opens Settings › Updates › Release notes,
 * which, like Dismiss, hides it for good on this computer
 * (`dismissUpdatedNotice`; the page calls it when it shows). While an
 * update is ready, "Update ready" shows in its place (`SidebarFoot`).
 */
export function UpdatedNotice({
  releaseNotes,
  updates,
  onSeeWhatsNew,
  focusWhenGone,
}: {
  releaseNotes: ReleaseNotesController;
  updates: UpdatesController;
  onSeeWhatsNew: () => void;
  /** What takes the focus when Dismiss had it and the card goes. */
  focusWhenGone: () => HTMLElement | null;
}) {
  const headingId = useId();
  const dismissButton = useRef<HTMLButtonElement>(null);
  const { view, act } = releaseNotes;
  const updateStatus = updates.view?.status;
  if (view?.justUpdated !== true || updateStatus === "ready" || updateStatus === "restarting") {
    return null;
  }
  const headline = releaseOf(view, view.runningVersion)?.headline;
  const dismiss = async () => {
    const next = await act(() => window.zeke.dismissUpdatedNotice());
    // The card goes with its button: keep the focus off the page's body.
    const focused = document.activeElement;
    if (
      next?.justUpdated === false &&
      (focused === dismissButton.current || focused === null || focused === document.body)
    ) {
      focusWhenGone()?.focus();
    }
  };
  return (
    <section aria-labelledby={headingId} className={sidebarCardClass}>
      <div className="flex items-start gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h3 id={headingId} className={sidebarCardHeadingClass}>
            Updated to Zeke {view.runningVersion}
          </h3>
          {headline === undefined ? null : (
            <p className="text-xs/4 text-muted-foreground">{headline}</p>
          )}
        </div>
        <Button
          ref={dismissButton}
          variant="ghost"
          size="icon"
          className="-mt-1 -mr-1 size-6"
          aria-label="Dismiss"
          onClick={dismiss}
        >
          <XIcon aria-hidden="true" />
        </Button>
      </div>
      <Button variant="outline" className="h-[30px] w-full" onClick={onSeeWhatsNew}>
        See what's new
      </Button>
    </section>
  );
}
