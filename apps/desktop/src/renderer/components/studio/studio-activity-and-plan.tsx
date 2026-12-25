import type { StudioActivityItem, StudioPlan, StudioRun, StudioRunStatus } from "@zeke/shared";
import { studioHumanizeActivityTitle } from "@zeke/shared/studioDisplayNames";
import { isTerminalRunStatus } from "@zeke/shared/studioState";
import {
  CheckCircle2Icon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleDashedIcon,
  XCircleIcon,
  XIcon,
} from "lucide-react";
import { useId, useState } from "react";
import {
  formatStudioDuration,
  studioBurstEndMs,
  studioBurstStartMs,
  studioStepDurationMs,
  studioTimeMs,
} from "../../lib/studioActivityBursts.ts";
import { useStudioRunWaitWords } from "../../lib/studioRunWaits.ts";
import { cn } from "../../lib/utils.ts";
import {
  studioCardClass,
  studioCardTitleClass,
  StudioWorkingMark,
  studioWorkingTextClass,
} from "./studio-card.tsx";
import { StudioElapsedTimer } from "./studio-elapsed-timer.tsx";
import { isStudioRunCutOff, StudioTryLimitNow } from "./studio-limit-wait.tsx";

/**
 * A turn's steps, shown as bursts between its prose (`studioActivityBursts.ts`).
 * Every burst is one quiet line: the one still being worked on says what is
 * happening now beside a turning ring and a live timer, the others how long
 * they took.
 * Either opens its steps in place on demand. The harness's own plan, when it
 * sends one, is a separate card: Studio never makes up plans or checklists.
 */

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

const stepCountWords = (count: number) => `${count} ${count === 1 ? "step" : "steps"}`;

/** The tools an agent works on a whiteboard with, by whatever name its harness gives them. */
const isDocumentTool = (title: string) => /studio_document_/.test(title);

/**
 * What a running turn is doing now, in a few words. `boardPlan` is given
 * for one that changed a whiteboard: the plan its harness reported, if any.
 */
export const studioLiveHeadline = (
  status: StudioRunStatus,
  items: ReadonlyArray<StudioActivityItem>,
  boardPlan?: StudioPlan | null,
): string => {
  switch (status) {
    case "waiting_approval":
      return "Waiting for your approval";
    case "queued":
      return "Queued…";
    case "cancelling":
      return "Stopping…";
    default: {
      const running = items.findLast((item) => item.status === "running");
      if (boardPlan !== undefined && (running === undefined || isDocumentTool(running.title))) {
        const steps = boardPlan?.steps ?? [];
        const done = steps.filter((step) => step.status === "completed").length;
        return steps.length === 0
          ? "Editing the board"
          : `Editing the board · ${done} of ${steps.length} done`;
      }
      return running === undefined ? "Thinking…" : studioHumanizeActivityTitle(running.title);
    }
  }
};

/** Held up by the person or by another task: nothing is being worked on, so nothing turns. */
const isStudioRunWaiting = (status: StudioRunStatus): boolean =>
  status === "waiting_approval" || status === "queued";

/** The colour of `studioLiveHeadline`, beside `StudioLiveMark`. */
export const studioLiveTextClass = (status: StudioRunStatus): string =>
  isStudioRunWaiting(status) ? "text-foreground" : studioWorkingTextClass;

/** The mark before `studioLiveHeadline`: the turning ring, or a still one while the run waits. */
export function StudioLiveMark({ status }: { readonly status: StudioRunStatus }) {
  return isStudioRunWaiting(status) ? (
    <CircleDashedIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
  ) : (
    <StudioWorkingMark />
  );
}

/** Where a running turn's work started, for its live timer. */
export const studioRunStartMs = (run: StudioRun): number =>
  studioTimeMs(run.startedAt) ?? studioTimeMs(run.createdAt) ?? Date.now();

type StepState = "completed" | "running" | "failed" | "stopped";

const stepStateOf = (item: StudioActivityItem, run: StudioRun): StepState => {
  if (item.status === "failed") {
    return "failed";
  }
  if (item.status !== "running") {
    return "completed";
  }
  if (!isTerminalRunStatus(run.status)) {
    return "running";
  }
  return run.status === "failed" ? "failed" : "stopped";
};

const stepStateWords: Record<StepState, string> = {
  completed: "Completed",
  running: "Running",
  failed: "Failed",
  stopped: "Stopped",
};

