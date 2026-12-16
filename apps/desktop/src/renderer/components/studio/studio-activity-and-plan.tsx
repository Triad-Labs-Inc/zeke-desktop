import type { StudioActivityItem, StudioPlan, StudioRun } from "@zeke/shared";
import { isTerminalRunStatus } from "@zeke/shared/studioState";
import {
  CheckCircle2Icon,
  ChevronRightIcon,
  CircleDashedIcon,
  Loader2Icon,
  XCircleIcon,
} from "lucide-react";
import { useState } from "react";
import { cn } from "../../lib/utils.ts";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible.tsx";

const formatActivityDuration = (
  startedAt: string,
  finishedAt: string | null | undefined,
): string | null => {
  if (finishedAt === undefined || finishedAt === null) {
    return null;
  }
  const startMs = Date.parse(startedAt);
  const endMs = Date.parse(finishedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
    return null;
  }
  const totalSeconds = Math.round((endMs - startMs) / 1000);
  if (totalSeconds < 1) {
    return "<1s";
  }
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
};

const compactLiveDetail = (detail: string | null | undefined): string | null => {
  if (detail === undefined || detail === null) {
    return null;
  }
  const firstLine = detail
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return firstLine !== undefined && firstLine.length > 0 ? firstLine : null;
};

/**
 * Live Activity status, expandable Activity History, and optional harness-emitted
 * Plan card. Studio NEVER synthesizes plans or progress checklists: the Plan
 * section renders solely when the harness reported structured plan steps.
 */
