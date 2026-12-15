import type {
  RunnerProviderCapability,
  StudioActivityItem,
  StudioApproval,
  StudioApprovalDecision,
  StudioRun,
} from "@zeke/shared";
import { formatFileSize } from "@zeke/shared/fileSizes";
import { isTerminalRunStatus } from "@zeke/shared/studioState";
import { PaperclipIcon, SparklesIcon } from "lucide-react";
import { Fragment, type ReactNode, useEffect, useMemo, useRef } from "react";
import type { StudioArtifactWithVersions } from "../../../studioIpc.ts";
import {
  computeStudioTimelineSwitches,
  formatProviderModelLabel,
  type StudioContextHandoffMarker,
} from "../../lib/studioModelSwitch.ts";
import type { StudioController } from "../../lib/useStudio.ts";
import {
  buildStudioPreviewSource,
  makeStudioPreviewBytesReader,
} from "../../lib/useStudioFiles.ts";
import { cn } from "../../lib/utils.ts";
import { FilePreviewShell } from "../file-preview/file-preview-shell.tsx";
import type { FilePreviewActions, FilePreviewSource } from "../file-preview/file-preview-types.ts";
import {
  MarkdownContent,
  type MarkdownLocalLinkResolution,
} from "../file-preview/markdown-content.tsx";
import { Notice } from "../notice.tsx";
import { PageHeader } from "../page-header.tsx";
import { StudioActivityAndPlan } from "./studio-activity-and-plan.tsx";
import { StudioApprovalCard, StudioInterruptedBanner } from "./studio-approval-card.tsx";
import { StudioComposer } from "./studio-composer.tsx";
import { StudioFileCard } from "./studio-file-card.tsx";
import { StudioFilesView } from "./studio-files-view.tsx";
import { StudioProviderSetupCard } from "./studio-provider-setup.tsx";

const autoScrollThresholdPx = 80;

const emptyArtifacts: ReadonlyArray<StudioArtifactWithVersions> = [];

const openStudioExternalLink = (url: string): void => {
  void window.zeke?.openMessageLink?.(url);
};

const normalizePosixPath = (value: string): string =>
  value.replace(/\\/g, "/").replace(/\/+/g, "/");

const stripWorkDirPrefix = (
  normalizedPath: string,
  normalizedWorkDir: string | null,
): string | null => {
  if (normalizedWorkDir !== null && normalizedWorkDir.length > 0) {
    const prefix = `${normalizedWorkDir}/`;
    if (
      normalizedPath.startsWith(prefix) ||
      normalizedPath.toLowerCase().startsWith(prefix.toLowerCase())
    ) {
      return normalizedPath.slice(prefix.length);
    }
  }
  if (!normalizedPath.startsWith("/") && !/^[a-zA-Z]:\//.test(normalizedPath)) {
    return normalizedPath.replace(/^(?:\.\/)+/, "");
  }
  return null;
};

const shouldShortenPathLabel = (label: string, normalizedWorkDir: string | null): boolean => {
  const trimmed = label.trim();
  if (/^file:\/\//i.test(trimmed)) {
    return true;
  }
  if (normalizedWorkDir !== null && normalizedWorkDir.length > 0) {
    const normalizedLabel = normalizePosixPath(trimmed);
    const prefix = `${normalizedWorkDir}/`;
    if (normalizedLabel.toLowerCase().startsWith(prefix.toLowerCase())) {
      return true;
    }
  }
  return false;
};

function StudioContextHandoffDivider({
  handoff,
  pending = false,
}: {
  readonly handoff: StudioContextHandoffMarker;
  readonly pending?: boolean;
}) {
  const transition = `${handoff.fromLabel} → ${handoff.toLabel}`;
  const text = pending
    ? `Context handoff pending · ${transition}`
    : `Context handoff · ${transition}`;
  return (
    <div
      role="separator"
      aria-label={text}
      data-studio-handoff={pending ? "pending" : "committed"}
      className="flex items-center gap-3 py-1 text-[11px]/4 text-muted-foreground"
    >
      <div className="h-px flex-1 bg-border" />
      <span className="shrink-0">{text}</span>
      <div className="h-px flex-1 bg-border" />
    </div>
  );
}

