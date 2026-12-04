import type {
  MessageRetentionEstimateAnswerEncoded,
  MessageRetentionSaveAnswerEncoded,
} from "@zeke/shared";
import type { RetentionChoice } from "@zeke/shared/messageRetention";
import { useEffect, useState } from "react";
import {
  type RetentionPlace,
  retentionDialogBody,
  retentionDialogTitle,
} from "../lib/messageRetention.ts";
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
 * A shorter "Keep messages" asked first (issue #154): what it will delete,
 * for the workspace's choice (Settings › Messages) and a channel's (its "…"
 * menu) alike. A longer choice never opens it.
 *
 * The estimate is read only while it is open (`estimateMessageRetention`),
 * once per request; its numbers show when they come, and until then, or
 * when they cannot be read, the words say it without numbers. "Delete
 * older messages" is off while it counts, so nobody confirms a delete
 * whose size is a moment from showing, and on once the answer is in,
 * failed included: an estimate that cannot be read (offline, an older
 * server) must never block the choice, and its words still say what will
 * be deleted, without numbers. It saves; the dialog stays open, the button pending, until
 * the main process answers, and stays open saying why when it was not
 * saved.
 */

/** What the dialog asks about. A new object is a new request: the estimate is read again. */
export interface KeepMessagesRequest {
  readonly accountId: string;
  readonly workspaceId: string;
  /** The channel whose choice this is, or `null` for the workspace's. */
  readonly channelId: string | null;
  readonly place: RetentionPlace;
  /** What messages will be kept for: the estimate's `keep`. */
  readonly keep: RetentionChoice;
  /** A muted line under the body, or `null`. */
  readonly note: string | null;
  /** Saves the choice. */
  readonly save: () => Promise<MessageRetentionSaveAnswerEncoded>;
}

export function KeepMessagesDialog({
  request,
  onClose,
}: {
  /** The open request, or `null` while closed. */
  request: KeepMessagesRequest | null;
  onClose: () => void;
}) {
  const [estimate, setEstimate] = useState<{
    request: KeepMessagesRequest;
    answer: MessageRetentionEstimateAnswerEncoded;
  } | null>(null);
  const [problem, setProblem] = useState<{ request: KeepMessagesRequest; text: string } | null>(
    null,
  );

  useEffect(() => {
    let current = true;
    if (request !== null) {
      window.zeke
        .estimateMessageRetention(
          request.accountId,
          request.workspaceId,
          request.channelId,
          request.keep,
        )
        .then(
          (answer) => {
            if (current) {
              setEstimate({ request, answer });
            }
          },
          () => {
            if (current) {
              setEstimate({ request, answer: { _tag: "EstimateUnknown" } });
            }
          },
        );
    }
    return () => {
      current = false;
    };
  }, [request]);

  // Kept while it closes, so its words do not change during the close.
  const [shown, setShown] = useState(request);
  if (request !== null && request !== shown) {
    setShown(request);
  }
  const answer = estimate !== null && estimate.request === shown ? estimate.answer : undefined;
  const failed = problem !== null && problem.request === shown ? problem.text : null;

  const save = async () => {
    if (shown === null) {
      return;
    }
    const saving = shown;
    setProblem(null);
    const saved = await saving.save().catch(() => ({
      _tag: "MessageRetentionSaveAnswer" as const,
      saved: false,
      problem: null,
    }));
    if (!saved.saved) {
      setProblem({
        request: saving,
        text: saved.problem ?? "Zeke could not save how long messages are kept. Try again.",
      });
      // Rejected, the dialog stays open.
      throw new Error("not saved");
    }
  };

  const body = shown === null ? null : retentionDialogBody(shown.place, shown.keep, answer);
  return (
    <AlertDialog
      open={request !== null}
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
    >
      <AlertDialogContent className="sm:max-w-[440px]">
        <AlertDialogHeader>
          <AlertDialogTitle>
            {shown === null ? null : retentionDialogTitle(shown.place, shown.keep)}
          </AlertDialogTitle>
          <AlertDialogDescription className="text-foreground">
            {body?.amount === null || body === null ? null : (
              <span className="font-semibold">{body.amount} </span>
            )}
            {body?.rest}
          </AlertDialogDescription>
          {shown?.note === null || shown === null ? null : (
            <p className="text-[13px]/[18px] text-muted-foreground">{shown.note}</p>
          )}
          {shown !== null && answer === undefined ? (
            <p role="status" className="text-[13px]/[18px] text-muted-foreground">
              Counting…
            </p>
          ) : null}
          {failed === null ? null : (
            <p role="alert" className="text-[13px]/[18px] text-destructive">
              {failed}
            </p>
          )}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            action={save}
            disabled={shown !== null && answer === undefined}
          >
            Delete older messages
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
