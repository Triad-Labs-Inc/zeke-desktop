import type { StudioAttachmentRef } from "@zeke/shared";
import { isTerminalRunStatus } from "@zeke/shared/studioState";
import { ArrowUpIcon, PaperclipIcon, SquareIcon } from "lucide-react";
import {
  type DragEvent,
  type KeyboardEvent,
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { buildRunTarget, supportedPermissionModesFor } from "../../lib/studioModels.ts";
import { draftKeyOf, useStudioStore } from "../../lib/studioStore.ts";
import { Button } from "../ui/button.tsx";
import { StudioCodebasePicker } from "./studio-codebase-picker.tsx";
import { StudioPendingAttachmentChips } from "./studio-file-chips.tsx";
import { StudioModelPicker } from "./studio-model-picker.tsx";
import { StudioPermissionControl } from "./studio-permission-control.tsx";

const postStopGuardMillis = 500;
const draftDebounceMillis = 400;
const emptyPendingAttachments: ReadonlyArray<StudioAttachmentRef> = [];

/**
 * Calm private-chat Studio composer:
 * - Plain `<textarea>` (never `contenteditable`) with IME composition safety
 *   and keyboard shortcuts (Enter to send, Shift+Enter newline, Escape stops).
 * - Narrow Zustand selectors so streaming text deltas do NOT re-render the
 *   composer.
 * - Split model picker (harness rail, favorites, search, reasoning effort) and a
 *   separate four-tier permission pill whose choice sticks for new chats; zero
 *   billing or local-machine controls, and folder pills only in a project with
 *   folders attached (`studio-codebase-picker.tsx`).
 * - 500ms post-stop guard prevents accidental sends immediately after Stop.
 */
export const StudioComposer = memo(function StudioComposer() {
  const selectedChatId = useStudioStore((s) => s.selectedChatId);
  const draftKey = draftKeyOf(selectedChatId);
  const draft = useStudioStore((s) => s.draftsByChat[draftKey] ?? "");
  const pendingAttachments = useStudioStore(
    (s) => s.pendingAttachmentsByChat[draftKey] ?? emptyPendingAttachments,
  );
  const selectedProvider = useStudioStore((s) => s.selectedProvider);
  const selectedModel = useStudioStore((s) => s.selectedModel);
  const selectedReasoningEffort = useStudioStore((s) => s.selectedReasoningEffort);
  const selectedPermissionMode = useStudioStore((s) => s.selectedPermissionMode);
  const fullAccessAcknowledged = useStudioStore((s) => s.fullAccessAcknowledged);
  const studioVisible = useStudioStore((s) => s.visible);
  const favorites = useStudioStore((s) => s.favorites);
  const capabilities = useStudioStore((s) => s.capabilities);
  const sending = useStudioStore((s) => s.sending);
  const loadingHandoffPreview = useStudioStore((s) => s.loadingHandoffPreview);
  const busyAction = useStudioStore((s) => s.busyAction);
  const activeRunId = useStudioStore((s) => {
    if (s.selectedChatId === null) {
      return null;
    }
    const active = s.activeRuns.find(
      (run) => run.chatId === s.selectedChatId && !isTerminalRunStatus(run.status),
    );
    return active?.runId ?? null;
  });
  const actions = useStudioStore((s) => s.actions);

  const [stopGuardActive, setStopGuardActive] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const composingRef = useRef(false);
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
        },
        selectedPermissionMode,
        capabilities,
      ),
    [
      selectedProvider,
      selectedModel,
      selectedReasoningEffort,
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

  const canSend =
    draft.trim().length > 0 &&
    providerReady &&
    !sending &&
    !loadingHandoffPreview &&
    !busyAction &&
    !stopGuardActive &&
    activeRunId === null;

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
    <div className="shrink-0 border-t border-border bg-background px-4 py-3 sm:px-6">
      <div
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className={`mx-auto flex w-full max-w-3xl flex-col gap-2 rounded-xl border bg-card p-3 transition-colors ${
          dragActive ? "border-foreground/50" : "border-border"
        }`}
      >
        <StudioPendingAttachmentChips
          attachments={pendingAttachments}
          disabled={attachmentsDisabled}
          onRemove={(relativePath) => actions.removePendingAttachment(selectedChatId, relativePath)}
        />

        <textarea
          aria-label="Message Studio"
          rows={2}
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
          placeholder="Ask Studio to research, draft, or build…"
          className="max-h-60 min-h-[44px] w-full resize-none overflow-y-auto bg-transparent text-[14px]/5 text-foreground field-sizing-content placeholder:text-muted-foreground focus:outline-none"
        />

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <Button
              type="button"
              variant="ghost"
              size="md"
              aria-label="Attach files"
              disabled={attachmentsDisabled}
              onClick={() => {
                void actions.pickAttachments();
              }}
              className="h-7 gap-1 px-2 text-[12px]/4 text-muted-foreground hover:text-foreground"
            >
              <PaperclipIcon aria-hidden="true" className="size-3.5" />
              Attach
            </Button>
            <StudioModelPicker
              target={currentTarget}
              capabilities={capabilities}
              favorites={favorites}
              disabled={activeRunId !== null}
              shortcutEnabled={studioVisible}
              onSelectModel={actions.setModelSelection}
              onSelectEffort={actions.setReasoningEffort}
              onToggleFavorite={actions.toggleFavorite}
              onRefreshCapabilities={actions.refreshCapabilities}
            />
            <StudioPermissionControl
              mode={selectedPermissionMode}
              provider={selectedProvider}
              supportedModes={supportedPermissionModes}
              fullAccessAcknowledged={fullAccessAcknowledged}
              disabled={activeRunId !== null}
              onSelect={actions.setPermissionMode}
              onAcknowledgeFullAccess={actions.acknowledgeFullAccess}
            />
            <StudioCodebasePicker disabled={activeRunId !== null || sending} />
          </div>

          {activeRunId !== null ? (
            <Button
              type="button"
              variant="secondary"
              size="md"
              aria-label="Stop task"
              onClick={() => {
                void handleStop();
              }}
              className="h-7 gap-1.5 px-2.5 text-[12px]/4"
            >
              <SquareIcon aria-hidden="true" className="size-3 fill-current" />
              Stop
            </Button>
          ) : (
            <Button
              type="button"
              size="md"
              aria-label="Send message"
              disabled={!canSend}
              onClick={() => {
                void submit();
              }}
              className="h-7 gap-1 px-2.5 text-[12px]/4"
            >
              <ArrowUpIcon aria-hidden="true" className="size-3.5" />
              Send
            </Button>
          )}
        </div>
      </div>
    </div>
  );
});