function StudioRunContext({
  run,
  activities,
  approvals,
  modelLabel,
  onDecideApproval,
}: {
  readonly run: StudioRun;
  readonly activities: ReadonlyArray<StudioActivityItem>;
  readonly approvals: ReadonlyArray<StudioApproval>;
  readonly modelLabel?: string | null;
  readonly onDecideApproval: (
    runId: string,
    approvalId: string,
    decision: StudioApprovalDecision,
  ) => Promise<void>;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {modelLabel !== undefined && modelLabel !== null ? (
        <div
          data-studio-run-model={modelLabel}
          className="text-[11px]/4 font-medium text-muted-foreground"
        >
          {modelLabel}
        </div>
      ) : null}
      <StudioActivityAndPlan run={run} activities={activities} />
      {approvals.map((approval) => (
        <StudioApprovalCard
          key={approval.approvalId}
          approval={approval}
          onDecide={onDecideApproval}
        />
      ))}
    </div>
  );
}

function HighlightedStudioFileCard({
  item,
  highlighted,
  studio,
}: {
  readonly item: StudioArtifactWithVersions;
  readonly highlighted: boolean;
  readonly studio: StudioController;
}) {
  return (
    <div
      data-studio-artifact-id={item.artifact.artifactId}
      data-highlighted={highlighted ? "true" : undefined}
      className={cn("rounded-xl transition-shadow", highlighted ? "ring-2 ring-ring" : "")}
    >
      <StudioFileCard
        item={item}
        busy={studio.busyAction}
        onSaveCopy={studio.saveArtifactCopy}
        onReveal={studio.revealArtifact}
        onOpenExternal={studio.openArtifactExternal}
        onRestoreVersion={studio.restoreArtifactVersion}
        onPreview={studio.openArtifactPreview}
      />
    </div>
  );
}

function StudioTextlessRunBlock({
  run,
  activities,
  approvals,
  artifacts,
  modelLabel,
  activeReveal,
  studio,
}: {
  readonly run: StudioRun;
  readonly activities: ReadonlyArray<StudioActivityItem>;
  readonly approvals: ReadonlyArray<StudioApproval>;
  readonly artifacts: ReadonlyArray<StudioArtifactWithVersions>;
  readonly modelLabel: string | null;
  readonly activeReveal: StudioController["revealTarget"];
  readonly studio: StudioController;
}) {
  const runHighlighted = activeReveal?.runId === run.runId;
  return (
    <div
      data-studio-run-id={run.runId}
      data-highlighted={runHighlighted ? "true" : undefined}
      className={cn(
        "flex w-full min-w-0 flex-col gap-2.5 rounded-xl transition-shadow",
        runHighlighted ? "ring-2 ring-ring/60 ring-offset-4 ring-offset-background" : "",
      )}
    >
      <StudioRunContext
        run={run}
        activities={activities}
        approvals={approvals}
        modelLabel={modelLabel}
        onDecideApproval={studio.decideApproval}
      />
      {artifacts.map((item) => (
        <HighlightedStudioFileCard
          key={item.artifact.artifactId}
          item={item}
          highlighted={activeReveal?.artifactId === item.artifact.artifactId}
          studio={studio}
        />
      ))}
    </div>
  );
}

/**
 * Main column for the Studio place matching Paper Iteration 2:
 * - Calm header with conversation title and active model/provider context.
 * - Chronological timeline of user messages, streaming/finalized responses,
 *   live Activity + Activity History, optional agent-emitted Plan, Private
 *   Approval cards, and Interrupted-run recovery banner.
 * - Consent-guided provider setup card whenever the chosen CLI is not ready.
 */
export function StudioPage({
  studio,
  notices,
}: {
  readonly studio: StudioController;
  readonly notices?: ReactNode;
}) {
  if (studio.sidebarTab === "files") {
    return <StudioFilesView studio={studio} notices={notices} />;
  }
  return <StudioChatView studio={studio} notices={notices} />;
}

