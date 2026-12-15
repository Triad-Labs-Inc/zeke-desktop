import type {
  RunnerProviderCapability,
  RunTarget,
  StudioProvider,
  StudioReasoningEffort,
} from "@zeke/shared";
import { ArrowUpIcon, PaperclipIcon, SquareIcon } from "lucide-react";
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Button } from "../ui/button.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip.tsx";
import { StudioModelPicker } from "./studio-model-picker.tsx";

const postStopGuardMillis = 500;

/**
 * Clean Studio composer matching Paper Iteration 2:
 * - Plain `<textarea>` (never `contenteditable`) with debounced draft save,
 *   async draft hydration when switching chats, and flush on unmount.
 * - Preserves user input if sending fails (`onSend` returns `false`).
 * - Unified Model + Reasoning + Permissions picker and Send / Stop with a
 *   500ms post-stop click guard preventing accidental sends.
 */
export function StudioComposer({
  chatId,
  initialDraft,
  draftLoaded,
  target,
  capabilities,
  favorites,
  stickyEfforts,
  activeRunId,
  providerReady,
  busyAction,
  onDraftChange,
  onChangeTarget,
  onToggleFavorite,
  onSend,
  onStop,
}: {
  readonly chatId: string | null;
  readonly initialDraft: string;
  readonly draftLoaded: boolean;
  readonly target: RunTarget;
  readonly capabilities: ReadonlyArray<RunnerProviderCapability>;
  readonly favorites: ReadonlyArray<string>;
  readonly stickyEfforts: Readonly<Record<string, StudioReasoningEffort>>;
  readonly activeRunId: string | null;
  readonly providerReady: boolean;
  readonly busyAction: boolean;
  readonly onDraftChange: (chatId: string, draftText: string) => void;
  readonly onChangeTarget: (next: RunTarget) => void;
  readonly onToggleFavorite: (provider: StudioProvider, model: string) => void;
  readonly onSend: (prompt: string) => Promise<boolean>;
  readonly onStop: (runId: string) => Promise<void>;
}) {
  const [text, setText] = useState(draftLoaded ? initialDraft : "");
  const [dirty, setDirty] = useState(false);
  const [sending, setSending] = useState(false);
  const [stopGuardActive, setStopGuardActive] = useState(false);
  const composingRef = useRef(false);
  const mountedRef = useRef(true);
  const draftVersionByChatRef = useRef(new Map<string, number>());
  const stopGuardTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingDraftRef = useRef<{
    readonly chatId: string;
    readonly text: string;
    readonly flush: (chatId: string, draftText: string) => void;
  } | null>(null);
  const currentChatIdRef = useRef<string | null>(chatId);
  const currentTextRef = useRef(text);
  const onDraftChangeRef = useRef(onDraftChange);
  useLayoutEffect(() => {
    currentChatIdRef.current = chatId;
    currentTextRef.current = text;
    onDraftChangeRef.current = onDraftChange;
  });

  const flushPendingDraftFor = useCallback((targetChatId: string | null) => {
    if (draftTimerRef.current !== null) {
      clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
    const pending = pendingDraftRef.current;
    if (pending !== null && (targetChatId === null || pending.chatId === targetChatId)) {
      pendingDraftRef.current = null;
      pending.flush(pending.chatId, pending.text);
    }
  }, []);

  // Synchronously handle chat switches and delayed draft hydration once the
  // selected chat's `chatPage` arrives. When transitioning from `null` to a
  // newly created chat mid-send, keep `text` intact so a failed `startRun`
  // never wipes the user's prompt.
  const [trackedChatId, setTrackedChatId] = useState<string | null>(chatId);
  const [hydratedChatId, setHydratedChatId] = useState<string | null>(draftLoaded ? chatId : null);
  if (trackedChatId !== chatId) {
    const transitioningFromDraftlessNew = trackedChatId === null && chatId !== null && sending;
    setTrackedChatId(chatId);
    if (!transitioningFromDraftlessNew) {
      setDirty(false);
      setHydratedChatId(draftLoaded ? chatId : null);
      setText(draftLoaded ? initialDraft : "");
    } else {
      setHydratedChatId(chatId);
    }
  } else if (draftLoaded && hydratedChatId !== chatId) {
    setHydratedChatId(chatId);
    if (!dirty) {
      setText(initialDraft);
    }
  }

  useEffect(() => {
    const currentChatId = chatId;
    return () => {
      if (currentChatId !== null) {
        flushPendingDraftFor(currentChatId);
      }
    };
  }, [chatId, flushPendingDraftFor]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (stopGuardTimerRef.current !== null) {
        clearTimeout(stopGuardTimerRef.current);
      }
      flushPendingDraftFor(null);
    };
  }, [flushPendingDraftFor]);

  const handleTextChange = (next: string) => {
    setDirty(true);
    setText(next);
    if (chatId === null) {
      return;
    }
    const nextVersion = (draftVersionByChatRef.current.get(chatId) ?? 0) + 1;
    draftVersionByChatRef.current.set(chatId, nextVersion);
    const flush = onDraftChangeRef.current;
    pendingDraftRef.current = { chatId, text: next, flush };
    if (draftTimerRef.current !== null) {
      clearTimeout(draftTimerRef.current);
    }
    draftTimerRef.current = setTimeout(() => {
      draftTimerRef.current = null;
      const pending = pendingDraftRef.current;
      if (pending !== null && pending.chatId === chatId) {
        pendingDraftRef.current = null;
        pending.flush(pending.chatId, pending.text);
      }
    }, 300);
  };

  const canSend =
    activeRunId === null &&
    !stopGuardActive &&
    !busyAction &&
    !sending &&
    providerReady &&
    text.trim().length > 0;

  const submit = async () => {
    if (!canSend) {
      return;
    }
    const submittedText = text;
    const submittedChatId = chatId;
    const prompt = submittedText.trim();
    const droppedPending = pendingDraftRef.current;
    const submittedDraftVersion =
      droppedPending !== null ? (draftVersionByChatRef.current.get(droppedPending.chatId) ?? 0) : 0;
    if (draftTimerRef.current !== null) {
      clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
    pendingDraftRef.current = null;
    setSending(true);
    try {
      const sent = await onSend(prompt);
      if (!mountedRef.current) {
        return;
      }
      const stillOnSubmittedInput =
        (currentChatIdRef.current === submittedChatId || submittedChatId === null) &&
        currentTextRef.current === submittedText;
      if (sent && stillOnSubmittedInput) {
        setText("");
        setDirty(false);
      } else if (
        !sent &&
        droppedPending !== null &&
        (draftVersionByChatRef.current.get(droppedPending.chatId) ?? 0) === submittedDraftVersion
      ) {
        // Restore durability for an unsaved draft whose timer was cancelled for this failed send,
        // only while still mounted and only if no newer edits superseded it on that chat.
        droppedPending.flush(droppedPending.chatId, droppedPending.text);
      }
    } finally {
      if (mountedRef.current) {
        setSending(false);
      }
    }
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
      setStopGuardActive(false);
      stopGuardTimerRef.current = null;
    }, postStopGuardMillis);
    await onStop(activeRunId);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !composingRef.current &&
      !event.nativeEvent.isComposing &&
      event.keyCode !== 229
    ) {
      event.preventDefault();
      if (canSend) {
        void submit();
      }
    }
  };

  return (
    <div className="border-t border-border bg-background px-6 py-4">
      <div className="mx-auto flex max-w-3xl flex-col rounded-xl border border-border bg-card p-3 shadow-xs focus-within:border-ring">
        <textarea
          aria-label="Message Studio"
          rows={2}
          value={text}
          onChange={(event) => handleTextChange(event.target.value)}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
          onKeyDown={handleKeyDown}
          placeholder={
            providerReady
              ? "Ask your agent to analyze, draft, or build…"
              : "Finish setting up the selected CLI above to start…"
          }
          className="max-h-48 min-h-[48px] w-full resize-none bg-transparent text-[14px]/5 text-foreground placeholder:text-muted-foreground focus:outline-none"
        />

        <div className="mt-2 flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-disabled="true"
                    aria-label="Attach files"
                    className="size-7 cursor-not-allowed text-muted-foreground opacity-50"
                  />
                }
              >
                <PaperclipIcon aria-hidden="true" className="size-4" />
              </TooltipTrigger>
              <TooltipContent side="top">File attachments</TooltipContent>
            </Tooltip>

            <StudioModelPicker
              target={target}
              capabilities={capabilities}
              favorites={favorites}
              stickyEfforts={stickyEfforts}
              disabled={activeRunId !== null}
              onChangeTarget={onChangeTarget}
              onToggleFavorite={onToggleFavorite}
            />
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
}
