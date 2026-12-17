import type { StudioApproval, StudioApprovalDecision, StudioRun } from "@zeke/shared";
import { ChevronRightIcon, RotateCcwIcon, ShieldAlertIcon } from "lucide-react";
import { useState } from "react";
import type { StudioRecoverMode } from "../../../studioIpc.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible.tsx";

/**
 * Calm 1px-bordered approval card (no colored left-border accent stripes, per
 * `06_ui-and-tokens.md`) with plain-language summary and collapsible technical
 * details underneath.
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
      return "Pending";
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
  ) => Promise<void>;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const isPending = approval.status === "pending";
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
      aria-label={`Approval: ${approval.title}`}
      className="flex min-w-0 flex-col gap-2.5 overflow-hidden rounded-xl border border-border bg-card p-4 text-[13px]/5"
    >
      <div className="flex min-w-0 items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <ShieldAlertIcon
            aria-hidden="true"
            className="mt-0.5 size-4 shrink-0 text-muted-foreground"
          />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <h2 className="font-medium wrap-anywhere text-foreground">{approval.title}</h2>
            <p className="wrap-anywhere text-muted-foreground">{approval.plainSummary}</p>
            {approval.targetPath !== null ? (
              <p className="font-mono text-[12px]/4 break-all text-muted-foreground">
                {approval.targetPath}
              </p>
            ) : null}
          </div>
        </div>

        {!isPending ? (
          <span className="shrink-0 rounded-md border border-border px-2 py-0.5 text-[11px]/4 font-medium text-muted-foreground">
            {approvalOutcomeLabel(approval)}
          </span>
        ) : null}
      </div>

      {isPending ? (
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          <Button
            type="button"
            size="md"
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
            size="md"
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
        <Collapsible open={detailsOpen} onOpenChange={setDetailsOpen}>
          <CollapsibleTrigger className="inline-flex items-center gap-1 self-start rounded-xs text-[12px]/4 text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
            <ChevronRightIcon
              aria-hidden="true"
              className={cn("size-3 transition-transform", detailsOpen && "rotate-90")}
            />
            Technical details
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <pre className="max-h-48 overflow-auto rounded-md border border-border bg-muted/40 p-2.5 font-mono text-[11px]/4 text-muted-foreground">
              {JSON.stringify(approval.technicalDetails, null, 2)}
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
  readonly onRecover: (chatId: string, runId: string, mode: StudioRecoverMode) => Promise<void>;
}) {
  return (
    <section
      aria-label="Interrupted task recovery"
      className="flex min-w-0 flex-wrap items-center justify-between gap-3 overflow-hidden rounded-xl border border-border bg-card px-4 py-3 text-[13px]/5"
    >
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        <RotateCcwIcon
          aria-hidden="true"
          className="mt-0.5 size-4 shrink-0 text-muted-foreground"
        />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <p className="font-medium text-foreground">
            This task was interrupted before it finished.
          </p>
          <p className="text-[12px]/4 wrap-anywhere text-muted-foreground">
            {run.errorMessage ??
              "Choose whether to continue from the saved session or retry the prompt."}
            {run.target.options.permissionMode !== "supervised"
              ? " Resumes in Supervised mode."
              : null}
          </p>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        <Button
          type="button"
          size="md"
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
          size="md"
          disabled={busy}
          onClick={() => {
            void onRecover(run.chatId, run.runId, "retry");
          }}
        >
          Retry
        </Button>
      </div>
    </section>
  );
}
