import { useCallback, useEffect, useRef, useState } from "react";
import type { StudioStopThreadResult } from "../../../studioIpc.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { studioThreadsToStopInside } from "../../lib/studioThreadStop.ts";
import { studioThreadCountWords, studioThreadForestOf } from "../../lib/studioThreadTree.ts";
import { cn } from "../../lib/utils.ts";
import { studioColumnClass } from "./studio-chat-layout.ts";

/**
 * Stop for a thread and everything inside it, as the message box has it: also
 * offered while only threads inside are open, since nothing else there stops
 * them, and followed by how many went with it.
 */

const noticeMillis = 10_000;

/** What Stop does here, for its label; `isWorking` is about the thread itself. */
const stopLabel = (isWorking: boolean, inside: number): string => {
  if (inside === 0) return "Stop task";
  const threads = studioThreadCountWords(inside);
  return isWorking ? `Stop task and ${threads} inside` : `Stop ${threads} inside`;
};

const stoppedWords = ({ stopped, stoppedInside }: StudioStopThreadResult): string => {
  const threads = studioThreadCountWords(stoppedInside);
  return stopped ? `Stopped this thread and ${threads} inside it.` : `Stopped ${threads} inside.`;
};

export interface StudioThreadStop {
  /** The label of the button, or `null` when there is nothing to stop. */
  readonly label: string | null;
  readonly stop: () => Promise<void>;
  /** What the last Stop did, for `StudioStoppedNotice`; `null` when it is not worth saying. */
  readonly notice: string | null;
  readonly clearNotice: () => void;
}

export const useStudioThreadStop = (
  chatId: string | null,
  /** The task at work in the thread itself, or next to be; `null` when there is none. */
  runId: string | null,
): StudioThreadStop => {
  const isWorking = runId !== null;
  const openInside = useStudioStore((s) => {
    const inside = chatId === null ? undefined : studioThreadForestOf(s).byId.get(chatId)?.inside;
    return inside === undefined ? 0 : studioThreadsToStopInside({ inside });
  });
  const stopThread = useStudioStore((s) => s.actions.stopThread);
  const [last, setLast] = useState<{ readonly chatId: string; readonly words: string } | null>(
    null,
  );
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = null;
  }, []);
  useEffect(() => clearTimer, [clearTimer]);

  return {
    label: isWorking || openInside > 0 ? stopLabel(isWorking, openInside) : null,
    stop: async () => {
      if (chatId === null) return;
      const seen = runId === null ? undefined : { runId, withInside: openInside > 0 };
      const result = await stopThread(chatId, seen);
      if (result === null || result.stoppedInside === 0) return;
      clearTimer();
      setLast({ chatId, words: stoppedWords(result) });
      timerRef.current = setTimeout(() => setLast(null), noticeMillis);
    },
    notice: last?.chatId === chatId ? last.words : null,
    clearNotice: () => {
      clearTimer();
      setLast(null);
    },
  };
};

export function StudioStoppedNotice({ words }: { readonly words: string | null }) {
  return (
    <p
      role="status"
      className={cn(
        studioColumnClass,
        "text-detail text-muted-foreground",
        words === null ? "sr-only" : "mb-2 px-1.5",
      )}
    >
      {words}
    </p>
  );
}
