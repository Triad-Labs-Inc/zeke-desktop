import { useId, useState } from "react";
import type { UpdatesController } from "../lib/useUpdates.ts";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "./ui/alert-dialog.tsx";
import { Button } from "./ui/button.tsx";

/**
 * "Update ready" and Restart to update, at the foot of the sidebar on every
 * page, while the main process has a newer version downloaded and checked.
 * Nothing restarts until the person asks; they can ignore it for as long as
 * they like. Restarting keeps every message sent or waiting to send (the
 * send queue is on disk), but not text typed into a box and not sent,
 * which lives only in the window: with any such text the button asks first
 * (`hasDrafts`). Why a restart did not happen shows as a quiet line: in the
 * card when the update is still ready, in its place otherwise.
 */
export function UpdateReady({
  updates,
  hasDrafts,
}: {
  updates: UpdatesController;
  hasDrafts: () => boolean;
}) {
  const headingId = useId();
  const [asking, setAsking] = useState(false);
  const { view, notice } = updates;
  const restart = () => updates.act(() => window.zeke.installUpdate());

  const changeOpen = (next: boolean) => {
    if (!next) {
      setAsking(false);
    } else if (hasDrafts()) {
      setAsking(true);
    } else {
      void restart();
    }
  };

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
        <AlertDialog open={asking} onOpenChange={changeOpen}>
          <AlertDialogTrigger render={<Button className="w-full" />}>
            Restart to update
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Restart to update?</AlertDialogTitle>
              <AlertDialogDescription>
                Text you have typed but not sent will be lost.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Not now</AlertDialogCancel>
              <AlertDialogAction action={restart}>Restart</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </section>
  );
}
