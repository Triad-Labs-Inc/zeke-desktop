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
import { modelLabelFor, studioModelKey, studioProviderLabels } from "../../lib/studioModels.ts";
import type { StudioController } from "../../lib/useStudio.ts";
import {
  buildStudioPreviewSource,
  makeStudioPreviewBytesReader,
} from "../../lib/useStudioFiles.ts";
import { cn } from "../../lib/utils.ts";
import { FilePreviewShell } from "../file-preview/file-preview-shell.tsx";
import type { FilePreviewActions, FilePreviewSource } from "../file-preview/file-preview-types.ts";
import { Notice } from "../notice.tsx";
import { PageHeader } from "../page-header.tsx";
import { StudioActivityAndPlan } from "./studio-activity-and-plan.tsx";
import { StudioApprovalCard, StudioInterruptedBanner } from "./studio-approval-card.tsx";
import { StudioComposer } from "./studio-composer.tsx";
import { StudioFileCard } from "./studio-file-card.tsx";
import { StudioFilesView } from "./studio-files-view.tsx";
import { StudioProviderSetupCard } from "./studio-provider-setup.tsx";

const autoScrollThresholdPx = 80;

const formatRunTargetLabel = (
  target: Pick<StudioRun["target"], "provider" | "model">,
  capabilities: ReadonlyArray<RunnerProviderCapability>,
): string =>
  `${studioProviderLabels[target.provider]} · ${modelLabelFor(target.provider, target.model, capabilities)}`;

