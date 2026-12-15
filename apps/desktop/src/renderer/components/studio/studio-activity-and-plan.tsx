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

/**
 * Live Activity status, expandable Activity History, and optional agent-emitted
 * Plan card. Studio NEVER synthesizes plans or progress percentages: the Plan
 * section renders solely when the harness emitted structured plan steps.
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
  const latestActivity = activities.at(-1);
  const hasPlan = run.plan !== null && run.plan.steps.length > 0;

  if (!isWorking && !isFailed && activities.length === 0 && !hasPlan) {
    return null;
  }

  const liveHeadline =
    run.status === "waiting_approval"
      ? "Waiting for your approval"
      : run.status === "queued"
        ? "Queued…"
        : latestActivity !== undefined
          ? latestActivity.title
          : "Working…";

  const stepSummary = `${activities.length} ${activities.length === 1 ? "step" : "steps"}`;
  const completedHeadline = isFailed
    ? `Failed · ${stepSummary}`
    : isCancelled
      ? `Stopped · ${stepSummary}`
      : isInterrupted
        ? `Interrupted · ${stepSummary}`
        : stepSummary;

  return (
    <div className="flex flex-col gap-2">
      {isWorking || activities.length > 0 ? (
        <Collapsible open={historyOpen} onOpenChange={setHistoryOpen}>
          <div className="flex items-center gap-2 text-[12px]/4 text-muted-foreground">
            {isWorking ? (
              <Loader2Icon aria-hidden="true" className="size-3.5 shrink-0 animate-spin" />
            ) : isFailed ? (
              <XCircleIcon aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />
            ) : isCancelled || isInterrupted ? (
              <CircleDashedIcon aria-hidden="true" className="size-3.5 shrink-0" />
            ) : (
              <CheckCircle2Icon aria-hidden="true" className="size-3.5 shrink-0" />
            )}
            <span className="truncate font-medium text-foreground/90">
              {isWorking ? liveHeadline : completedHeadline}
            </span>
            {activities.length > 0 ? (
              <CollapsibleTrigger className="ml-auto inline-flex items-center gap-1 rounded-xs px-1.5 py-0.5 text-[12px]/4 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
                <ChevronRightIcon
                  aria-hidden="true"
                  className={cn("size-3 transition-transform", historyOpen && "rotate-90")}
                />
                Activity history
              </CollapsibleTrigger>
            ) : null}
          </div>

          {activities.length > 0 ? (
            <CollapsiblePanel>
              <ul className="flex flex-col gap-1 rounded-lg border border-border bg-muted/30 px-3 py-2 text-[12px]/4">
                {activities.map((item) => (
                  <li key={item.id} className="flex items-center gap-2 text-muted-foreground">
                    {item.status === "running" && isWorking ? (
                      <Loader2Icon aria-hidden="true" className="size-3 shrink-0 animate-spin" />
                    ) : item.status === "failed" || (item.status === "running" && isFailed) ? (
                      <XCircleIcon
                        aria-hidden="true"
                        className="size-3 shrink-0 text-destructive"
                      />
                    ) : item.status === "running" && (isCancelled || isInterrupted) ? (
                      <CircleDashedIcon aria-hidden="true" className="size-3 shrink-0" />
                    ) : (
                      <CheckCircle2Icon aria-hidden="true" className="size-3 shrink-0" />
                    )}
                    <span className="min-w-0 flex-1 truncate text-foreground/85">{item.title}</span>
                  </li>
                ))}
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
          <p className="min-w-0 flex-1 break-words">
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
        {plan.steps.map((step) => (
          <li key={step.id} className="flex items-start gap-2">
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
            <span
              className={cn(
                "min-w-0 flex-1",
                step.status === "completed"
                  ? "text-muted-foreground line-through"
                  : "text-foreground",
              )}
            >
              {step.label}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
