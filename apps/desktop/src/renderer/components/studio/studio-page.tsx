import type {
  RunnerProviderCapability,
  RunTarget,
  StudioActivityItem,
  StudioApproval,
  StudioApprovalDecision,
  StudioMessage,
  StudioRun,
  StudioRunStatus,
} from "@zeke/shared";
import { isTerminalRunStatus } from "@zeke/shared/studioState";
import { ChevronRightIcon, Loader2Icon, SparklesIcon } from "lucide-react";
import { memo, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { RunnerSupervisorPhase, StudioRecoverMode } from "../../../studioIpc.ts";
import { buildRunTarget } from "../../lib/studioModels.ts";
import { computeStudioTimelineSwitches } from "../../lib/studioModelSwitch.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { cn } from "../../lib/utils.ts";
import { Notice } from "../notice.tsx";
import { PageHeader } from "../page-header.tsx";
import { Button } from "../ui/button.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { StudioApprovalCard, StudioInterruptedBanner } from "./studio-approval-card.tsx";
import { StudioComposer } from "./studio-composer.tsx";
import { StudioProviderSetupCard } from "./studio-provider-setup.tsx";

const autoScrollThresholdPx = 80;

const unusualStatusMeta = (
  activeRunStatus: StudioRunStatus | null,
  runnerPhase: RunnerSupervisorPhase,
): string | undefined => {
  if (runnerPhase === "restarting") {
    return "Restarting…";
  }
  if (runnerPhase === "circuit_open") {
    return "Stopped";
  }
  if (activeRunStatus === null) {
    return undefined;
  }
  switch (activeRunStatus) {
    case "waiting_approval":
      return "Waiting for approval";
    case "cancelling":
      return "Stopping…";
    case "queued":
      return "Queued";
    case "starting":
    case "running":
      return "Working…";
    default:
      return undefined;
  }
};

function StudioTaskSummary({
  run,
  activities,
}: {
  readonly run: StudioRun;
  readonly activities: ReadonlyArray<StudioActivityItem>;
}) {
  const [open, setOpen] = useState(false);
  const planSteps = run.plan?.steps ?? [];
  if (activities.length === 0 && planSteps.length === 0) {
    return null;
  }
  const working = !isTerminalRunStatus(run.status);
  const label = working ? "Working" : "Summary";
  const count = activities.length > 0 ? activities.length : planSteps.length;
  const countWord = count === 1 ? "1 step" : `${count} steps`;

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger className="inline-flex items-center gap-1.5 self-start rounded-xs text-[12px]/4 text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
        {working ? (
          <Loader2Icon aria-hidden="true" className="size-3 animate-spin" />
        ) : (
          <ChevronRightIcon
            aria-hidden="true"
            className={cn("size-3 transition-transform", open && "rotate-90")}
          />
        )}
        <span className="font-medium">{label}</span>
        <span>· {countWord}</span>
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-muted/30 p-3 text-[12px]/4 text-muted-foreground">
          {planSteps.length > 0 ? (
            <ul className="flex flex-col gap-1">
              {planSteps.map((step) => (
                <li key={step.id} className="flex items-start gap-2">
                  <span className="shrink-0 font-mono text-[11px]">
                    {step.status === "completed"
                      ? "✓"
                      : step.status === "failed"
                        ? "✕"
                        : step.status === "in_progress"
                          ? "…"
                          : "·"}
                  </span>
                  <span className="min-w-0 wrap-anywhere">{step.label}</span>
                </li>
              ))}
            </ul>
          ) : null}
          {activities.length > 0 ? (
            <ul className="flex flex-col gap-1">
              {activities.map((item) => (
                <li key={item.id} className="flex flex-col gap-0.5">
                  <span className="font-medium wrap-anywhere text-foreground">{item.title}</span>
                  {item.detail !== null && item.detail.trim().length > 0 ? (
                    <span className="wrap-anywhere text-muted-foreground">{item.detail}</span>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function StudioRunOutcome({
  run,
  activities,
  approvals,
  onDecideApproval,
  children,
}: {
  readonly run: StudioRun | undefined;
  readonly activities: ReadonlyArray<StudioActivityItem>;
  readonly approvals: ReadonlyArray<StudioApproval>;
  readonly onDecideApproval: (
    runId: string,
    approvalId: string,
    decision: StudioApprovalDecision,
  ) => Promise<void>;
  readonly children?: ReactNode;
}) {
  return (
    <>
      {run !== undefined ? <StudioTaskSummary run={run} activities={activities} /> : null}
      {approvals.map((approval) => (
        <StudioApprovalCard
          key={approval.approvalId}
          approval={approval}
          onDecide={onDecideApproval}
        />
      ))}
      {children}
      {run?.status === "failed" && run.errorMessage !== null ? (
        <p role="alert" className="text-[13px]/5 wrap-anywhere text-destructive">
          {run.errorMessage}
        </p>
      ) : null}
      {run?.status === "cancelled" ? (
        <p className="text-[12px]/4 text-muted-foreground">Task stopped.</p>
      ) : null}
    </>
  );
}

function StudioMessageTimeline({
  messages,
  runs,
  approvals,
  activitiesByRun,
  capabilities,
  composerTarget,
  busyAction,
  onDecideApproval,
  onRecoverRun,
}: {
  readonly messages: ReadonlyArray<StudioMessage>;
  readonly runs: ReadonlyArray<StudioRun>;
  readonly approvals: ReadonlyArray<StudioApproval>;
  readonly activitiesByRun: Readonly<Record<string, ReadonlyArray<StudioActivityItem>>>;
  readonly capabilities: ReadonlyArray<RunnerProviderCapability>;
  readonly composerTarget: RunTarget;
  readonly busyAction: boolean;
  readonly onDecideApproval: (
    runId: string,
    approvalId: string,
    decision: StudioApprovalDecision,
  ) => Promise<void>;
  readonly onRecoverRun: (chatId: string, runId: string, mode: StudioRecoverMode) => Promise<void>;
}) {
  const runsById = useMemo(() => new Map(runs.map((run) => [run.runId, run])), [runs]);
  const hasActiveRun = useMemo(() => runs.some((run) => !isTerminalRunStatus(run.status)), [runs]);
  const switches = useMemo(
    () =>
      computeStudioTimelineSwitches({
        runs,
        messages,
        capabilities,
        composerTarget,
        hasActiveRun,
      }),
    [runs, messages, capabilities, composerTarget, hasActiveRun],
  );
  const approvalsByRun = useMemo(() => {
    const grouped = new Map<string, Array<StudioApproval>>();
    for (const approval of approvals) {
      const list = grouped.get(approval.runId);
      if (list !== undefined) {
        list.push(approval);
      } else {
        grouped.set(approval.runId, [approval]);
      }
    }
    return grouped;
  }, [approvals]);

  const assistantMessageRunIds = useMemo(() => {
    const set = new Set<string>();
    for (const msg of messages) {
      if (msg.role === "assistant" && msg.runId !== null) {
        set.add(msg.runId);
      }
    }
    return set;
  }, [messages]);

  const latestRun = runs.at(-1);

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
      {messages.map((message) => {
        const run = message.runId !== null ? runsById.get(message.runId) : undefined;
        const handoff = switches.handoffByMessageId.get(message.messageId);
        const sameProviderSwitch = switches.sameProviderSwitchByMessageId.get(message.messageId);
        if (message.role === "user") {
          const runHasNoAssistantYet = run !== undefined && !assistantMessageRunIds.has(run.runId);
          const runApprovals = run !== undefined ? (approvalsByRun.get(run.runId) ?? []) : [];
          const runActivities = run !== undefined ? (activitiesByRun[run.runId] ?? []) : [];
          return (
            <div key={message.messageId} className="flex min-w-0 flex-col gap-3">
              {handoff !== undefined ? (
                <div
                  role="separator"
                  aria-label={`Switched from ${handoff.fromLabel} to ${handoff.toLabel}`}
                  className="flex items-center gap-2 text-[11px]/4 text-muted-foreground"
                >
                  <span className="h-px flex-1 bg-border" />
                  <span>
                    {handoff.fromLabel} → {handoff.toLabel} · Continuing with conversation summary
                  </span>
                  <span className="h-px flex-1 bg-border" />
                </div>
              ) : sameProviderSwitch !== undefined ? (
                <p className="text-center text-[11px]/4 text-muted-foreground">
                  Switched to {sameProviderSwitch}
                </p>
              ) : null}
              <div className="flex justify-end">
                <div className="max-w-[85%] rounded-2xl border border-border bg-muted/50 px-4 py-2.5 text-[14px]/6 whitespace-pre-wrap wrap-anywhere text-foreground">
                  {message.content}
                </div>
              </div>

              {runHasNoAssistantYet && run !== undefined ? (
                <div className="flex min-w-0 flex-col gap-2.5">
                  <StudioRunOutcome
                    run={run}
                    activities={runActivities}
                    approvals={runApprovals}
                    onDecideApproval={onDecideApproval}
                  >
                    {!isTerminalRunStatus(run.status) && runApprovals.length === 0 ? (
                      <p className="inline-flex items-center gap-2 text-[13px]/5 text-muted-foreground">
                        <Loader2Icon aria-hidden="true" className="size-3.5 animate-spin" />
                        {run.status === "queued"
                          ? "Waiting for a task slot…"
                          : run.status === "cancelling"
                            ? "Stopping task…"
                            : "Working…"}
                      </p>
                    ) : null}
                  </StudioRunOutcome>
                </div>
              ) : null}
            </div>
          );
        }

        const runApprovals = run !== undefined ? (approvalsByRun.get(run.runId) ?? []) : [];
        const runActivities = run !== undefined ? (activitiesByRun[run.runId] ?? []) : [];

        return (
          <article
            key={message.messageId}
            aria-label="Studio response"
            className="flex min-w-0 flex-col gap-2.5"
          >
            <StudioRunOutcome
              run={run}
              activities={runActivities}
              approvals={runApprovals}
              onDecideApproval={onDecideApproval}
            >
              <div className="min-w-0 text-[14px]/6 whitespace-pre-wrap wrap-anywhere text-foreground">
                {message.content}
                {!message.finalized ? (
                  <span
                    aria-label="Streaming response"
                    className="ml-0.5 inline-block h-4 w-1.5 animate-pulse bg-muted-foreground/70 align-middle"
                  />
                ) : null}
              </div>
            </StudioRunOutcome>
          </article>
        );
      })}

      {switches.pendingHandoff !== null ? (
        <div
          role="separator"
          aria-label={`Next message will switch from ${switches.pendingHandoff.fromLabel} to ${switches.pendingHandoff.toLabel}`}
          className="flex items-center gap-2 text-[11px]/4 text-muted-foreground"
        >
          <span className="h-px flex-1 bg-border" />
          <span>
            Next message switches {switches.pendingHandoff.fromLabel} →{" "}
            {switches.pendingHandoff.toLabel} with a conversation summary
          </span>
          <span className="h-px flex-1 bg-border" />
        </div>
      ) : null}

      {latestRun?.status === "interrupted" ? (
        <StudioInterruptedBanner run={latestRun} busy={busyAction} onRecover={onRecoverRun} />
      ) : null}
    </div>
  );
}

/**
 * Scrolling conversation viewport that owns the per-chat streaming subscription
 * so `text_delta` updates re-render ONLY the message list, leaving `StudioPage`,
 * `PageHeader`, and `StudioComposer` untouched.
 */
function StudioChatViewport() {
  const selectedChatId = useStudioStore((s) => s.selectedChatId);
  const page = useStudioStore((s) =>
    s.selectedChatId !== null ? s.chatPages[s.selectedChatId] : undefined,
  );
  const chatLoading = useStudioStore((s) =>
    s.selectedChatId !== null ? s.chatLoading[s.selectedChatId] === true : false,
  );
  const loadingSnapshot = useStudioStore((s) => s.loadingSnapshot);
  const snapshotLoaded = useStudioStore((s) => s.snapshotLoaded);
  const busyAction = useStudioStore((s) => s.busyAction);
  const capabilities = useStudioStore((s) => s.capabilities);
  const selectedProvider = useStudioStore((s) => s.selectedProvider);
  const selectedModel = useStudioStore((s) => s.selectedModel);
  const selectedReasoningEffort = useStudioStore((s) => s.selectedReasoningEffort);
  const selectedPermissionMode = useStudioStore((s) => s.selectedPermissionMode);
  const actions = useStudioStore((s) => s.actions);

  const composerTarget = useMemo(
    () =>
      buildRunTarget(
        {
          provider: selectedProvider,
          model: selectedModel,
          reasoningEffort: selectedReasoningEffort,
        },
        selectedPermissionMode,
      ),
    [selectedProvider, selectedModel, selectedReasoningEffort, selectedPermissionMode],
  );

  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  const lastScrolledChatRef = useRef<string | null>(selectedChatId);

  const lastMessageContentLength = page?.messages.at(-1)?.content.length ?? 0;
  const messageCount = page?.messages.length ?? 0;
  const approvalCount = page?.approvals.length ?? 0;
  const scrollTrigger = `${selectedChatId ?? ""}:${messageCount}:${lastMessageContentLength}:${approvalCount}`;

  useEffect(() => {
    if (lastScrolledChatRef.current !== selectedChatId) {
      lastScrolledChatRef.current = selectedChatId;
      pinnedRef.current = true;
    }
    const el = scrollRef.current;
    if (el !== null && pinnedRef.current && scrollTrigger.length > 0) {
      el.scrollTop = el.scrollHeight;
    }
  }, [selectedChatId, scrollTrigger]);

  const handleScroll = () => {
    const el = scrollRef.current;
    // Hidden workspace columns under Settings measure 0px height; never unpin while hidden.
    if (el === null || el.clientHeight === 0) {
      return;
    }
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    pinnedRef.current = distanceFromBottom <= autoScrollThresholdPx;
  };

  return (
    <div
      ref={scrollRef}
      onScroll={handleScroll}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto px-4 py-6 sm:px-6"
    >
      {loadingSnapshot && !snapshotLoaded ? (
        <div className="flex flex-1 items-center justify-center text-[13px]/5 text-muted-foreground">
          <Loader2Icon aria-hidden="true" className="mr-2 size-4 animate-spin" />
          Loading Studio…
        </div>
      ) : selectedChatId !== null && chatLoading && page === undefined ? (
        <div className="flex flex-1 items-center justify-center text-[13px]/5 text-muted-foreground">
          <Loader2Icon aria-hidden="true" className="mr-2 size-4 animate-spin" />
          Loading conversation…
        </div>
      ) : page === undefined || page.messages.length === 0 ? (
        <div className="mx-auto flex max-w-md flex-1 flex-col items-center justify-center gap-2 text-center">
          <SparklesIcon aria-hidden="true" className="size-6 text-muted-foreground" />
          <h2 className="font-display text-[15px]/5 font-semibold text-foreground">
            Private Studio
          </h2>
          <p className="text-[13px]/5 text-muted-foreground">
            Start a private conversation with your local agent. Studio creates an isolated working
            folder automatically—just describe your task below.
          </p>
        </div>
      ) : (
        <StudioMessageTimeline
          messages={page.messages}
          runs={page.runs}
          approvals={page.approvals}
          activitiesByRun={page.activities}
          capabilities={capabilities}
          composerTarget={composerTarget}
          busyAction={busyAction}
          onDecideApproval={actions.decideApproval}
          onRecoverRun={actions.recoverRun}
        />
      )}
    </div>
  );
}

/**
 * Self-subscribed setup slot so showing/updating provider setup cards never
 * couples `StudioPage` to streaming `text_delta` updates.
 */
const StudioProviderSetupSlot = memo(function StudioProviderSetupSlot() {
  const selectedProvider = useStudioStore((s) => s.selectedProvider);
  const capabilities = useStudioStore((s) => s.capabilities);
  const actions = useStudioStore((s) => s.actions);
  const cap = capabilities.find((entry) => entry.provider === selectedProvider);
  if (cap === undefined || cap.status === "ready") {
    return null;
  }
  return (
    <div className="shrink-0 px-4 pb-3 sm:px-6">
      <StudioProviderSetupCard capability={cap} onAction={actions.triggerProviderAction} />
    </div>
  );
});

/**
 * Main private-chat page for Agentic Studio.
 * Subscribes only to narrow primitive header/error slices so streaming
 * `text_delta` updates stay isolated inside `StudioChatViewport` and never
 * re-render `StudioPage`, `PageHeader`, or `StudioComposer`.
 */
export function StudioPage({ notices }: { readonly notices?: ReactNode }) {
  const selectedChatId = useStudioStore((s) => s.selectedChatId);
  const title = useStudioStore((s) => {
    if (s.selectedChatId === null) {
      return "Studio";
    }
    const pageTitle = s.chatPages[s.selectedChatId]?.chat.title;
    if (pageTitle) {
      return pageTitle;
    }
    const summaryTitle = s.chats.find((c) => c.chat.chatId === s.selectedChatId)?.chat.title;
    return summaryTitle || "Studio";
  });
  const activeRunStatus = useStudioStore((s) => {
    if (s.selectedChatId === null) {
      return null;
    }
    const page = s.chatPages[s.selectedChatId];
    return page?.runs.find((run) => !isTerminalRunStatus(run.status))?.status ?? null;
  });
  const chatError = useStudioStore((s) =>
    s.selectedChatId !== null ? (s.chatErrors[s.selectedChatId] ?? null) : null,
  );
  const snapshotError = useStudioStore((s) => s.snapshotError);
  const actionError = useStudioStore((s) => s.actionError);
  const notice = useStudioStore((s) => s.notice);
  const runnerPhase = useStudioStore((s) => s.runnerPhase);
  const actions = useStudioStore((s) => s.actions);

  const meta = unusualStatusMeta(activeRunStatus, runnerPhase);
  const errorText = actionError ?? chatError ?? snapshotError ?? notice;

  return (
    <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <PageHeader title={title} meta={meta} />
      {notices}

      {errorText !== null ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/30 px-4 py-2 text-[13px]/5 sm:px-6">
          <Notice text={errorText} />
          <div className="flex items-center gap-2">
            {snapshotError !== null ? (
              <Button
                type="button"
                variant="outline"
                size="md"
                onClick={() => {
                  void actions.loadSnapshot();
                }}
              >
                Retry
              </Button>
            ) : chatError !== null && selectedChatId !== null ? (
              <Button
                type="button"
                variant="outline"
                size="md"
                onClick={() => {
                  void actions.loadChatPage(selectedChatId);
                }}
              >
                Retry
              </Button>
            ) : null}
            {actionError !== null ? (
              <Button type="button" variant="ghost" size="md" onClick={actions.dismissError}>
                Dismiss
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      <StudioChatViewport />

      <StudioProviderSetupSlot />

      <StudioComposer />
    </main>
  );
}
