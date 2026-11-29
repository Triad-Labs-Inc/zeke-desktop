import { type ReactNode, useState } from "react";
import type { UpdatesController } from "../lib/useUpdates.ts";
import { cn } from "../lib/utils.ts";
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
 * Restart to update, the one way the window asks for it: the sidebar's
 * "Update ready" card, Settings › Updates and the account menu all use
 * this. Restarting keeps every message sent or waiting to send (the send
 * queue is on disk), but not text typed into a box and not sent, which
 * lives only in the window: with any such text it asks first
 * (`hasDrafts`); otherwise it restarts at once. Nothing restarts until the
 * person asks.
 */
export interface RestartToUpdate {
  /** Whether the question about text not sent is open. */
  readonly asking: boolean;
  readonly setAsking: (asking: boolean) => void;
  /** Restarts now, without asking. */
  readonly restart: () => Promise<unknown>;
  /** Restarts at once, or asks first when text typed and not sent would be lost. */
  readonly request: () => void;
}

/** The state and actions of one Restart to update, for a button or a menu row. */
export function useRestartToUpdate(
  updates: UpdatesController,
  hasDrafts: () => boolean,
): RestartToUpdate {
  const [asking, setAsking] = useState(false);
  const restart = () => updates.act(() => window.zeke.installUpdate());
  const request = () => {
    if (hasDrafts()) {
      setAsking(true);
    } else {
      void restart();
    }
  };
  return { asking, setAsking, restart, request };
}

/** The question asked before restarting loses text not sent. */
export function RestartQuestion({ restart }: { restart: () => Promise<unknown> }) {
  return (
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
  );
}

/**
 * The Restart to update button, with its question. The question's trigger
 * is the button itself, so the focus returns to it when the question
 * closes; a press without text not sent restarts without opening it.
 */
export function RestartToUpdateButton({
  updates,
  hasDrafts,
  className,
  children = "Restart to update",
}: {
  updates: UpdatesController;
  hasDrafts: () => boolean;
  className?: string;
  children?: ReactNode;
}) {
  const restarter = useRestartToUpdate(updates, hasDrafts);
  const changeOpen = (next: boolean) => {
    if (next) {
      restarter.request();
    } else {
      restarter.setAsking(false);
    }
  };
  return (
    <AlertDialog open={restarter.asking} onOpenChange={changeOpen}>
      <AlertDialogTrigger render={<Button className={cn(className)} />}>
        {children}
      </AlertDialogTrigger>
      <RestartQuestion restart={restarter.restart} />
    </AlertDialog>
  );
}
