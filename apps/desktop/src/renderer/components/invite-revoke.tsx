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
 * Revoke on an invite of the Invite page, asking first. `onRevoke` resolves
 * to whether it worked; the dialog stays open, its button pending, until it
 * does.
 */
export function RevokeInviteButton({
  label,
  title,
  disabled = false,
  onRevoke,
}: {
  /** The button's accessible name, which says which invite. */
  label: string;
  /** The confirmation's question. */
  title: string;
  disabled?: boolean;
  onRevoke: () => Promise<boolean>;
}) {
  return (
    <AlertDialog>
      <AlertDialogTrigger
        render={
          <Button variant="ghost" disabled={disabled} focusableWhenDisabled aria-label={label} />
        }
      >
        Revoke
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>
            Nobody can join with it after this. People who already joined stay.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" action={onRevoke}>
            Revoke
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
