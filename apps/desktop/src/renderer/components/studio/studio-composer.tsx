import type { StudioPermissionMode } from "@zeke/shared";
import { isTerminalRunStatus } from "@zeke/shared/studioState";
import { ArrowUpIcon, SquareIcon } from "lucide-react";
import { type KeyboardEvent, memo, useEffect, useMemo, useRef, useState } from "react";
import {
  allStudioModelChoices,
  parseStudioModelValue,
  studioModelValue,
  studioPermissionChoices,
} from "../../lib/studioModels.ts";
import { draftKeyOf, useStudioStore } from "../../lib/studioStore.ts";
import { Button } from "../ui/button.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.tsx";

const postStopGuardMillis = 500;
const draftDebounceMillis = 400;

/**
 * Calm private-chat Studio composer:
 * - Plain `<textarea>` (never `contenteditable`) with IME composition safety
 *   and keyboard shortcuts (Enter to send, Shift+Enter newline, Escape stops).
 * - Narrow Zustand selectors so streaming text deltas do NOT re-render the
 *   composer.
 * - Independent Model and Permission mode pickers (defaulting to Supervised
 *   for every new chat); zero billing, local-machine, or folder controls.
 * - 500ms post-stop guard prevents accidental sends immediately after Stop.
 */
export const StudioComposer = memo(function StudioComposer() {
  const selectedChatId = useStudioStore((s) => s.selectedChatId);
  const draftKey = draftKeyOf(selectedChatId);
  const draft = useStudioStore((s) => s.draftsByChat[draftKey] ?? "");
  const selectedProvider = useStudioStore((s) => s.selectedProvider);
  const selectedModel = useStudioStore((s) => s.selectedModel);
  const selectedPermissionMode = useStudioStore((s) => s.selectedPermissionMode);
  const capabilities = useStudioStore((s) => s.capabilities);
  const sending = useStudioStore((s) => s.sending);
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
  const composingRef = useRef(false);
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stopGuardTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevChatIdRef = useRef<string | null>(selectedChatId);

  const modelChoices = useMemo(() => allStudioModelChoices(capabilities), [capabilities]);
  const currentModelValue = studioModelValue(selectedProvider, selectedModel);
  const currentModelChoice = modelChoices.find(
    (entry) => entry.provider === selectedProvider && entry.model === selectedModel,
  );
  const currentPermissionChoice =
    studioPermissionChoices.find((entry) => entry.value === selectedPermissionMode) ??
    studioPermissionChoices[0]!;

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
    draft.trim().length > 0 && !sending && !busyAction && !stopGuardActive && activeRunId === null;

  const submit = async () => {
    if (!canSend) {
      return;
    }
    if (draftTimerRef.current !== null) {
      clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
    await actions.sendPrompt(draft);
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

  return (
    <div className="shrink-0 border-t border-border bg-background px-4 py-3 sm:px-6">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-2 rounded-xl border border-border bg-card p-3">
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
          className="max-h-48 min-h-[44px] w-full resize-none bg-transparent text-[14px]/5 text-foreground placeholder:text-muted-foreground focus:outline-none"
        />

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <Select
              value={currentModelValue}
              disabled={activeRunId !== null}
              onValueChange={(nextValue) => {
                if (typeof nextValue !== "string") {
                  return;
                }
                const parsed = parseStudioModelValue(nextValue);
                if (parsed !== null) {
                  actions.setModelSelection(parsed.provider, parsed.model);
                }
              }}
            >
              <SelectTrigger size="sm" aria-label="Model" className="max-w-[200px] text-[12px]/4">
                <SelectValue>
                  <span className="truncate">{currentModelChoice?.label ?? selectedModel}</span>
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {modelChoices.map((choice) => {
                  const value = studioModelValue(choice.provider, choice.model);
                  return (
                    <SelectItem key={value} value={value}>
                      {choice.label}
                    </SelectItem>
                  );
                })}
              </SelectContent>
            </Select>

            <Select
              value={selectedPermissionMode}
              disabled={activeRunId !== null}
              onValueChange={(nextValue) => {
                if (
                  nextValue === "supervised" ||
                  nextValue === "allow_edits" ||
                  nextValue === "full_access"
                ) {
                  actions.setPermissionMode(nextValue satisfies StudioPermissionMode);
                }
              }}
            >
              <SelectTrigger size="sm" aria-label="Permission mode" className="text-[12px]/4">
                <SelectValue>
                  <span>{currentPermissionChoice.label}</span>
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {studioPermissionChoices.map((choice) => (
                  <SelectItem key={choice.value} value={choice.value}>
                    {choice.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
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