export function StudioActivityAndPlan({
  run,
  activities,
}: {
  readonly run: StudioRun;
  readonly activities: ReadonlyArray<StudioActivityItem>;
}) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const isWorking = !isTerminalRunStatus(run.status);
  const isFailed = run.status === "failed";
  const isCancelled = run.status === "cancelled";
  const isInterrupted = run.status === "interrupted";
  const latestActivity =
    (isWorking ? activities.findLast((item) => item.status === "running") : undefined) ??
    activities.at(-1);
  const liveDetail =
    isWorking && run.status !== "waiting_approval" && run.status !== "queued"
      ? compactLiveDetail(latestActivity?.detail)
      : null;
  const hasPlan = run.plan !== null && run.plan.steps.length > 0;

  if (!isWorking && !isFailed && activities.length === 0 && !hasPlan) {
    return null;
  }

  const liveHeadline =
    run.status === "waiting_approval"
      ? "Waiting for your approval"
      : run.status === "queued"
        ? "Queued…"
        : run.status === "cancelling"
          ? "Stopping…"
          : latestActivity !== undefined
            ? latestActivity.title
            : "Working…";

  const stepSummary = `${activities.length} ${activities.length === 1 ? "step" : "steps"}`;
  const completedHeadline = isFailed
    ? activities.length > 0
      ? `Failed · ${stepSummary}`
      : "Failed"
    : isCancelled
      ? `Stopped · ${stepSummary}`
      : isInterrupted
        ? `Interrupted · ${stepSummary}`
        : stepSummary;

  return (
    <div className="flex min-w-0 flex-col gap-2">
      {isWorking || activities.length > 0 ? (
        <Collapsible open={historyOpen} onOpenChange={setHistoryOpen}>
          <div className="flex min-w-0 items-center gap-2 text-[12px]/4 text-muted-foreground">
            {isWorking ? (
              <Loader2Icon aria-hidden="true" className="size-3.5 shrink-0 animate-spin" />
            ) : isFailed ? (
              <XCircleIcon aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />
            ) : isCancelled || isInterrupted ? (
              <CircleDashedIcon aria-hidden="true" className="size-3.5 shrink-0" />
            ) : (
              <CheckCircle2Icon aria-hidden="true" className="size-3.5 shrink-0" />
            )}
            <span
              role={isWorking ? "status" : undefined}
              aria-live={isWorking ? "polite" : undefined}
              className="min-w-0 truncate font-medium text-foreground/90"
            >
              {isWorking ? liveHeadline : completedHeadline}
            </span>
            {activities.length > 0 ? (
              <CollapsibleTrigger className="ml-auto inline-flex shrink-0 items-center gap-1 rounded-xs px-1.5 py-0.5 text-[12px]/4 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
                <ChevronRightIcon
                  aria-hidden="true"
                  className={cn("size-3 transition-transform", historyOpen && "rotate-90")}
                />
                Activity history
              </CollapsibleTrigger>
            ) : null}
          </div>

          {liveDetail !== null && !historyOpen ? (
            <p
              data-studio-live-activity-detail="true"
              className="truncate pl-5.5 font-mono text-[11px]/4 text-muted-foreground"
            >
              {liveDetail}
            </p>
          ) : null}

          {activities.length > 0 ? (
            <CollapsiblePanel>
              <ul className="flex flex-col gap-1.5 rounded-lg border border-border bg-muted/30 px-3 py-2 text-[12px]/4">
                {activities.map((item) => {
                  const duration = formatActivityDuration(item.startedAt, item.finishedAt);
                  const detail =
                    item.detail !== undefined &&
                    item.detail !== null &&
                    item.detail.trim().length > 0
                      ? item.detail.trim()
                      : null;
                  const statusLabel =
                    item.status === "running" && isWorking
                      ? "Running"
                      : item.status === "failed" || (item.status === "running" && isFailed)
                        ? "Failed"
                        : item.status === "running" && (isCancelled || isInterrupted)
                          ? "Stopped"
                          : "Completed";
                  return (
                    <li key={item.id} className="flex min-w-0 flex-col gap-1 text-muted-foreground">
                      <div className="flex min-w-0 items-start gap-2">
                        {item.status === "running" && isWorking ? (
                          <Loader2Icon
                            aria-hidden="true"
                            className="mt-0.5 size-3 shrink-0 animate-spin"
                          />
                        ) : item.status === "failed" || (item.status === "running" && isFailed) ? (
                          <XCircleIcon
                            aria-hidden="true"
                            className="mt-0.5 size-3 shrink-0 text-destructive"
                          />
                        ) : item.status === "running" && (isCancelled || isInterrupted) ? (
                          <CircleDashedIcon aria-hidden="true" className="mt-0.5 size-3 shrink-0" />
                        ) : (
                          <CheckCircle2Icon aria-hidden="true" className="mt-0.5 size-3 shrink-0" />
                        )}
                        <span className="sr-only">{statusLabel}:</span>
                        <span className="min-w-0 flex-1 wrap-anywhere text-foreground/85">
                          {item.title}
                        </span>
                        {duration !== null ? (
                          <span className="shrink-0 font-mono text-[11px]/4 text-muted-foreground/80">
                            {duration}
                          </span>
                        ) : null}
                      </div>
                      {detail !== null ? (
                        <pre
                          data-studio-activity-detail="true"
                          className="max-h-24 overflow-y-auto pl-5 font-mono text-[11px]/4 wrap-anywhere whitespace-pre-wrap text-muted-foreground"
                        >
                          {detail}
                        </pre>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </CollapsiblePanel>
          ) : null}
        </Collapsible>
      ) : null}

      {isFailed ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-border bg-card px-3.5 py-2.5 text-[13px]/5 text-foreground"
        >
          <XCircleIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-destructive" />
          <p className="min-w-0 flex-1 wrap-anywhere">
            {run.errorMessage !== null && run.errorMessage.trim().length > 0
              ? run.errorMessage
              : "This task failed before completing."}
          </p>
        </div>
      ) : null}

      {hasPlan ? <AgentPlanCard plan={run.plan} isWorking={isWorking} isFailed={isFailed} /> : null}
    </div>
  );
}

function AgentPlanCard({
  plan,
  isWorking,
  isFailed,
}: {
  readonly plan: StudioPlan;
  readonly isWorking: boolean;
  readonly isFailed: boolean;
}) {
  return (
    <section
      aria-label="Plan"
      className="rounded-lg border border-border bg-card px-3.5 py-2.5 text-[13px]/5"
    >
      <h2 className="mb-1.5 text-[11px]/4 font-medium tracking-[0.04em] text-muted-foreground uppercase">
        Plan
      </h2>
      <ul className="flex flex-col gap-1.5">
        {plan.steps.map((step) => {
          const stepStatusLabel =
            step.status === "completed"
              ? "Completed"
              : step.status === "in_progress" && isWorking
                ? "In progress"
                : step.status === "failed" || (step.status === "in_progress" && isFailed)
                  ? "Failed"
                  : "Pending";
          return (
            <li key={step.id} className="flex min-w-0 items-start gap-2">
              {step.status === "completed" ? (
                <CheckCircle2Icon
                  aria-hidden="true"
                  className="mt-0.5 size-3.5 shrink-0 text-online"
                />
              ) : step.status === "in_progress" && isWorking ? (
                <Loader2Icon
                  aria-hidden="true"
                  className="mt-0.5 size-3.5 shrink-0 animate-spin text-foreground"
                />
              ) : step.status === "failed" || (step.status === "in_progress" && isFailed) ? (
                <XCircleIcon
                  aria-hidden="true"
                  className="mt-0.5 size-3.5 shrink-0 text-destructive"
                />
              ) : (
                <CircleDashedIcon
                  aria-hidden="true"
                  className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                />
              )}
              <span className="sr-only">{stepStatusLabel}:</span>
              <span
                className={cn(
                  "min-w-0 flex-1 wrap-anywhere",
                  step.status === "completed"
                    ? "text-muted-foreground line-through"
                    : "text-foreground",
                )}
              >
                {step.label}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
