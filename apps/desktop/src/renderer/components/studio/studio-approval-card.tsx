import type { StudioApproval, StudioApprovalDecision, StudioRun } from "@zeke/shared";
import { ChevronRightIcon, RotateCcwIcon, ShieldAlertIcon } from "lucide-react";
import { useState } from "react";
import type { StudioRecoverMode } from "../../../studioIpc.ts";
import { withHiddenShown } from "../../lib/shownText.ts";
import { isStudioThreadSettled } from "../../lib/studioSettled.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible.tsx";
import {
  studioCardClass,
  studioCardDetailClass,
  studioCardTitleClass,
  studioStrongCardClass,
} from "./studio-card.tsx";

/**
 * What an agent asks to do, in plain words, with the technical details folded
 * underneath. Its edge is the stronger one only while it waits for an answer.
 */
const approvalOutcomeLabel = (approval: StudioApproval): string => {
  if (approval.decision === "approved") {
    return "Allowed";
  }
  if (approval.decision === "denied") {
    return "Declined";
  }
  switch (approval.status) {
    case "orphaned":
      return "Interrupted";
    case "expired":
      return "Expired";
    case "cancelled":
      return "Cancelled";
    case "settled":
    case "decided":
      return "Completed";
    case "pending":
      return "Not answered";
    default:
      return "Completed";
  }
};

export function StudioApprovalCard({
  approval,
  onDecide,
}: {
  readonly approval: StudioApproval;
  readonly onDecide: (
    runId: string,
    approvalId: string,
    decision: StudioApprovalDecision,
  ) => Promise<boolean>;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  // An app's name and its tool's, which both come from its server, when connections are off.
  const title = withHiddenShown(approval.title);
  const isSettled = useStudioStore((s) => isStudioThreadSettled(s, approval.chatId));
  const isPending = approval.status === "pending" && !isSettled;
  const hasTechnicalDetails =
    approval.technicalDetails !== null && Object.keys(approval.technicalDetails).length > 0;

  const decide = async (decision: StudioApprovalDecision) => {
    setSubmitting(true);
    try {
      await onDecide(approval.runId, approval.approvalId, decision);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section
      aria-label={`Approval: ${title}`}
      className={cn(
        "flex flex-col gap-3 px-4 py-3.5 @max-2xs:px-3",
        isPending ? studioStrongCardClass : studioCardClass,
      )}
    >
      <div className="flex min-w-0 items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <ShieldAlertIcon
            aria-hidden="true"
            className="mt-0.5 size-4 shrink-0 text-muted-foreground"
          />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <h2 className={cn("wrap-anywhere", studioCardTitleClass)}>{title}</h2>
            <p className={cn("wrap-anywhere", studioCardDetailClass)}>
              {withHiddenShown(approval.plainSummary)}
            </p>
            {approval.targetPath !== null ? (
              <p className="font-mono text-xs break-all text-muted-foreground">
                {approval.targetPath}
              </p>
            ) : null}
          </div>
        </div>

        {!isPending ? (
          <span className={cn("shrink-0", studioCardDetailClass)}>
            {approvalOutcomeLabel(approval)}
          </span>
        ) : null}
      </div>

      {isPending ? (
        <div className="flex flex-wrap items-center gap-2 pl-7 @max-2xs:pl-0">
          <Button
            type="button"
            disabled={submitting}
            onClick={() => {
              void decide("approved");
            }}
          >
            Allow
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={submitting}
            onClick={() => {
              void decide("denied");
            }}
          >
            Decline
          </Button>
        </div>
      ) : null}

      {hasTechnicalDetails ? (
        <Collapsible
          open={detailsOpen}
          onOpenChange={setDetailsOpen}
          className="pl-7 @max-2xs:pl-0"
        >
          <CollapsibleTrigger className="inline-flex min-h-6 items-center gap-1 self-start rounded-xs text-xs text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
            <ChevronRightIcon
              aria-hidden="true"
              className={cn("size-3 transition-transform", detailsOpen && "rotate-90")}
            />
            Technical details
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <pre className="max-h-48 overflow-auto rounded-lg bg-card-fill p-3 font-mono text-xs text-muted-foreground">
              {withHiddenShown(JSON.stringify(approval.technicalDetails, null, 2))}
            </pre>
          </CollapsiblePanel>
        </Collapsible>
      ) : null}
    </section>
  );
}

/**
 * Explicit recovery banner shown when a task was interrupted (crash, quit, or
 * sleep stall). Studio never auto-restarts interrupted tasks.
 */
export function StudioInterruptedBanner({
  run,
  busy,
  onRecover,
}: {
  readonly run: StudioRun;
  readonly busy: boolean;
  /** Missing in a settled thread, which only says what happened. */
  readonly onRecover:
    ((chatId: string, runId: string, mode: StudioRecoverMode) => Promise<void>) | undefined;
}) {
  const detail =
    run.errorMessage ??
    (onRecover === undefined
      ? null
      : "Choose whether to continue from the saved session or retry the prompt.");
  return (
    <section
      aria-label="Interrupted task recovery"
      className={cn(
        studioStrongCardClass,
        "flex flex-wrap items-center justify-between gap-3 px-4 py-3.5",
      )}
    >
      <div className="flex min-w-0 flex-1 basis-56 items-start gap-3">
        <RotateCcwIcon
          aria-hidden="true"
          className="mt-0.5 size-4 shrink-0 text-muted-foreground"
        />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <p className={studioCardTitleClass}>This task was interrupted before it finished.</p>
          {detail === null ? null : (
            <p className={cn("wrap-anywhere", studioCardDetailClass)}>
              {detail}
              {onRecover !== undefined && run.target.options.permissionMode !== "supervised"
                ? " Resumes in Supervised mode."
                : null}
            </p>
          )}
        </div>
      </div>

      {onRecover === undefined ? null : (
        <div className="ml-auto flex shrink-0 items-center gap-2">
          <Button
            type="button"
            disabled={busy}
            onClick={() => {
              void onRecover(run.chatId, run.runId, "continue");
            }}
          >
            Continue
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => {
              void onRecover(run.chatId, run.runId, "retry");
            }}
          >
            Retry
          </Button>
        </div>
      )}
    </section>
  );
}
