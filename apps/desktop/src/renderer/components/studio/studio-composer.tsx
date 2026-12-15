import type {
  RunnerProviderCapability,
  RunTarget,
  StudioAttachmentRef,
  StudioProvider,
  StudioReasoningEffort,
} from "@zeke/shared";
import { formatFileSize } from "@zeke/shared/fileSizes";
import { ArrowUpIcon, PaperclipIcon, SquareIcon, XIcon } from "lucide-react";
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { StudioPickedAttachments } from "../../../studioIpc.ts";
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
  persistedAttachments,
  focusRequestToken = 0,
  target,
  capabilities,
  favorites,
  stickyEfforts,
  activeRunId,
  providerReady,
  busyAction,
  onDraftChange,
  onAttachmentsChange,
  onChangeTarget,
  onToggleFavorite,
  onRefreshCapabilities,
  onPickAttachments,
  onSend,
  onStop,
}: {
  readonly chatId: string | null;
  readonly initialDraft: string;
  readonly draftLoaded: boolean;
  readonly persistedAttachments?: ReadonlyArray<StudioAttachmentRef> | undefined;
  readonly focusRequestToken?: number;
  readonly target: RunTarget;
  readonly capabilities: ReadonlyArray<RunnerProviderCapability>;
  readonly favorites: ReadonlyArray<string>;
  readonly stickyEfforts: Readonly<Record<string, StudioReasoningEffort>>;
  readonly activeRunId: string | null;
  readonly providerReady: boolean;
  readonly busyAction: boolean;
  readonly onDraftChange: (chatId: string, draftText: string) => void;
  readonly onAttachmentsChange?: (
    chatId: string,
    attachments: ReadonlyArray<StudioAttachmentRef>,
  ) => void;
  readonly onChangeTarget: (next: RunTarget) => void;
  readonly onToggleFavorite: (provider: StudioProvider, model: string) => void;
  readonly onRefreshCapabilities?: ((force?: boolean) => Promise<void>) | undefined;
  readonly onPickAttachments?: () => Promise<StudioPickedAttachments>;
  readonly onSend: (
    prompt: string,
    attachments?: ReadonlyArray<StudioAttachmentRef>,
  ) => Promise<boolean>;
  readonly onStop: (runId: string) => Promise<void>;
}) {
  const [text, setText] = useState(draftLoaded ? initialDraft : "");
  const [attachments, setAttachments] = useState<ReadonlyArray<StudioAttachmentRef>>(
    () => persistedAttachments ?? [],
  );
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const handledFocusTokenRef = useRef(0);
  const [dirty, setDirty] = useState(false);
  const [sending, setSending] = useState(false);
  const [pickingFiles, setPickingFiles] = useState(false);
  const [preservedCreatedChatId, setPreservedCreatedChatId] = useState<string | null>(null);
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
  const currentAttachmentsRef = useRef(attachments);
  const onDraftChangeRef = useRef(onDraftChange);
  useLayoutEffect(() => {
    currentChatIdRef.current = chatId;
    currentTextRef.current = text;
    currentAttachmentsRef.current = attachments;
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
  const [lastHydratedDraft, setLastHydratedDraft] = useState<string>(
    draftLoaded ? initialDraft : "",
  );
  if (trackedChatId !== chatId) {
    const transitioningFromDraftlessNew =
      trackedChatId === null &&
      chatId !== null &&
      (sending || pickingFiles || preservedCreatedChatId === chatId);
    setTrackedChatId(chatId);
    if (preservedCreatedChatId !== null) {
      setPreservedCreatedChatId(null);
    }
    if (!transitioningFromDraftlessNew) {
      setDirty(false);
      setHydratedChatId(draftLoaded ? chatId : null);
      setLastHydratedDraft(draftLoaded ? initialDraft : "");
      setText(draftLoaded ? initialDraft : "");
      setAttachments(persistedAttachments ?? []);
    } else {
      setHydratedChatId(chatId);
      setLastHydratedDraft(initialDraft);
    }
  } else if (
    draftLoaded &&
    (hydratedChatId !== chatId || (!dirty && initialDraft !== lastHydratedDraft))
  ) {
    setHydratedChatId(chatId);
    setLastHydratedDraft(initialDraft);
    if (!dirty) {
      setText(initialDraft);
    }
  }

  useEffect(() => {
    if (
      focusRequestToken <= 0 ||
      !draftLoaded ||
      handledFocusTokenRef.current === focusRequestToken
    ) {
      return;
    }
    handledFocusTokenRef.current = focusRequestToken;
    const el = textareaRef.current;
    if (el !== null) {
      el.focus();
      const end = el.value.length;
      el.setSelectionRange?.(end, end);
    }
  }, [focusRequestToken, draftLoaded]);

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
    const submittedAttachments = attachments;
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
      const sent =
        submittedAttachments.length > 0
          ? await onSend(prompt, submittedAttachments)
          : await onSend(prompt);
      if (!mountedRef.current) {
        return;
      }
      const stillOnSubmittedInput =
        (currentChatIdRef.current === submittedChatId || submittedChatId === null) &&
        currentTextRef.current === submittedText;
      const clearedChatId = submittedChatId ?? currentChatIdRef.current;
      if (sent && stillOnSubmittedInput) {
        setText("");
        setAttachments([]);
        if (clearedChatId !== null) {
          onAttachmentsChange?.(clearedChatId, []);
        }
        setDirty(false);
      } else if (
        sent &&
        (currentChatIdRef.current === submittedChatId || submittedChatId === null)
      ) {
        setAttachments([]);
        if (clearedChatId !== null) {
          onAttachmentsChange?.(clearedChatId, []);
        }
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

  const handleAttachClick = async () => {
    if (onPickAttachments === undefined || pickingFiles || busyAction) {
      return;
    }
    const startChatId = chatId;
    setPickingFiles(true);
    try {
      const picked = await onPickAttachments();
      const added = picked.attachments;
      if (
        mountedRef.current &&
        added.length > 0 &&
        (currentChatIdRef.current === startChatId ||
          (startChatId === null && picked.chatId !== null))
      ) {
        if (startChatId === null && picked.chatId !== null) {
          // Preserve typed prompt and newly picked attachments across the batched
          // `null -> picked.chatId` transition even if `setPickingFiles(false)` runs in the same tick.
          setPreservedCreatedChatId(picked.chatId);
        }
        const targetChatId = startChatId ?? picked.chatId;
        const next = [...currentAttachmentsRef.current, ...added];
        currentAttachmentsRef.current = next;
        setAttachments(next);
        if (targetChatId !== null) {
          onAttachmentsChange?.(targetChatId, next);
        }
      }
    } finally {
      if (mountedRef.current) {
        setPickingFiles(false);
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
        {attachments.length > 0 ? (
          <ul aria-label="Attached files" className="mb-2 flex flex-wrap gap-1.5">
            {attachments.map((file) => (
              <li
                key={file.relativePath}
                className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2 py-0.5 text-[12px]/4 text-foreground"
              >
                <PaperclipIcon
                  aria-hidden="true"
                  className="size-3 shrink-0 text-muted-foreground"
                />
                <span className="max-w-[180px] truncate font-medium">{file.name}</span>
                <span className="text-[11px] text-muted-foreground">
                  {formatFileSize(file.sizeBytes)}
                </span>
                <button
                  type="button"
                  aria-label={`Remove ${file.name}`}
                  onClick={() => {
                    const next = currentAttachmentsRef.current.filter(
                      (candidate) => candidate.relativePath !== file.relativePath,
                    );
                    currentAttachmentsRef.current = next;
                    setAttachments(next);
                    if (chatId !== null) {
                      onAttachmentsChange?.(chatId, next);
                    }
                  }}
                  className="rounded-xs p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                >
                  <XIcon aria-hidden="true" className="size-3" />
                </button>
              </li>
            ))}
          </ul>
        ) : null}

        <textarea
          ref={textareaRef}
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
                    aria-disabled={
                      onPickAttachments === undefined || pickingFiles || busyAction || undefined
                    }
                    aria-label="Attach files"
                    onClick={() => {
                      void handleAttachClick();
                    }}
                    className="size-7 text-muted-foreground hover:text-foreground aria-disabled:opacity-50"
                  />
                }
              >
                <PaperclipIcon aria-hidden="true" className="size-4" />
              </TooltipTrigger>
              <TooltipContent side="top">Attach files (copied privately)</TooltipContent>
            </Tooltip>

            <StudioModelPicker
              target={target}
              capabilities={capabilities}
              favorites={favorites}
              stickyEfforts={stickyEfforts}
              disabled={activeRunId !== null}
              onChangeTarget={onChangeTarget}
              onToggleFavorite={onToggleFavorite}
              onRefreshCapabilities={onRefreshCapabilities}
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
