import type { StudioAttachmentRef, StudioRun } from "@zeke/shared";
import { withPlainStudioMentions } from "@zeke/shared/studioMentions";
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
import { isStudioTalkPaused } from "../../lib/studioSentMail.ts";
import { draftKeyOf, useStudioStore } from "../../lib/studioStore.ts";
import { studioRunsInTurn } from "../../lib/studioThreadStop.ts";
import { showStudioPassage } from "../../lib/studioPassages.ts";
import { studioMessageParts } from "../../lib/studioQuoteParts.ts";
import { useStudioQuoteParts } from "../../lib/useStudioQuoteParts.ts";
import { cn } from "../../lib/utils.ts";
import { MentionButton } from "../mention-picker.tsx";
import { Button } from "../ui/button.tsx";
import { StudioAppPicker } from "./studio-app-picker.tsx";
import { studioCardClass } from "./studio-card.tsx";
import { studioColumnClass, studioGutterClass } from "./studio-chat-layout.ts";
import { StudioThreadPlace } from "./studio-codebase-picker.tsx";
import { StudioDraftText } from "./studio-draft-text.tsx";
import { StudioPendingAttachmentChips } from "./studio-file-chips.tsx";
import { StudioPausedTalks } from "./studio-sent-mail.tsx";
import { StudioHeldMailNotice } from "./studio-thread-mail.tsx";
import {
  StudioQuestionNote,
  studioQuestionNoteId,
  StudioQuestionsInsideNotice,
} from "./studio-question-notices.tsx";
import { StudioModelPicker } from "./studio-model-picker.tsx";
import { StudioPermissionControl } from "./studio-permission-control.tsx";
import { StudioQuoteCard } from "./studio-quote-card.tsx";
import { StudioStoppedNotice, useStudioThreadStop } from "./studio-stop.tsx";

const postStopGuardMillis = 500;
const draftDebounceMillis = 400;
/** Less than two lines of the text. */
const oneLinePx = 40;
/** Send, Stop and Queue: one round shape. Off, it stays a filled circle, in the muted colours. */
const roundActionClass = cn(
  "size-7.5 rounded-full px-0",
  "data-disabled:bg-muted data-disabled:text-muted-foreground data-disabled:opacity-100",
);
const emptyPendingAttachments: ReadonlyArray<StudioAttachmentRef> = [];

