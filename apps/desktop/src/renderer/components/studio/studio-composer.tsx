import type { StudioAttachmentRef, StudioRun } from "@zeke/shared";
import { isTerminalRunStatus } from "@zeke/shared/studioState";
import { ArrowUpIcon, LockIcon, PlusIcon, SquareIcon, XIcon } from "lucide-react";
import {
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { buildRunTarget, supportedPermissionModesFor } from "../../lib/studioModels.ts";
import { draftKeyOf, useStudioStore } from "../../lib/studioStore.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { studioCardClass } from "./studio-card.tsx";
import { studioColumnClass, studioGutterClass } from "./studio-chat-layout.ts";
import { StudioThreadPlace } from "./studio-codebase-picker.tsx";
import { StudioPendingAttachmentChips } from "./studio-file-chips.tsx";
import { StudioModelPicker } from "./studio-model-picker.tsx";
import { StudioPermissionControl } from "./studio-permission-control.tsx";

const postStopGuardMillis = 500;
const draftDebounceMillis = 400;
/** Send, Stop and Queue: one round shape. Off, it stays a filled circle, in the muted colours. */
const roundActionClass = cn(
  "size-7.5 rounded-full px-0",
  "data-disabled:bg-muted data-disabled:text-muted-foreground data-disabled:opacity-100",
);
const emptyPendingAttachments: ReadonlyArray<StudioAttachmentRef> = [];

/**
 * Calm private-chat Studio composer:
 * - Plain `<textarea>` (never `contenteditable`) with IME composition safety
 *   and keyboard shortcuts (Enter to send, Shift+Enter newline, Escape stops).
 * - Narrow Zustand selectors so streaming text deltas do NOT re-render the
 *   composer.
 * - One raised box: the text, and under it attaching, the four-tier permission
 *   control (non-Full-access choices stick for new threads; Full access applies
 *   to the current thread only), the split model picker (harness rail,
 *   favorites, search, reasoning effort) and a round Send, which queues while a
 *   task runs, with Stop beside it. Below the box, where the thread works
 *   (`studio-codebase-picker.tsx`). No billing or local-machine controls.
 * - Its own `@container`: in a narrow pane the words give way before a control
 *   does.
 * - 500ms post-stop guard prevents accidental sends immediately after Stop.
 * - While a task runs the box stays open: sending queues the message (Main runs
 *   a thread's messages one at a time, in order), and a "Queued next" strip
 *   lists what waits, each with Cancel.
 */
export const StudioComposer = memo(function StudioComposer() {
  const selectedChatId = useStudioStore((s) => s.selectedChatId);
  const newChatProjectId = useStudioStore((s) => s.newChatProjectId);
  const draftKey = draftKeyOf(selectedChatId, newChatProjectId);
  const draft = useStudioStore((s) => s.draftsByChat[draftKey] ?? "");
  const pendingAttachments = useStudioStore(
    (s) => s.pendingAttachmentsByChat[draftKey] ?? emptyPendingAttachments,
  );
  const selectedProvider = useStudioStore((s) => s.selectedProvider);
  const selectedModel = useStudioStore((s) => s.selectedModel);
  const selectedReasoningEffort = useStudioStore((s) => s.selectedReasoningEffort);
  const selectedModelOptions = useStudioStore((s) => s.selectedModelOptions);
  const selectedPermissionMode = useStudioStore((s) => s.selectedPermissionMode);
  const fullAccessAcknowledged = useStudioStore((s) => s.fullAccessAcknowledged);
  const studioVisible = useStudioStore((s) => s.visible);
  const favorites = useStudioStore((s) => s.favorites);
  const capabilities = useStudioStore((s) => s.capabilities);
  const sending = useStudioStore((s) => s.sending);
  const loadingHandoffPreview = useStudioStore((s) => s.loadingHandoffPreview);
  const busyAction = useStudioStore((s) => s.busyAction);
  const activeRuns = useStudioStore((s) => s.activeRuns);
  // Active (non-queued) runs always sort ahead of queued follow-ups, even on tied timestamps.
  const chatRuns = useMemo(
    () =>
      selectedChatId === null
        ? []
        : activeRuns
            .filter((run) => run.chatId === selectedChatId && !isTerminalRunStatus(run.status))
            .toSorted(
              (a, b) =>
                Number(a.status === "queued") - Number(b.status === "queued") ||
                a.createdAt.localeCompare(b.createdAt) ||
                a.runId.localeCompare(b.runId),
            ),
    [activeRuns, selectedChatId],
  );
  const activeRunId = chatRuns[0]?.runId ?? null;
  const queuedRuns = useMemo(() => chatRuns.slice(1), [chatRuns]);
  const stickyModelOptions = useStudioStore((s) => s.stickyModelOptions);
  const stickyEfforts = useStudioStore((s) => s.stickyEfforts);
  const lastModels = useStudioStore((s) => s.lastModels);
  const actions = useStudioStore((s) => s.actions);

  const [stopGuardActive, setStopGuardActive] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const composingRef = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stopGuardTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevChatIdRef = useRef<string | null>(selectedChatId);

  const currentTarget = useMemo(
    () =>
      buildRunTarget(
        {
          provider: selectedProvider,
          model: selectedModel,
          reasoningEffort: selectedReasoningEffort,
          extra: selectedModelOptions,
        },
        selectedPermissionMode,
        capabilities,
      ),
    [
      selectedProvider,
      selectedModel,
      selectedReasoningEffort,
      selectedModelOptions,
      selectedPermissionMode,
      capabilities,
    ],
  );

  const supportedPermissionModes = useMemo(
    () => supportedPermissionModesFor(selectedProvider, capabilities),
    [selectedProvider, capabilities],
  );
  const selectedCapability = capabilities.find((cap) => cap.provider === selectedProvider);
  const providerReady = selectedCapability === undefined || selectedCapability.status === "ready";

  // Flush debounced draft to SQLite when switching away from a chat or unmounting.
  useEffect(() => {
    const prev = prevChatIdRef.current;
    prevChatIdRef.current = selectedChatId;
    if (prev !== null && prev !== selectedChatId) {
      if (draftTimerRef.current !== null) {
        clearTimeout(draftTimerRef.current);
        draftTimerRef.current = null;
      }
      void actions.flushDraft(prev);
    }
  }, [selectedChatId, actions]);

  useEffect(() => {
    return () => {
      if (draftTimerRef.current !== null) {
        clearTimeout(draftTimerRef.current);
        draftTimerRef.current = null;
      }
      if (stopGuardTimerRef.current !== null) {
        clearTimeout(stopGuardTimerRef.current);
        stopGuardTimerRef.current = null;
      }
      if (prevChatIdRef.current !== null) {
        void actions.flushDraft(prevChatIdRef.current);
      }
    };
  }, [actions]);

  const scheduleDraftFlush = (chatId: string | null) => {
    if (draftTimerRef.current !== null) {
      clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
    if (chatId === null) {
      return;
    }
    draftTimerRef.current = setTimeout(() => {
      draftTimerRef.current = null;
      void actions.flushDraft(chatId);
    }, draftDebounceMillis);
  };

  const hasDraft = draft.trim().length > 0;
  const canSend =
    hasDraft &&
    providerReady &&
    !sending &&
    !loadingHandoffPreview &&
    !busyAction &&
    !stopGuardActive;

  const submit = async () => {
    if (!canSend) {
      return;
    }
    if (draftTimerRef.current !== null) {
      clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
    await actions.requestHandoffOrSend(draft);
  };

  const handleStop = async () => {
    if (activeRunId === null) {
      return;
    }
    setStopGuardActive(true);
    if (stopGuardTimerRef.current !== null) {
      clearTimeout(stopGuardTimerRef.current);
    }
    stopGuardTimerRef.current = setTimeout(() => {
      stopGuardTimerRef.current = null;
      setStopGuardActive(false);
    }, postStopGuardMillis);
    await actions.cancelRun(activeRunId);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Escape" && activeRunId !== null) {
      event.preventDefault();
      void handleStop();
      return;
    }
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.altKey &&
      !composingRef.current &&
      !event.nativeEvent.isComposing
    ) {
      event.preventDefault();
      void submit();
    }
  };

  const attachmentsDisabled =
    activeRunId !== null || busyAction || sending || loadingHandoffPreview;

  // The whole box looks like the field, so a press on its empty space is one on the text.
  const focusTextFromEmptySpace = (event: MouseEvent<HTMLDivElement>) => {
    const { target } = event;
    if (
      event.button !== 0 ||
      !(target instanceof Element) ||
      // A menu's presses arrive here too, through React, though it is drawn elsewhere.
      !event.currentTarget.contains(target) ||
      target.closest("button, textarea") !== null
    ) {
      return;
    }
    event.preventDefault();
    textareaRef.current?.focus();
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (attachmentsDisabled || !event.dataTransfer.types.includes("Files")) {
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    if (!dragActive) {
      setDragActive(true);
    }
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) {
      return;
    }
    setDragActive(false);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    setDragActive(false);
    if (attachmentsDisabled) {
      return;
    }
    const dropped = Array.from(event.dataTransfer.files);
    if (dropped.length === 0) {
      return;
    }
    event.preventDefault();
    void actions.importAttachments(dropped);
  };

  return (
    <div className="@container shrink-0 bg-background">
      <div className={cn("overflow-hidden pb-4.5", studioGutterClass)}>
        {selectedChatId !== null && queuedRuns.length > 0 ? (
          <StudioQueuedNextStrip
            chatId={selectedChatId}
            runs={queuedRuns}
            onCancel={(runId) => {
              void actions.cancelRun(runId);
            }}
          />
        ) : null}
        <div
          onMouseDown={focusTextFromEmptySpace}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className={cn(
            studioColumnClass,
            "flex cursor-text flex-col gap-3.5 rounded-2xl border bg-card px-4.5 py-3.5 shadow-xs transition-colors",
            dragActive
              ? "border-foreground/50"
              : "border-pane-border focus-within:border-border-strong",
          )}
        >
          <StudioPendingAttachmentChips
            attachments={pendingAttachments}
            disabled={attachmentsDisabled}
            onRemove={(relativePath) =>
              actions.removePendingAttachment(selectedChatId, relativePath)
            }
          />

          <textarea
            ref={textareaRef}
            aria-label="Message Studio"
            rows={1}
            value={draft}
            onChange={(event) => {
              actions.setDraft(selectedChatId, event.target.value);
              scheduleDraftFlush(selectedChatId);
            }}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onKeyDown={handleKeyDown}
            placeholder={
              selectedChatId === null
                ? "Ask Studio to research, draft, or build…"
                : "Message this thread…"
            }
            className="max-h-60 min-h-6 w-full resize-none overflow-y-auto bg-transparent text-reading text-foreground field-sizing-content placeholder:text-muted-foreground focus:outline-none"
          />

          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Attach files"
              title="Attach files"
              disabled={attachmentsDisabled}
              onClick={() => {
                void actions.pickAttachments();
              }}
              className="-ml-1.5 text-muted-foreground"
            >
              <PlusIcon aria-hidden="true" />
            </Button>
            <StudioPermissionControl
              mode={selectedPermissionMode}
              provider={selectedProvider}
              supportedModes={supportedPermissionModes}
              fullAccessAcknowledged={fullAccessAcknowledged}
              disabled={activeRunId !== null}
              onSelect={actions.setPermissionMode}
              onAcknowledgeFullAccess={actions.acknowledgeFullAccess}
            />
            <div className="ml-auto flex min-w-0 items-center gap-2">
              <StudioModelPicker
                target={currentTarget}
                capabilities={capabilities}
                favorites={favorites}
                stickyOptions={stickyModelOptions}
                stickyEfforts={stickyEfforts}
                lastModels={lastModels}
                disabled={activeRunId !== null}
                shortcutEnabled={studioVisible}
                onSelectModel={actions.setModelSelection}
                onSelectOption={actions.setModelOption}
                onSelectEffort={actions.setReasoningEffort}
                onToggleFavorite={actions.toggleFavorite}
                onRefreshCapabilities={actions.refreshCapabilities}
              />
              {/* Beside Send, never in its place: a second press on Send or Queue must not stop the task. */}
              {activeRunId !== null ? (
                <Button
                  type="button"
                  variant={hasDraft ? "outline" : "default"}
                  aria-label="Stop task"
                  title="Stop task"
                  onClick={() => {
                    void handleStop();
                  }}
                  className={roundActionClass}
                >
                  <SquareIcon aria-hidden="true" className="size-3 fill-current" />
                </Button>
              ) : null}
              <Button
                type="button"
                aria-label={activeRunId === null ? "Send message" : "Queue message"}
                title={activeRunId === null ? "Send message" : "Queue message"}
                disabled={!canSend}
                onClick={() => {
                  void submit();
                }}
                className={roundActionClass}
              >
                <ArrowUpIcon aria-hidden="true" strokeWidth={2.25} />
              </Button>
            </div>
          </div>
        </div>
        <div
          className={cn(
            studioColumnClass,
            "mt-2 flex min-h-6 items-center justify-between gap-3 px-1.5 text-xs text-muted-foreground",
          )}
        >
          <StudioThreadPlace disabled={activeRunId !== null || sending} />
          <span className="ml-auto flex shrink-0 items-center gap-1.5">
            <LockIcon aria-hidden="true" className="size-3" />
            Private to you
          </span>
        </div>
      </div>
    </div>
  );
});

const queuedPreviewChars = 140;

/**
 * Messages waiting behind the running task, oldest first. Its own component so
 * only it reads the thread's messages (for their text), never the composer.
 */
function StudioQueuedNextStrip({
  chatId,
  runs,
  onCancel,
}: {
  readonly chatId: string;
  readonly runs: ReadonlyArray<StudioRun>;
  readonly onCancel: (runId: string) => void;
}) {
  const messages = useStudioStore((s) => s.chatPages[chatId]?.messages);
  const textOf = (run: StudioRun): string => {
    const content = messages?.find((message) => message.messageId === run.userMessageId)?.content;
    const oneLine = (content ?? "").replace(/\s+/gu, " ").trim();
    if (oneLine.length === 0) {
      return "Queued message";
    }
    return oneLine.length > queuedPreviewChars
      ? `${oneLine.slice(0, queuedPreviewChars - 1)}…`
      : oneLine;
  };

  return (
    <section
      aria-label="Queued next"
      className={cn(
        studioCardClass,
        studioColumnClass,
        "mb-2 flex flex-col gap-1 py-2 pr-2.5 pl-4",
      )}
    >
      <h2 className="text-xs font-medium text-muted-foreground">Queued next</h2>
      <ol className="flex flex-col gap-0.5">
        {runs.map((run) => {
          const text = textOf(run);
          return (
            <li key={run.runId} className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-detail text-foreground">{text}</span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label={`Cancel queued message: ${text}`}
                onClick={() => onCancel(run.runId)}
                className="shrink-0 px-1.5 text-muted-foreground hover:text-foreground"
              >
                <XIcon aria-hidden="true" className="size-3" />
                Cancel
              </Button>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
