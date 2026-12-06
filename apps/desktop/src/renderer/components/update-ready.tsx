import { CircleArrowUpIcon } from "lucide-react";
import { useId } from "react";
import type { UpdatesController } from "../lib/useUpdates.ts";
import { RestartToUpdateButton } from "./restart-to-update.tsx";

/**
 * The compact card at the sidebar's foot (`SidebarFoot`): "Update ready"
 * and "Updated to". A hairline and the faintest shadow lift it off the
 * sidebar in both themes.
 */
export const sidebarCardClass =
  "flex flex-col gap-2 rounded-md border border-sidebar-border bg-background px-3 py-2.5 shadow-xs";

/** The heading of a card at the sidebar's foot. */
export const sidebarCardHeadingClass = "text-[13px]/[18px] font-semibold text-sidebar-foreground";

/**
 * "Update ready" and Restart to update, at the foot of the sidebar on every
 * page (`SidebarFoot`), while the main process has a newer version downloaded and checked.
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
    <section aria-labelledby={headingId} className={sidebarCardClass}>
      <div className="flex flex-col gap-0.5">
        <div className="flex items-center gap-1.5">
          <CircleArrowUpIcon aria-hidden="true" className="size-3.5 shrink-0 text-clay" />
          <h3 id={headingId} className={sidebarCardHeadingClass}>
            Update ready
          </h3>
        </div>
        <p className="text-xs/4 text-muted-foreground">
          Zeke {view.newVersion} is ready to install.
        </p>
      </div>
      {notice === null ? null : (
        <p role="status" className="text-xs/4 text-muted-foreground">
          {notice}
        </p>
      )}
      {view.status === "restarting" ? (
        <p role="status" className="text-xs/4 text-muted-foreground">
          Restarting…
        </p>
      ) : (
        <RestartToUpdateButton
          updates={updates}
          hasDrafts={hasDrafts}
          className="h-[30px] w-full"
        />
      )}
    </section>
  );
}