/**
 * Studio's message box.
 * - A plain `<textarea>`, never `contenteditable`, so undo, IME composition and
 *   the clipboard stay the system's own. Quoted passages stand between several of them.
 * - Narrow store selectors: streaming text must not re-render it.
 * - Its own `@container`: in a narrow pane the words give way before a control
 *   does, and the model's name last of all.
 * - It stays open while a task runs, as Main runs a thread's messages one at a
 *   time, in order.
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
    () => (selectedChatId === null ? [] : studioRunsInTurn(activeRuns, selectedChatId)),
    [activeRuns, selectedChatId],
  );
  const activeRunId = chatRuns[0]?.runId ?? null;
  const queuedRuns = useMemo(() => chatRuns.slice(1), [chatRuns]);
  const threadStop = useStudioThreadStop(selectedChatId, activeRunId);
  const heldMailCount = useStudioStore((s) =>
    selectedChatId === null ? 0 : (s.heldMailByChat[selectedChatId] ?? 0),
  );
  const openQuestionId = useStudioStore((s) =>
    selectedChatId === null
      ? undefined
      : s.questionsForPerson.find(({ fromChatId }) => fromChatId === selectedChatId)?.id,
  );
  // That question lets these go on too, so one is enough.
  const isTalkPaused = useStudioStore(
    (s) => selectedChatId !== null && isStudioTalkPaused(s.pausedTalks, selectedChatId),
  );
  const stickyModelOptions = useStudioStore((s) => s.stickyModelOptions);
  const stickyEfforts = useStudioStore((s) => s.stickyEfforts);
  const lastModels = useStudioStore((s) => s.lastModels);
  const actions = useStudioStore((s) => s.actions);

  const [stopGuardActive, setStopGuardActive] = useState(false);
  // The next task, or none, takes over just as a press meant for the last one lands. So for
  // a moment Stop keeps its place, where the model picker would slide in, and does nothing.
  const [lastTask, setLastTask] = useState({ chatId: selectedChatId, runId: activeRunId });
  const [justEndedRunId, setJustEndedRunId] = useState<string | null>(null);
  const taskJustEnded = justEndedRunId !== null;
  if (lastTask.chatId !== selectedChatId || lastTask.runId !== activeRunId) {
    setLastTask({ chatId: selectedChatId, runId: activeRunId });
    setJustEndedRunId(lastTask.chatId === selectedChatId ? lastTask.runId : null);
  }
  useEffect(() => {
    if (justEndedRunId === null) {
      return undefined;
    }
    const timer = setTimeout(() => setJustEndedRunId(null), postStopGuardMillis);
    return () => clearTimeout(timer);
  }, [justEndedRunId]);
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

  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const message = useStudioQuoteParts({
    draftKey,
    draft,
    setDraft: (next) => {
      actions.setDraft(selectedChatId, next);
      scheduleDraftFlush(selectedChatId);
    },
  });
  const { parts } = message;
  const hasQuotes = parts.length > 1;
  const partsRef = useRef<HTMLDivElement>(null);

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
    threadStop.clearNotice();
    await actions.requestHandoffOrSend(draft);
  };

  const handleStop = async () => {
    // A second press must not cancel the queued message that has just become the task.
    if (threadStop.label === null || stopGuardActive || taskJustEnded) {
      return;
    }
    setStopGuardActive(true);
    stopGuardTimerRef.current = setTimeout(() => {
      stopGuardTimerRef.current = null;
      setStopGuardActive(false);
    }, postStopGuardMillis);
    await threadStop.stop();
  };

  const focusRemoveButton = (quoteId: string) =>
    partsRef.current
      ?.querySelector<HTMLButtonElement>(`[data-studio-remove-quote="${quoteId}"]`)
      ?.focus();

  /** The keys that go from one text to the next, and to the quote above. */
  const stepsOut = (event: KeyboardEvent<HTMLTextAreaElement>, partId: string): boolean => {
    const { key, currentTarget: textarea } = event;
    const { selectionStart: caret, selectionEnd, value } = textarea;
    if (
      !hasQuotes ||
      composingRef.current ||
      caret !== selectionEnd ||
      event.shiftKey ||
      event.altKey ||
      event.metaKey ||
      event.ctrlKey
    ) {
      return false;
    }
    if (key === "Backspace" && caret === 0) {
      const quoteId = message.quoteAbove(partId);
      if (quoteId === undefined) return false;
      focusRemoveButton(quoteId);
      return true;
    }
    const isOneLine = textarea.clientHeight < oneLinePx;
    if (key === "ArrowUp" && (caret === 0 || isOneLine)) return message.step(partId, -1);
    if (key === "ArrowDown" && (caret === value.length || isOneLine)) {
      return message.step(partId, 1);
    }
    return false;
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>, partId: string) => {
    if (stepsOut(event, partId)) {
      event.preventDefault();
      return;
    }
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
      // A held Enter may have been meant for a question answered just before.
      if (!event.repeat) void submit();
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
      target.closest("button, textarea, [data-studio-quote]") !== null
    ) {
      return;
    }
    event.preventDefault();
    const fields = [...(partsRef.current?.querySelectorAll("textarea") ?? [])];
    const distanceOf = (field: HTMLElement) => {
      const { top, bottom } = field.getBoundingClientRect();
      return Math.max(top - event.clientY, event.clientY - bottom, 0);
    };
    // Also how a place is reached that takes no room yet, above the first quote or between two.
    const [nearest] = fields.toSorted((a, b) => distanceOf(a) - distanceOf(b));
    nearest?.focus();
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
      <div className={cn("overflow-hidden pb-4.5 short:pb-2", studioGutterClass)}>
        <StudioStoppedNotice words={threadStop.notice} />
        {selectedChatId !== null ? <StudioQuestionsInsideNotice chatId={selectedChatId} /> : null}
        {selectedChatId !== null ? <StudioPausedTalks chatId={selectedChatId} /> : null}
        {selectedChatId !== null && heldMailCount > 0 && !isTalkPaused ? (
          <StudioHeldMailNotice
            count={heldMailCount}
            onContinue={() => {
              void actions.continueWithMail(selectedChatId);
            }}
          />
        ) : null}
        {selectedChatId !== null && queuedRuns.length > 0 ? (
          <StudioQueuedNextStrip
            chatId={selectedChatId}
            runs={queuedRuns}
            onCancel={(runId) => {
              void actions.cancelRun(runId);
            }}
          />
        ) : null}
        {openQuestionId !== undefined ? <StudioQuestionNote questionId={openQuestionId} /> : null}
        <div
          ref={setBox}
          onMouseDown={focusTextFromEmptySpace}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className={cn(
            studioColumnClass,
            "flex cursor-text flex-col gap-3.5 rounded-2xl border bg-card px-4.5 py-3.5 shadow-xs transition-colors short:gap-2 short:py-2.5 @max-sm:px-3.5",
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

          <div
            ref={partsRef}
            className={cn(
              "-mx-1",
              hasQuotes && "max-h-80 overflow-y-auto short:max-h-28 [scrollbar-width:thin]",
            )}
          >
            {parts.map((part, index) => {
              const isLast = index === parts.length - 1;
              return part.kind === "quote" ? (
                <div key={part.id} className={cn("mx-1 mb-3", index > 1 && "mt-3")}>
                  <StudioQuoteCard
                    text={part.text}
                    wordsId={`${part.id}-words`}
                    onShow={() => showStudioPassage(part.text, part.source)}
                  >
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label="Remove quote"
                      aria-describedby={`${part.id}-words`}
                      title="Remove quote"
                      data-studio-remove-quote={part.id}
                      onClick={() => message.remove(part.id)}
                      onKeyDown={(event) => {
                        if (event.key === "Backspace" || event.key === "Delete") {
                          event.preventDefault();
                          message.remove(part.id);
                        } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                          event.preventDefault();
                          message.step(part.id, event.key === "ArrowUp" ? -1 : 1);
                        }
                      }}
                      className="-my-0.5 -mr-1 shrink-0 text-muted-foreground"
                    >
                      <XIcon aria-hidden="true" />
                    </Button>
                  </StudioQuoteCard>
                </div>
              ) : (
                <StudioDraftText
                  key={part.id}
                  draftKey={draftKey}
                  draft={part.text}
                  setDraft={(next) => message.changeText(part.id, next)}
                  // Whoever looks for the message box finds the text at its end.
                  label={
                    isLast ? "Message Studio" : `Message Studio, before quote ${index / 2 + 1}`
                  }
                  placeholder={
                    hasQuotes
                      ? undefined
                      : selectedChatId === null
                        ? "Ask Studio to research, draft, or build…"
                        : "Message this thread…"
                  }
                  describedBy={openQuestionId === undefined ? undefined : studioQuestionNoteId}
                  isOnly={!hasQuotes}
                  isLast={isLast}
                  isComposing={() => composingRef.current}
                  setIsComposing={(isComposing) => {
                    composingRef.current = isComposing;
                  }}
                  anchor={box}
                  register={(field) => message.register(part.id, field)}
                  onFocus={() => message.focused(part.id)}
                  onKeyDown={(event) => handleKeyDown(event, part.id)}
                />
              );
            })}
          </div>

          <div className="flex items-center gap-1.5 @max-2xs:flex-wrap">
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
            {/* Beside a task at work too, as the next message can be written meanwhile. */}
            <MentionButton
              textareaNow={() => message.fieldNow()?.textarea.current ?? null}
              pickerNow={() => message.fieldNow()?.menu}
              disabled={sending}
              label="Mention something"
            />
            <StudioAppPicker anchor={box} />
            <StudioPermissionControl
              mode={selectedPermissionMode}
              provider={selectedProvider}
              supportedModes={supportedPermissionModes}
              fullAccessAcknowledged={fullAccessAcknowledged}
              disabled={activeRunId !== null}
              onSelect={actions.setPermissionMode}
              onAcknowledgeFullAccess={actions.acknowledgeFullAccess}
            />
            <div className="ml-auto flex min-w-0 items-center gap-2 @max-2xs:flex-wrap @max-2xs:justify-end">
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
              {threadStop.label !== null || taskJustEnded ? (
                <Button
                  type="button"
                  variant={hasDraft ? "outline" : "default"}
                  aria-label={threadStop.label ?? "Stop task"}
                  title={threadStop.label ?? "Stop task"}
                  disabled={threadStop.label === null}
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
            "mt-2 flex min-h-6 items-center justify-between gap-3 px-1.5 text-xs text-muted-foreground short:mt-1 @max-2xs:flex-wrap @max-2xs:gap-y-0",
          )}
        >
          <StudioThreadPlace disabled={activeRunId !== null || sending} />
          <span className="ml-auto flex shrink-0 items-center gap-1.5 @max-[14rem]:ml-0 @max-[14rem]:shrink">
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
    if (run.origin === "delegation") {
      return "Messages from other threads";
    }
    const content = messages?.find((message) => message.messageId === run.userMessageId)?.content;
    const parts = studioMessageParts(content ?? "");
    const words = parts.filter(({ kind, text }) => kind === "text" && text.trim() !== "");
    const oneLine = withPlainStudioMentions(
      (words.length > 0 ? words : parts).map(({ text }) => text).join(" "),
    )
      .replace(/\s+/gu, " ")
      .trim();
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
                <span className="@max-[14rem]:hidden">Cancel</span>
              </Button>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
