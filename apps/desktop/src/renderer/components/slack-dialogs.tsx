import { useId, useState } from "react";
import type { SlackController } from "../lib/useSlack.ts";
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
import { Checkbox } from "./ui/checkbox.tsx";

/**
 * The workspace a confirmation is about, taken when it opens: a selection
 * that moves while it is open never turns it on another workspace (the
 * main process then refuses, since the workspace is no longer on screen).
 */
export interface SlackDialogTarget {
  readonly accountId: string;
  readonly workspaceId: string;
}

/** Own-account disconnect target, capturing whether personal DM sync was active when opened. */
export interface DisconnectOwnSlackTarget extends SlackDialogTarget {
  readonly hasActiveDmSync?: boolean;
}

/**
 * Shared unchecked-by-default checkbox for removing Slack DM copies from
 * Zeke when stopping DM sync or disconnecting one's Slack account.
 */
export function RemoveCopiesCheckbox({
  checked,
  onCheckedChange,
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  const checkboxId = useId();
  const helpId = useId();
  return (
    <label htmlFor={checkboxId} className="flex items-start gap-2.5 pt-1">
      <Checkbox
        id={checkboxId}
        checked={checked}
        onCheckedChange={(next) => onCheckedChange(next === true)}
        aria-describedby={helpId}
        className="mt-0.5"
      />
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="text-sm/5 font-medium">Also remove the copies from Zeke</span>
        <span id={helpId} className="text-xs/[18px] text-muted-foreground">
          Only from conversations nobody else in them brought in. Your messages stay in Slack.
        </span>
      </span>
    </label>
  );
}

/**
 * Disconnect Slack's confirmation, for the workspace it opened on
 * (`target`, `null` while closed). `onDisconnected` hears whether it went.
 */
export function DisconnectSlackDialog({
  target,
  slack,
  onClose,
  finalFocus,
  beforeDisconnect,
  afterDisconnect,
}: {
  target: SlackDialogTarget | null;
  slack: SlackController;
  onClose: () => void;
  finalFocus: () => HTMLElement | null;
  /** Just before the disconnect goes. */
  beforeDisconnect: () => void;
  /** Whether it went. */
  afterDisconnect: (done: boolean) => void;
}) {
  return (
    <AlertDialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <AlertDialogContent finalFocus={finalFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>Disconnect Slack?</AlertDialogTitle>
          <AlertDialogDescription>
            Every linked channel stops syncing. Nothing already in Zeke is removed. You can connect
            again later and turn channels back on.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            action={async () => {
              if (target === null) return false;
              beforeDisconnect();
              const done = await slack.act(() =>
                window.zeke.disconnectSlack(target.accountId, target.workspaceId),
              );
              afterDisconnect(done);
              return done;
            }}
          >
            Disconnect
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** "Disconnect your Slack account?", for the workspace it opened on (`target`). */
export function DisconnectOwnSlackDialog({
  target,
  slack,
  onClose,
  finalFocus,
}: {
  target: DisconnectOwnSlackTarget | null;
  slack: SlackController;
  onClose: () => void;
  finalFocus: () => HTMLElement | null;
}) {
  const [removeCopies, setRemoveCopies] = useState(false);
  const hasActiveDmSync = target?.hasActiveDmSync === true;
  return (
    <AlertDialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open) {
          setRemoveCopies(false);
          onClose();
        }
      }}
    >
      <AlertDialogContent finalFocus={finalFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>Disconnect your Slack account?</AlertDialogTitle>
          <AlertDialogDescription>
            {hasActiveDmSync
              ? "Zeke stops posting to Slack as you and stops bringing your direct messages. You can still read linked channels, but not write in them."
              : "Zeke stops posting to Slack as you. You can still read linked channels, but not write in them."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {hasActiveDmSync ? (
          <RemoveCopiesCheckbox checked={removeCopies} onCheckedChange={setRemoveCopies} />
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            action={async () => {
              if (target === null) return false;
              const done = await slack.act(() =>
                window.zeke.disconnectOwnSlack(
                  target.accountId,
                  target.workspaceId,
                  hasActiveDmSync && removeCopies,
                ),
              );
              if (done) {
                setRemoveCopies(false);
              }
              return done;
            }}
          >
            Disconnect
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
