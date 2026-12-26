import { type ReactNode, useState } from "react";
import type { UpdatesController } from "../lib/useUpdates.ts";
import type { WindowDrafts } from "../lib/windowDrafts.ts";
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
 * this. Restarting keeps every message sent or waiting to send, and what is
 * typed and not sent: both are on the disk. It asks first only when
 * something would really be lost: text the disk did not take, or files
 * attached in a box, which live only as long as the app runs. Nothing
 * restarts until the person asks.
 */
export interface RestartToUpdate {
  /** What restarting would lose, while the question about it is open. */
  readonly losing: Losing | null;
  readonly stopAsking: () => void;
  /** Restarts now, without asking. */
  readonly restart: () => Promise<unknown>;
  /** Restarts at once, or asks first when something would be lost. */
  readonly request: () => Promise<void>;
}

/** What a person began and a restart would lose. */
export interface Losing {
  readonly text: boolean;
  readonly files: boolean;
}

const hasFilesAttached = () =>
  window.zeke.getAttachments().then(
    ({ drafts }) => drafts.some(({ attachments }) => attachments.length > 0),
    () => false,
  );

const losingWords = ({ text, files }: Losing) =>
  text && files
    ? "Text and files you have not sent will be lost."
    : files
      ? "Files you have attached but not sent will be lost."
      : "Text you have typed but not sent will be lost.";

/** The state and actions of one Restart to update, for a button or a menu row. */
export function useRestartToUpdate(
  updates: UpdatesController,
  drafts: WindowDrafts,
): RestartToUpdate {
  const [losing, setLosing] = useState<Losing | null>(null);
  const restart = () => updates.act(() => window.zeke.installUpdate());
  const request = async () => {
    const files = await hasFilesAttached();
    await drafts.tellAll();
    const text = drafts.wouldLoseText();
    if (text || files) {
      setLosing({ text, files });
    } else {
      void restart();
    }
  };
  return { losing, stopAsking: () => setLosing(null), restart, request };
}

/** The question asked before restarting loses what was not sent. */
export function RestartQuestion({ restarter }: { restarter: RestartToUpdate }) {
  // The words stay as they are while the question closes.
  const [shown, setShown] = useState(restarter.losing);
  if (restarter.losing !== null && restarter.losing !== shown) {
    setShown(restarter.losing);
  }
  return (
    <AlertDialogContent>
      <AlertDialogHeader>
        <AlertDialogTitle>Restart to update?</AlertDialogTitle>
        <AlertDialogDescription>
          {shown === null ? null : losingWords(shown)}
        </AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel>Not now</AlertDialogCancel>
        <AlertDialogAction action={restarter.restart}>Restart</AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  );
}

/**
 * The Restart to update button, with its question. The question's trigger
 * is the button itself, so the focus returns to it when the question
 * closes; a press with nothing to lose restarts without opening it.
 */
export function RestartToUpdateButton({
  updates,
  drafts,
  className = "",
  children = "Restart to update",
}: {
  updates: UpdatesController;
  drafts: WindowDrafts;
  className?: string;
  children?: ReactNode;
}) {
  const restarter = useRestartToUpdate(updates, drafts);
  const changeOpen = (next: boolean) => {
    if (next) {
      void restarter.request();
    } else {
      restarter.stopAsking();
    }
  };
  return (
    <AlertDialog open={restarter.losing !== null} onOpenChange={changeOpen}>
      <AlertDialogTrigger render={<Button className={className} />}>{children}</AlertDialogTrigger>
      <RestartQuestion restarter={restarter} />
    </AlertDialog>
  );
}
