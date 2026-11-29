import { XIcon } from "lucide-react";
import { useId } from "react";
import type { ReleaseNotesController } from "../lib/useReleaseNotes.ts";
import type { UpdatesController } from "../lib/useUpdates.ts";
import { releaseOf } from "./release-notes.tsx";
import { Button } from "./ui/button.tsx";

/**
 * "Updated to Zeke 0.1.3", once, at the foot of the sidebar after Zeke
 * restarted into a new version (`justUpdated`), with the version's
 * headline. See what's new opens Settings › Updates › Release notes;
 * either that or Dismiss hides it for good on this computer
 * (`dismissUpdatedNotice`). While an update is ready, "Update ready" shows
 * in its place.
 */
export function UpdatedNotice({
  releaseNotes,
  updates,
  onSeeWhatsNew,
}: {
  releaseNotes: ReleaseNotesController;
  updates: UpdatesController;
  onSeeWhatsNew: () => void;
}) {
  const headingId = useId();
  const { view, act } = releaseNotes;
  const updateStatus = updates.view?.status;
  if (view?.justUpdated !== true || updateStatus === "ready" || updateStatus === "restarting") {
    return null;
  }
  const headline = releaseOf(view, view.runningVersion)?.headline;
  const dismiss = () => act(() => window.zeke.dismissUpdatedNotice());
  return (
    <section
      aria-labelledby={headingId}
      className="flex flex-col gap-2 rounded-md border border-sidebar-border bg-background p-3"
    >
      <div className="flex items-start gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h3 id={headingId} className="font-medium text-sidebar-foreground">
            Updated to Zeke {view.runningVersion}
          </h3>
          {headline === undefined ? null : (
            <p className="text-[13px]/4 text-muted-foreground">{headline}</p>
          )}
        </div>
        <Button
          variant="ghost"
          size="icon"
          className="-mt-1 -mr-1 size-6"
          aria-label="Dismiss"
          onClick={dismiss}
        >
          <XIcon aria-hidden="true" />
        </Button>
      </div>
      <Button
        variant="outline"
        className="w-full"
        onClick={() => {
          onSeeWhatsNew();
          void dismiss();
        }}
      >
        See what's new
      </Button>
    </section>
  );
}
