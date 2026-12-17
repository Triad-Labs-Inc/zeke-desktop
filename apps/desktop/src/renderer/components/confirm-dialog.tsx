import { type ReactNode, useState } from "react";
import { Notice } from "./notice.tsx";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./ui/alert-dialog.tsx";

/** What a confirmation asks: its words and what its button does. */
export interface Confirmation {
  readonly title: string;
  readonly description: ReactNode;
  /** More under the description, such as who loses access (A6b). */
  readonly body?: ReactNode;
  readonly confirmLabel: string;
  readonly destructive?: boolean;
  /** The confirm button can't be pressed yet, such as while who loses access is still read. */
  readonly disabled?: boolean;
  /** `null` once done (the dialog closes), else the sentence that says why not (it stays open). */
  readonly onConfirm: () => Promise<string | null>;
}

/**
 * Asks once before a change that takes someone's access away or deletes
 * something (boards A5, A6b, deleting a Space, a doc or a folder):
 * `confirmation` open, or `null` closed. A refusal keeps it open with the
 * server's sentence.
 */
export function ConfirmDialog({
  confirmation,
  onClose,
}: {
  confirmation: Confirmation | null;
  onClose: () => void;
}) {
  // Kept while the dialog closes, so its words never change under the animation.
  const [shown, setShown] = useState(confirmation);
  if (confirmation !== null && confirmation !== shown) {
    setShown(confirmation);
  }
  const target = confirmation ?? shown;
  // A refusal's sentence shows until the dialog closes; each opening starts without one.
  const [failure, setFailure] = useState<string | null>(null);
  const open = confirmation !== null;
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setFailure(null);
  }
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          onClose();
        }
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{target?.title}</AlertDialogTitle>
          <AlertDialogDescription>{target?.description}</AlertDialogDescription>
        </AlertDialogHeader>
        {target?.body}
        <Notice text={failure} />
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant={target?.destructive === false ? "default" : "destructive"}
            disabled={target?.disabled === true}
            action={async () => {
              if (target === null || target.disabled === true) {
                return;
              }
              setFailure(null);
              const error = await target.onConfirm();
              if (error !== null) {
                setFailure(error);
                // A rejected action keeps the dialog open, its sentence showing.
                throw new Error(error);
              }
            }}
          >
            {target?.confirmLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