function StudioChatView({
  studio,
  notices,
}: {
  readonly studio: StudioController;
  readonly notices?: ReactNode;
}) {
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const timelineContentRef = useRef<HTMLDivElement>(null);
  const scrollEndRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const lastObservedHeightRef = useRef<number | null>(null);

  const capabilities = studio.snapshot?.capabilities ?? [];
  const selectedCapability: RunnerProviderCapability | undefined = capabilities.find(
    (c) => c.provider === studio.target.provider,
  );
  // While initial capabilities are still loading (empty list), avoid flashing a false setup card.
  const providerReady = capabilities.length === 0 || selectedCapability?.status === "ready";

  // Gate chatPage strictly on `selectedChatId` so switching chats never flashes the prior chat.
  const chatPage =
    studio.chatPage !== null && studio.chatPage.chat.chatId === studio.selectedChatId
      ? studio.chatPage
      : null;
  const messages = chatPage?.messages ?? [];
  const runs = chatPage?.runs ?? [];
  const approvals = chatPage?.approvals ?? [];
  const activitiesByRun = chatPage?.activitiesByRun ?? {};
  const artifacts = chatPage?.artifacts ?? emptyArtifacts;
  const chatWorkDir = chatPage?.chat.workDir ?? null;

  const activeRun: StudioRun | undefined = runs.find((run) => !isTerminalRunStatus(run.status));
  const latestRun: StudioRun | undefined = runs.at(-1);
  const showInterruptedBanner =
    activeRun === undefined && latestRun !== undefined && latestRun.status === "interrupted";

  const runsById = new Map(runs.map((r) => [r.runId, r]));
  const userMessageIds = new Set<string>();
  const firstAssistantMessageIdByRun = new Map<string, string>();
  for (const message of messages) {
    if (message.role === "user") {
      userMessageIds.add(message.messageId);
    } else if (
      message.role === "assistant" &&
      message.runId !== null &&
      runsById.has(message.runId) &&
      !firstAssistantMessageIdByRun.has(message.runId)
    ) {
      firstAssistantMessageIdByRun.set(message.runId, message.messageId);
    }
  }
  const { handoffByMessageId, sameProviderSwitchByMessageId, pendingHandoff, hasMultipleModels } =
    computeStudioTimelineSwitches({
      runs,
      messages,
      capabilities,
      composerTarget: studio.target,
      hasActiveRun: activeRun !== undefined,
    });

  const lastScrolledChatIdRef = useRef<string | null>(studio.selectedChatId);
  let activityCount = 0;
  let activityTitleChars = 0;
  let activityDetailChars = 0;
  let activityFailedCount = 0;
  for (const runActivities of Object.values(activitiesByRun)) {
    activityCount += runActivities.length;
    for (const activity of runActivities) {
      activityTitleChars += activity.title.length;
      activityDetailChars += activity.detail?.length ?? 0;
      if (activity.status === "failed") {
        activityFailedCount += 1;
      }
    }
  }
  const latestRunPlanCount = latestRun?.plan?.steps.length ?? 0;
  const hasScrollableContent =
    messages.length > 0 ||
    approvals.length > 0 ||
    activityCount > 0 ||
    latestRunPlanCount > 0 ||
    latestRun?.status === "failed" ||
    latestRun?.status === "interrupted" ||
    pendingHandoff !== null;
  const scrollKey = hasScrollableContent
    ? [
        messages.length,
        messages.at(-1)?.content.length ?? 0,
        approvals.length,
        activityCount,
        activityTitleChars,
        activityDetailChars,
        activityFailedCount,
        latestRunPlanCount,
        latestRun?.status ?? "",
        pendingHandoff !== null ? 1 : 0,
      ].join(":")
    : null;
  const hasPendingReveal =
    studio.revealTarget !== null && studio.revealTarget.chatId === studio.selectedChatId;
  const activeReveal =
    chatPage !== null &&
    studio.revealTarget !== null &&
    studio.revealTarget.chatId === chatPage.chat.chatId
      ? studio.revealTarget
      : null;

  useEffect(() => {
    if (lastScrolledChatIdRef.current !== studio.selectedChatId) {
      lastScrolledChatIdRef.current = studio.selectedChatId;
      lastObservedHeightRef.current = null;
      stickToBottomRef.current = !hasPendingReveal;
    }
    if (hasPendingReveal) {
      // Disengage bottom-sticking so clearing the highlight ring after 2.6s never yanks scroll back down.
      lastObservedHeightRef.current = null;
      stickToBottomRef.current = false;
      return;
    }
    if (scrollKey !== null && stickToBottomRef.current) {
      scrollEndRef.current?.scrollIntoView?.({ block: "end" });
    }
  }, [studio.selectedChatId, scrollKey, hasPendingReveal]);

  useEffect(() => {
    if (hasPendingReveal || typeof ResizeObserver === "undefined") {
      return undefined;
    }
    const content = timelineContentRef.current;
    if (content === null) {
      return undefined;
    }
    lastObservedHeightRef.current = null;
    const observer = new ResizeObserver((entries) => {
      const nextHeight =
        entries.at(-1)?.contentRect.height ?? content.getBoundingClientRect().height;
      const previousHeight = lastObservedHeightRef.current;
      lastObservedHeightRef.current = nextHeight;
      if (previousHeight !== null && nextHeight > previousHeight && stickToBottomRef.current) {
        scrollEndRef.current?.scrollIntoView?.({ block: "end" });
      }
    });
    observer.observe(content);
    return () => {
      lastObservedHeightRef.current = null;
      observer.disconnect();
    };
  }, [hasPendingReveal]);

  const { clearRevealTarget } = studio;
  useEffect(() => {
    if (activeReveal === null) {
      return undefined;
    }
    const container = scrollContainerRef.current;
    if (container !== null) {
      const targetEl =
        Array.from(container.querySelectorAll<HTMLElement>("[data-studio-artifact-id]")).find(
          (el) => el.dataset.studioArtifactId === activeReveal.artifactId,
        ) ??
        (activeReveal.runId !== null
          ? Array.from(container.querySelectorAll<HTMLElement>("[data-studio-run-id]")).find(
              (el) => el.dataset.studioRunId === activeReveal.runId,
            )
          : undefined);
      targetEl?.scrollIntoView?.({ behavior: "smooth", block: "center" });
    }
    const timer = setTimeout(() => {
      clearRevealTarget(activeReveal.token);
    }, 2_600);
    return () => {
      clearTimeout(timer);
    };
  }, [activeReveal, clearRevealTarget]);

  const handleTimelineScroll = () => {
    const el = scrollContainerRef.current;
    if (el === null) {
      return;
    }
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distanceFromBottom <= autoScrollThresholdPx;
  };
  const artifactsByRunId = new Map<string, Array<StudioArtifactWithVersions>>();
  const unlinkedArtifacts: Array<StudioArtifactWithVersions> = [];
  for (const item of artifacts) {
    const latestRunId = item.versions[0]?.runId ?? null;
    if (latestRunId !== null && runsById.has(latestRunId)) {
      const list = artifactsByRunId.get(latestRunId);
      if (list !== undefined) {
        list.push(item);
      } else {
        artifactsByRunId.set(latestRunId, [item]);
      }
    } else {
      unlinkedArtifacts.push(item);
    }
  }

  const approvalsByRunId = new Map<string, Array<StudioApproval>>();
  for (const approval of approvals) {
    const list = approvalsByRunId.get(approval.runId);
    if (list !== undefined) {
      list.push(approval);
    } else {
      approvalsByRunId.set(approval.runId, [approval]);
    }
  }

  // Anchor visible textless runs (stopped/failed/working/approval/artifact runs without an
  // assistant message) directly below their originating user message so chronological order
  // stays intact instead of dumping earlier turns at the bottom of the chat.
  const textlessRunsByUserMessageId = new Map<string, Array<StudioRun>>();
  const unanchoredTextlessRuns: Array<StudioRun> = [];
  for (const run of runs) {
    if (firstAssistantMessageIdByRun.has(run.runId)) {
      continue;
    }
    const runActivities = activitiesByRun[run.runId] ?? [];
    const runApprovals = approvalsByRunId.get(run.runId) ?? [];
    const runArtifacts = artifactsByRunId.get(run.runId) ?? [];
    const hasVisibleRunState =
      !isTerminalRunStatus(run.status) ||
      run.status === "failed" ||
      runActivities.length > 0 ||
      (run.plan !== null && run.plan.steps.length > 0) ||
      runApprovals.length > 0 ||
      runArtifacts.length > 0;
    if (!hasVisibleRunState) {
      continue;
    }
    if (userMessageIds.has(run.userMessageId)) {
      const list = textlessRunsByUserMessageId.get(run.userMessageId);
      if (list !== undefined) {
        list.push(run);
      } else {
        textlessRunsByUserMessageId.set(run.userMessageId, [run]);
      }
    } else {
      unanchoredTextlessRuns.push(run);
    }
  }
  const activeNotice = studio.notice ?? studio.snapshot?.notice ?? null;

  const previewArtifactItem =
    studio.previewTarget !== null
      ? artifacts.find((item) => item.artifact.artifactId === studio.previewTarget?.artifactId)
      : undefined;
  const previewVersionNumber =
    studio.previewTarget !== null && previewArtifactItem !== undefined
      ? (previewArtifactItem.versions.find(
          (v) => v.versionNumber === studio.previewTarget?.versionNumber,
        )?.versionNumber ?? previewArtifactItem.versions[0]?.versionNumber)
      : undefined;

  const {
    readArtifactPreview,
    openArtifactPreview,
    restoreArtifactVersion,
    revealArtifact,
    openArtifactExternal,
    saveArtifactCopy,
    closeArtifactPreview,
  } = studio;

  const readPreviewBytes = useMemo(
    () => makeStudioPreviewBytesReader(readArtifactPreview),
    [readArtifactPreview],
  );

  const resolveStudioLocalLink = useMemo(() => {
    const normalizedWorkDir =
      chatWorkDir !== null && chatWorkDir.trim().length > 0
        ? normalizePosixPath(chatWorkDir.trim()).replace(/\/+$/, "")
        : null;
    const byExactPath = new Map<string, StudioArtifactWithVersions>();
    const byLowerPath = new Map<string, StudioArtifactWithVersions>();
    for (const item of artifacts) {
      const rel = normalizePosixPath(item.artifact.relativePath).replace(/^\/+/, "");
      byExactPath.set(rel, item);
      byLowerPath.set(rel.toLowerCase(), item);
    }
    const findArtifact = (candidate: string): StudioArtifactWithVersions | undefined =>
      byExactPath.get(candidate) ?? byLowerPath.get(candidate.toLowerCase());

    return (filePath: string, label: string): MarkdownLocalLinkResolution => {
      const normalizedPath = normalizePosixPath(filePath);
      const relCandidate = stripWorkDirPrefix(normalizedPath, normalizedWorkDir);
      let matched: StudioArtifactWithVersions | undefined;
      if (relCandidate !== null) {
        matched = findArtifact(relCandidate);
        if (matched === undefined && relCandidate.startsWith("work/")) {
          matched = findArtifact(relCandidate.slice("work/".length));
        }
      }
      if (matched === undefined) {
        const workMarker = "/work/";
        const workIdx = normalizedPath.lastIndexOf(workMarker);
        if (workIdx !== -1) {
          const afterWork = normalizedPath.slice(workIdx + workMarker.length);
          if (afterWork.length > 0) {
            matched = findArtifact(afterWork);
          }
        }
      }
      if (matched !== undefined) {
        const latestVersion = matched.versions[0]?.versionNumber;
        const artifactId = matched.artifact.artifactId;
        return {
          ...(shouldShortenPathLabel(label, normalizedWorkDir)
            ? { label: matched.artifact.displayName }
            : {}),
          title: matched.artifact.relativePath,
          ...(latestVersion !== undefined
            ? { onOpen: () => openArtifactPreview(artifactId, latestVersion) }
            : {}),
        };
      }

      const displayPath = relCandidate ?? normalizedPath;
      return {
        ...(shouldShortenPathLabel(label, normalizedWorkDir) ? { label: displayPath } : {}),
        title: displayPath,
      };
    };
  }, [artifacts, chatWorkDir, openArtifactPreview]);

  const previewSource: FilePreviewSource | null =
    previewArtifactItem !== undefined && previewVersionNumber !== undefined
      ? buildStudioPreviewSource({
          artifact: previewArtifactItem.artifact,
          versions: previewArtifactItem.versions,
          activeVersionNumber: previewVersionNumber,
          readBytes: readPreviewBytes,
        })
      : null;

  const previewActions: FilePreviewActions | null =
    previewArtifactItem !== undefined && previewVersionNumber !== undefined
      ? {
          onSelectVersion: (nextVersion) =>
            openArtifactPreview(previewArtifactItem.artifact.artifactId, nextVersion),
          onRestoreVersion: (versionNumber) =>
            restoreArtifactVersion(previewArtifactItem.artifact.artifactId, versionNumber),
          onReveal: () =>
            revealArtifact(previewArtifactItem.artifact.artifactId, previewVersionNumber),
          onOpenExternal: () =>
            openArtifactExternal(previewArtifactItem.artifact.artifactId, previewVersionNumber),
          onSaveCopy: () =>
            saveArtifactCopy(previewArtifactItem.artifact.artifactId, previewVersionNumber),
          onClose: closeArtifactPreview,
        }
      : null;

  const headerTitle =
    chatPage !== null && chatPage.chat.title.trim().length > 0
      ? chatPage.chat.title
      : "New conversation";

  return (
    <main
      aria-label="Studio"
      className="relative flex min-h-0 flex-1 flex-row overflow-hidden bg-background"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <PageHeader
          title={headerTitle}
          meta={formatProviderModelLabel(studio.target, capabilities)}
        />
        {notices}

        {activeNotice !== null ? (
          <div className="px-6 pt-3">
            <Notice text={activeNotice} />
          </div>
        ) : null}

        <div
          ref={scrollContainerRef}
          onScroll={handleTimelineScroll}
          className="min-h-0 flex-1 overflow-y-auto px-6 py-6"
        >
          <div
            ref={timelineContentRef}
            className="mx-auto flex w-full max-w-3xl min-w-0 flex-col gap-5"
          >
            {selectedCapability !== undefined && selectedCapability.status !== "ready" ? (
              <StudioProviderSetupCard
                capability={selectedCapability}
                onAction={studio.triggerProviderAction}
              />
            ) : null}

            {messages.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-2 py-16 text-center">
                <div className="flex size-10 items-center justify-center rounded-xl border border-border bg-card text-muted-foreground">
                  <SparklesIcon aria-hidden="true" className="size-5" />
                </div>
                <h2 className="font-display text-[17px]/6 font-semibold text-foreground">
                  Private Agentic Studio
                </h2>
                <p className="max-w-md text-[13px]/5 text-muted-foreground">
                  Work privately with Claude Code, Codex, or Antigravity on your machine. Everything
                  stays on disk inside your account&apos;s isolated Studio folder.
                </p>
              </div>
            ) : (
              messages.map((message) => {
                const linkedRun = message.runId !== null ? runsById.get(message.runId) : undefined;
                const handoffMarker = handoffByMessageId.get(message.messageId);
                const sameProviderSwitchNote = sameProviderSwitchByMessageId.get(message.messageId);
                const showRunContext =
                  linkedRun !== undefined &&
                  message.role === "assistant" &&
                  firstAssistantMessageIdByRun.get(linkedRun.runId) === message.messageId;
                const runArtifacts =
                  showRunContext && linkedRun !== undefined
                    ? (artifactsByRunId.get(linkedRun.runId) ?? [])
                    : [];
                const anchoredTextlessRuns =
                  message.role === "user"
                    ? (textlessRunsByUserMessageId.get(message.messageId) ?? [])
                    : [];

                return (
                  <Fragment key={message.messageId}>
                    {handoffMarker !== undefined ? (
                      <StudioContextHandoffDivider handoff={handoffMarker} />
                    ) : null}
                    <div
                      className={cn(
                        "flex min-w-0 flex-col gap-2.5",
                        message.role === "user" ? "items-end" : "items-start",
                      )}
                    >
                      {message.role === "user" ? (
                        <div className="flex max-w-[85%] min-w-0 flex-col items-end gap-1.5">
                          {sameProviderSwitchNote !== undefined ? (
                            <div
                              data-studio-same-provider-switch="true"
                              className="text-right text-[11px]/4 text-muted-foreground"
                            >
                              {sameProviderSwitchNote}
                            </div>
                          ) : null}
                          {message.attachments.length > 0 ? (
                            <ul
                              aria-label="Message attachments"
                              className="flex flex-wrap justify-end gap-1.5"
                            >
                              {message.attachments.map((file) => (
                                <li
                                  key={file.relativePath}
                                  className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5 text-[12px]/4 text-muted-foreground"
                                >
                                  <PaperclipIcon aria-hidden="true" className="size-3 shrink-0" />
                                  <span className="max-w-[180px] truncate text-foreground">
                                    {file.name}
                                  </span>
                                  <span className="text-[11px]">
                                    {formatFileSize(file.sizeBytes)}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          ) : null}
                          <div className="max-w-full rounded-2xl border border-border bg-muted/50 px-4 py-2.5 text-[14px]/6 wrap-anywhere whitespace-pre-wrap text-foreground">
                            {message.content}
                          </div>
                        </div>
                      ) : (
                        <div
                          data-studio-run-id={linkedRun?.runId}
                          data-highlighted={
                            activeReveal !== null &&
                            linkedRun !== undefined &&
                            activeReveal.runId === linkedRun.runId
                              ? "true"
                              : undefined
                          }
                          className={cn(
                            "flex w-full min-w-0 flex-col gap-2.5 rounded-xl transition-shadow",
                            activeReveal !== null &&
                              linkedRun !== undefined &&
                              activeReveal.runId === linkedRun.runId
                              ? "ring-2 ring-ring/60 ring-offset-4 ring-offset-background"
                              : "",
                          )}
                        >
                          {showRunContext && linkedRun !== undefined ? (
                            <StudioRunContext
                              run={linkedRun}
                              activities={activitiesByRun[linkedRun.runId] ?? []}
                              approvals={approvalsByRunId.get(linkedRun.runId) ?? []}
                              modelLabel={
                                hasMultipleModels
                                  ? formatProviderModelLabel(linkedRun.target, capabilities)
                                  : null
                              }
                              onDecideApproval={studio.decideApproval}
                            />
                          ) : null}

                          {message.content.length > 0 ? (
                            <MarkdownContent
                              text={message.content}
                              className="gap-2 text-[14px]/6"
                              showCopyButton
                              onOpenLink={openStudioExternalLink}
                              resolveLocalLink={resolveStudioLocalLink}
                            />
                          ) : null}

                          {runArtifacts.map((item) => (
                            <HighlightedStudioFileCard
                              key={item.artifact.artifactId}
                              item={item}
                              highlighted={activeReveal?.artifactId === item.artifact.artifactId}
                              studio={studio}
                            />
                          ))}
                        </div>
                      )}
                    </div>
                    {anchoredTextlessRuns.map((run) => (
                      <StudioTextlessRunBlock
                        key={run.runId}
                        run={run}
                        activities={activitiesByRun[run.runId] ?? []}
                        approvals={approvalsByRunId.get(run.runId) ?? []}
                        artifacts={artifactsByRunId.get(run.runId) ?? []}
                        modelLabel={
                          hasMultipleModels
                            ? formatProviderModelLabel(run.target, capabilities)
                            : null
                        }
                        activeReveal={activeReveal}
                        studio={studio}
                      />
                    ))}
                  </Fragment>
                );
              })
            )}

            {/* Show textless runs with no matching user message (e.g. standalone recovery runs) */}
            {unanchoredTextlessRuns.map((run) => (
              <StudioTextlessRunBlock
                key={run.runId}
                run={run}
                activities={activitiesByRun[run.runId] ?? []}
                approvals={approvalsByRunId.get(run.runId) ?? []}
                artifacts={artifactsByRunId.get(run.runId) ?? []}
                modelLabel={
                  hasMultipleModels ? formatProviderModelLabel(run.target, capabilities) : null
                }
                activeReveal={activeReveal}
                studio={studio}
              />
            ))}

            {/* Show chat files updated externally or restored without a linked run */}
            {unlinkedArtifacts.map((item) => (
              <HighlightedStudioFileCard
                key={item.artifact.artifactId}
                item={item}
                highlighted={activeReveal?.artifactId === item.artifact.artifactId}
                studio={studio}
              />
            ))}

            {showInterruptedBanner && latestRun !== undefined ? (
              <StudioInterruptedBanner
                run={latestRun}
                busy={studio.busyAction}
                onRecover={studio.recoverRun}
              />
            ) : null}

            {pendingHandoff !== null ? (
              <StudioContextHandoffDivider handoff={pendingHandoff} pending />
            ) : null}

            <div ref={scrollEndRef} />
          </div>
        </div>

        <StudioComposer
          chatId={studio.selectedChatId}
          initialDraft={chatPage?.chat.draftText ?? ""}
          draftLoaded={chatPage !== null}
          persistedAttachments={
            studio.selectedChatId !== null
              ? studio.attachmentsByChat[studio.selectedChatId]
              : undefined
          }
          focusRequestToken={studio.focusComposerToken}
          target={studio.target}
          capabilities={capabilities}
          favorites={studio.favorites}
          stickyEfforts={studio.stickyEfforts}
          activeRunId={activeRun?.runId ?? null}
          providerReady={providerReady}
          busyAction={studio.busyAction}
          onDraftChange={studio.saveDraft}
          onAttachmentsChange={studio.setChatAttachments}
          onChangeTarget={studio.setTarget}
          onToggleFavorite={studio.toggleFavorite}
          onRefreshCapabilities={studio.refreshCapabilities}
          onPickAttachments={studio.pickAttachments}
          onSend={studio.sendPrompt}
          onStop={studio.cancelRun}
        />
      </div>

      {previewSource !== null && previewActions !== null ? (
        <FilePreviewShell
          source={previewSource}
          actions={previewActions}
          busy={studio.busyAction}
        />
      ) : null}
    </main>
  );
}
