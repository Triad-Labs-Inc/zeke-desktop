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

/**
 * The workspace a confirmation is about, taken when it opens: a selection
 * that moves while it is open never turns it on another workspace (the
 * main process then refuses, since the workspace is no longer on screen).
 */
export interface SlackDialogTarget {
  readonly accountId: string;
  readonly workspaceId: string;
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
  target: SlackDialogTarget | null;
  slack: SlackController;
  onClose: () => void;
  finalFocus: () => HTMLElement | null;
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
          <AlertDialogTitle>Disconnect your Slack account?</AlertDialogTitle>
          <AlertDialogDescription>
            Zeke stops posting to Slack as you. You can still read linked channels, but not write in
            them.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            action={() =>
              target === null
                ? Promise.resolve(false)
                : slack.act(() =>
                    window.zeke.disconnectOwnSlack(target.accountId, target.workspaceId),
                  )
            }
          >
            Disconnect
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