function StudioModelSwitchDivider({
  label,
  pending = false,
}: {
  readonly label: string;
  readonly pending?: boolean;
}) {
  return (
    <div
      role="separator"
      aria-label={pending ? `Next message will use ${label}` : `Switched to ${label}`}
      data-studio-model-switch={pending ? "pending" : "committed"}
      className="flex items-center gap-3 py-1 text-[11px]/4 text-muted-foreground"
    >
      <div className="h-px flex-1 bg-border" />
      <span className="shrink-0">
        {pending ? `Next message · ${label}` : `Switched to ${label}`}
      </span>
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
    <div className="flex flex-col gap-2">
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
  const scrollEndRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);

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
  const artifacts = chatPage?.artifacts ?? [];

  const activeRun: StudioRun | undefined = runs.find((run) => !isTerminalRunStatus(run.status));
  const latestRun: StudioRun | undefined = runs.at(-1);
  const showInterruptedBanner =
    activeRun === undefined && latestRun !== undefined && latestRun.status === "interrupted";

  const runsById = new Map(runs.map((r) => [r.runId, r]));
  const firstAssistantMessageIdByRun = new Map<string, string>();
  const modelSwitchLabelByMessageId = new Map<string, string>();
  const distinctTargetKeys = new Set<string>();
  const seenRunIds = new Set<string>();
  let previousRunTargetKey: string | null = null;
  for (const message of messages) {
    if (message.runId !== null && runsById.has(message.runId)) {
      if (!seenRunIds.has(message.runId)) {
        seenRunIds.add(message.runId);
        const run = runsById.get(message.runId);
        if (run !== undefined) {
          const targetKey = studioModelKey(run.target.provider, run.target.model);
          distinctTargetKeys.add(targetKey);
          if (previousRunTargetKey !== null && previousRunTargetKey !== targetKey) {
            modelSwitchLabelByMessageId.set(
              message.messageId,
              formatRunTargetLabel(run.target, capabilities),
            );
          }
          previousRunTargetKey = targetKey;
        }
      }
      if (message.role === "assistant" && !firstAssistantMessageIdByRun.has(message.runId)) {
        firstAssistantMessageIdByRun.set(message.runId, message.messageId);
      }
    }
  }
  const hasMultipleModels = distinctTargetKeys.size > 1;
  const pendingModelSwitchLabel =
    activeRun === undefined &&
    previousRunTargetKey !== null &&
    previousRunTargetKey !== studioModelKey(studio.target.provider, studio.target.model)
      ? formatRunTargetLabel(studio.target, capabilities)
      : null;

  const lastScrolledChatIdRef = useRef<string | null>(studio.selectedChatId);
  const scrollSignal =
    messages.length +
    (messages.at(-1)?.content.length ?? 0) +
    approvals.length +
    (pendingModelSwitchLabel !== null ? 1 : 0);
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
      stickToBottomRef.current = !hasPendingReveal;
    }
    if (hasPendingReveal) {
      // Disengage bottom-sticking so clearing the highlight ring after 2.6s never yanks scroll back down.
      stickToBottomRef.current = false;
      return;
    }
    if (scrollSignal > 0 && stickToBottomRef.current) {
      scrollEndRef.current?.scrollIntoView?.({ block: "end" });
    }
  }, [studio.selectedChatId, scrollSignal, hasPendingReveal]);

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
        <PageHeader title={headerTitle} meta={formatRunTargetLabel(studio.target, capabilities)} />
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
          <div className="mx-auto flex max-w-3xl flex-col gap-5">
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
                const modelSwitchLabel = modelSwitchLabelByMessageId.get(message.messageId);
                const showRunContext =
                  linkedRun !== undefined &&
                  message.role === "assistant" &&
                  firstAssistantMessageIdByRun.get(linkedRun.runId) === message.messageId;
                const runArtifacts =
                  showRunContext && linkedRun !== undefined
                    ? (artifactsByRunId.get(linkedRun.runId) ?? [])
                    : [];

                return (
                  <Fragment key={message.messageId}>
                    {modelSwitchLabel !== undefined ? (
                      <StudioModelSwitchDivider label={modelSwitchLabel} />
                    ) : null}
                    <div
                      className={cn(
                        "flex flex-col gap-2.5",
                        message.role === "user" ? "items-end" : "items-start",
                      )}
                    >
                      {message.role === "user" ? (
                        <div className="flex max-w-[85%] flex-col items-end gap-1.5">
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
                          <div className="rounded-2xl border border-border bg-muted/50 px-4 py-2.5 text-[14px]/6 whitespace-pre-wrap text-foreground">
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
                            "flex w-full flex-col gap-2.5 rounded-xl transition-shadow",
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
                              approvals={approvals.filter((a) => a.runId === linkedRun.runId)}
                              modelLabel={
                                hasMultipleModels
                                  ? formatRunTargetLabel(linkedRun.target, capabilities)
                                  : null
                              }
                              onDecideApproval={studio.decideApproval}
                            />
                          ) : null}

                          {message.content.length > 0 ? (
                            <div className="text-[14px]/6 whitespace-pre-wrap text-foreground">
                              {message.content}
                            </div>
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
                  </Fragment>
                );
              })
            )}

            {/* Show active, failed, awaiting-approval, or artifact-producing runs without streamed text */}
            {runs
              .filter((run) => {
                if (firstAssistantMessageIdByRun.has(run.runId)) {
                  return false;
                }
                const runActivities = activitiesByRun[run.runId] ?? [];
                const runApprovals = approvals.filter((a) => a.runId === run.runId);
                const runArtifacts = artifactsByRunId.get(run.runId) ?? [];
                return (
                  !isTerminalRunStatus(run.status) ||
                  run.status === "failed" ||
                  runActivities.length > 0 ||
                  (run.plan !== null && run.plan.steps.length > 0) ||
                  runApprovals.length > 0 ||
                  runArtifacts.length > 0
                );
              })
              .map((run) => {
                const runArtifacts = artifactsByRunId.get(run.runId) ?? [];
                const runHighlighted = activeReveal?.runId === run.runId;
                return (
                  <div
                    key={run.runId}
                    data-studio-run-id={run.runId}
                    data-highlighted={runHighlighted ? "true" : undefined}
                    className={cn(
                      "flex flex-col gap-2.5 rounded-xl transition-shadow",
                      runHighlighted
                        ? "ring-2 ring-ring/60 ring-offset-4 ring-offset-background"
                        : "",
                    )}
                  >
                    <StudioRunContext
                      run={run}
                      activities={activitiesByRun[run.runId] ?? []}
                      approvals={approvals.filter((a) => a.runId === run.runId)}
                      modelLabel={
                        hasMultipleModels ? formatRunTargetLabel(run.target, capabilities) : null
                      }
                      onDecideApproval={studio.decideApproval}
                    />
                    {runArtifacts.map((item) => (
                      <HighlightedStudioFileCard
                        key={item.artifact.artifactId}
                        item={item}
                        highlighted={activeReveal?.artifactId === item.artifact.artifactId}
                        studio={studio}
                      />
                    ))}
                  </div>
                );
              })}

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

            {pendingModelSwitchLabel !== null ? (
              <StudioModelSwitchDivider label={pendingModelSwitchLabel} pending />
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