function StudioStepList({
  id,
  run,
  items,
}: {
  readonly id: string;
  readonly run: StudioRun;
  readonly items: ReadonlyArray<StudioActivityItem>;
}) {
  return (
    <ul
      id={id}
      data-studio-step-list=""
      className="flex max-h-56 flex-col gap-1.5 overflow-y-auto py-1 pl-5 text-xs"
    >
      {items.map((item) => {
        const state = stepStateOf(item, run);
        const durationMs = studioStepDurationMs(item);
        const detail =
          item.detail !== null && item.detail.trim().length > 0 ? item.detail.trim() : null;
        return (
          <li key={item.id} className="flex min-w-0 flex-col gap-1 text-muted-foreground">
            <div className="flex min-w-0 items-start gap-2">
              {state === "completed" ? (
                <CheckIcon aria-hidden="true" className="mt-0.5 size-3 shrink-0 text-online" />
              ) : state === "running" ? (
                <StudioWorkingMark className="mt-0.5 size-3" />
              ) : state === "failed" ? (
                <XCircleIcon
                  aria-hidden="true"
                  className="mt-0.5 size-3 shrink-0 text-destructive"
                />
              ) : (
                <CircleDashedIcon aria-hidden="true" className="mt-0.5 size-3 shrink-0" />
              )}
              <span className="sr-only">{stepStateWords[state]}:</span>
              <span
                className={cn(
                  "min-w-0 flex-1 wrap-anywhere",
                  state === "running" ? "font-medium text-foreground" : "text-foreground/85",
                )}
              >
                {studioHumanizeActivityTitle(item.title)}
              </span>
              {state === "running" ? (
                <span className={cn("shrink-0", studioWorkingTextClass)}>live</span>
              ) : durationMs !== null ? (
                <span className="shrink-0 tabular-nums text-xs text-muted-foreground">
                  {formatStudioDuration(durationMs)}
                </span>
              ) : null}
            </div>
            {detail !== null ? (
              <pre
                data-studio-activity-detail="true"
                className="max-h-24 overflow-y-auto pl-5 font-mono text-xs wrap-anywhere whitespace-pre-wrap text-muted-foreground"
              >
                {detail}
              </pre>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

function StepsToggle({
  count,
  open,
  controls,
  onToggle,
}: {
  readonly count: number;
  readonly open: boolean;
  readonly controls: string;
  readonly onToggle: () => void;
}) {
  const Chevron = open ? ChevronDownIcon : ChevronRightIcon;
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-controls={open ? controls : undefined}
      onClick={onToggle}
      className="inline-flex min-h-6 shrink-0 items-center gap-0.5 rounded-xs text-detail text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
    >
      {stepCountWords(count)}
      <Chevron aria-hidden="true" className="size-3" />
    </button>
  );
}

/** The burst being worked on now: headline, live timer, steps on demand. */
export function StudioActiveBurstCard({
  run,
  items,
  sinceMs,
  isOnBoard = false,
}: {
  readonly run: StudioRun;
  readonly items: ReadonlyArray<StudioActivityItem>;
  readonly sinceMs: number;
  /** Whether the turn has changed a whiteboard. */
  readonly isOnBoard?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const waitWords = useStudioRunWaitWords(run);
  const headline =
    waitWords ?? studioLiveHeadline(run.status, items, isOnBoard ? run.plan : undefined);
  const running = items.findLast((item) => item.status === "running");
  const liveDetail = isStudioRunWaiting(run.status) ? null : compactLiveDetail(running?.detail);
  return (
    <div data-studio-active-burst="" className="-my-1 flex min-w-0 flex-col gap-0.5">
      <div className="flex min-h-6 min-w-0 items-center gap-1.5 text-detail">
        <StudioLiveMark status={run.status} />
        <span
          role="status"
          aria-live="polite"
          className={cn("min-w-0 truncate", studioLiveTextClass(run.status))}
        >
          {headline}
        </span>
        <span aria-hidden="true" className="shrink-0 text-muted-foreground">
          ·
        </span>
        <StudioElapsedTimer sinceMs={sinceMs} className="shrink-0 text-muted-foreground" />
        {items.length > 0 ? (
          <>
            <span aria-hidden="true" className="shrink-0 text-muted-foreground">
              ·
            </span>
            <StepsToggle
              count={items.length}
              open={open}
              controls={listId}
              onToggle={() => setOpen((value) => !value)}
            />
          </>
        ) : null}
        <StudioTryLimitNow run={run} />
      </div>
      {open ? (
        <StudioStepList id={listId} run={run} items={items} />
      ) : liveDetail !== null ? (
        <p
          data-studio-live-activity-detail="true"
          className="truncate pl-5 font-mono text-xs text-muted-foreground"
        >
          {liveDetail}
        </p>
      ) : null}
    </div>
  );
}

/** A finished burst (or an earlier one in a running turn): one flat line. */
export function StudioBurstReceipt({
  run,
  items,
  startMs,
  endMs,
  last,
}: {
  readonly run: StudioRun;
  readonly items: ReadonlyArray<StudioActivityItem>;
  readonly startMs: number | null;
  readonly endMs: number | null;
  /** The turn's final burst, which carries how the run ended. */
  readonly last: boolean;
}) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const stillRunning =
    !isTerminalRunStatus(run.status) && items.some((item) => item.status === "running");
  const ending = stillRunning ? "running" : last ? run.status : "completed";
  const durationMs =
    startMs !== null && endMs !== null && endMs >= startMs ? endMs - startMs : null;
  const outcome =
    ending === "running"
      ? "Running"
      : ending === "failed"
        ? "Failed"
        : ending === "cancelled" || ending === "cancelling"
          ? "Stopped"
          : ending === "interrupted"
            ? isStudioRunCutOff(run)
              ? "Paused at the usage limit"
              : "Interrupted"
            : durationMs !== null
              ? `Worked for ${formatStudioDuration(durationMs)}`
              : "Worked";
  const Icon =
    ending === "failed"
      ? XIcon
      : ending === "running" ||
          ending === "cancelled" ||
          ending === "cancelling" ||
          ending === "interrupted"
        ? CircleDashedIcon
        : CheckIcon;
  const label = items.length > 0 ? `${outcome} · ${stepCountWords(items.length)}` : outcome;
  const icon = (
    <Icon
      aria-hidden="true"
      className={cn(
        "size-3.5 shrink-0",
        ending === "failed" && "text-destructive",
        ending === "running" && studioWorkingTextClass,
      )}
    />
  );

  if (items.length === 0) {
    return (
      <p
        data-studio-burst-receipt=""
        className="-my-1 flex min-h-6 min-w-0 items-center gap-1.5 text-detail text-muted-foreground"
      >
        {icon}
        <span className="min-w-0 truncate">{label}</span>
      </p>
    );
  }

  const Chevron = open ? ChevronDownIcon : ChevronRightIcon;
  return (
    <div data-studio-burst-receipt="" className="-my-1 flex min-w-0 flex-col gap-0.5">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={() => setOpen((value) => !value)}
        className="inline-flex min-h-6 max-w-full min-w-0 items-center gap-1.5 self-start rounded-xs text-detail text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        <Chevron aria-hidden="true" className="size-3.5 shrink-0" />
        {/* An ordinary ending needs no mark of its own. */}
        {ending === "completed" ? null : icon}
        <span className="min-w-0 truncate">{label}</span>
      </button>
      {open ? <StudioStepList id={listId} run={run} items={items} /> : null}
    </div>
  );
}

/** Times a receipt measures between, from its steps and, at the turn's edges, the run. */
export const studioBurstSpan = ({
  run,
  items,
  first,
  last,
}: {
  readonly run: StudioRun;
  readonly items: ReadonlyArray<StudioActivityItem>;
  /** Nothing was written before this burst, so thinking from the run's start counts. */
  readonly first: boolean;
  /** Nothing was written after it, so it lasts until the run ended. */
  readonly last: boolean;
}): { readonly startMs: number | null; readonly endMs: number | null } => {
  const itemsStart = studioBurstStartMs(items);
  const runStart = studioTimeMs(run.startedAt) ?? studioTimeMs(run.createdAt);
  const startMs =
    first && runStart !== null && (itemsStart === null || runStart <= itemsStart)
      ? runStart
      : itemsStart;
  const itemsEnd = studioBurstEndMs(items);
  const runEnd = isTerminalRunStatus(run.status) ? studioTimeMs(run.finishedAt) : null;
  const endMs =
    last && runEnd !== null && (itemsEnd === null || runEnd >= itemsEnd) ? runEnd : itemsEnd;
  return { startMs, endMs };
};

export function StudioRunFailure({ run }: { readonly run: StudioRun }) {
  if (run.status !== "failed") {
    return null;
  }
  return (
    <div
      role="alert"
      className={cn(
        studioCardClass,
        "flex items-start gap-3 px-4 py-3 text-detail text-foreground",
      )}
    >
      <XCircleIcon aria-hidden="true" className="mt-px size-4 shrink-0 text-destructive" />
      <p className="min-w-0 flex-1 wrap-anywhere">
        {run.errorMessage !== null && run.errorMessage.trim().length > 0
          ? run.errorMessage
          : "This task failed before completing."}
      </p>
    </div>
  );
}

/** The plan the harness reported, never one Studio made up. */
export function StudioPlanCard({ run }: { readonly run: StudioRun }) {
  const plan: StudioPlan | null = run.plan;
  if (plan === null || plan.steps.length === 0) {
    return null;
  }
  const isWorking = !isTerminalRunStatus(run.status);
  const isFailed = run.status === "failed";
  return (
    <section aria-label="Plan" className={cn(studioCardClass, "px-4 py-3.5 text-detail")}>
      <h2 className={cn("mb-2", studioCardTitleClass)}>Plan</h2>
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
                <StudioWorkingMark className="mt-0.5" />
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
