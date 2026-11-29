import { useId } from "react";
import type { UpdatesController } from "../lib/useUpdates.ts";
import { RestartToUpdateButton } from "./restart-to-update.tsx";

/**
 * "Update ready" and Restart to update, at the foot of the sidebar on every
 * page, while the main process has a newer version downloaded and checked.
 * Nothing restarts until the person asks; they can ignore it for as long as
 * they like. The button asks first when text typed and not sent would be
 * lost (`RestartToUpdateButton`). Why a restart did not happen shows as a
 * quiet line: in the card when the update is still ready, in its place
 * otherwise.
 */
export function UpdateReady({
  updates,
  hasDrafts,
}: {
  updates: UpdatesController;
  hasDrafts: () => boolean;
}) {
  const headingId = useId();
  const { view, notice } = updates;

  if (view?.status !== "ready" && view?.status !== "restarting") {
    return notice === null ? null : (
      <p role="status" className="px-2 text-[13px]/4 text-muted-foreground">
        {notice}
      </p>
    );
  }
  return (
    <section
      aria-labelledby={headingId}
      className="flex flex-col gap-2 rounded-md border border-sidebar-border bg-background p-3"
    >
      <div className="flex flex-col gap-0.5">
        <h3 id={headingId} className="font-medium text-sidebar-foreground">
          Update ready
        </h3>
        <p className="text-[13px]/4 text-muted-foreground">
          Zeke {view.newVersion} is ready to install.
        </p>
      </div>
      {notice === null ? null : (
        <p role="status" className="text-[13px]/4 text-muted-foreground">
          {notice}
        </p>
      )}
      {view.status === "restarting" ? (
        <p role="status" className="text-[13px]/4 text-muted-foreground">
          Restarting…
        </p>
      ) : (
        <RestartToUpdateButton updates={updates} hasDrafts={hasDrafts} className="w-full" />
      )}
    </section>
  );
}
