import type { StudioRun } from "@zeke/shared";
import { isManagedStudioCodebaseOrigin, isTerminalRunStatus } from "@zeke/shared/studioState";
import { CheckIcon, GitPullRequestIcon, RotateCcwIcon } from "lucide-react";
import { useState } from "react";
import {
  changedFilesLabel,
  changedSummaryOf,
  isGitBackedChat,
  selectGitBackedChatId,
} from "../../lib/studioGitReview.ts";
import { isStudioThreadSettled } from "../../lib/studioSettled.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { closeStudioWorkPane } from "../../lib/studioThreadsPane.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { studioCardClass, studioStrongCardClass } from "./studio-card.tsx";
import {
  studioColumnClass,
  studioGutterClass,
  studioQuietTriggerClass,
} from "./studio-chat-layout.ts";
import { StudioDiffCounts } from "./studio-diff-pane.tsx";

/**
 * The quiet Git chrome of a coding thread: the header's changed-files and
 * Commit & PR buttons, the bar above the message box, and the sidebar's
 * `+X −Y`. Each reads only the few values it shows, so streaming text never
 * re-renders it, and none shows for a thread without a Git checkout.
 */

/**
 * What opens the open thread's PR panel: `Commit & PR`, or its PR (`PR #N · Open`); `null` for
 * none. A settled thread has only its PR to look at, and until that was read, the way to it.
 */
export const useStudioPrLabel = (): string | null => {
  const chatId = useStudioStore(selectGitBackedChatId);
  const hasRemote = useStudioStore((s) => {
    if (chatId === null) {
      return false;
    }
    const liveHasRemote = s.diffSummaries[chatId]?.hasRemote;
    if (liveHasRemote !== undefined) {
      return liveHasRemote;
    }
    const chat =
      s.chatPages[chatId]?.chat ?? s.chats.find((entry) => entry.chat.chatId === chatId)?.chat;
    if (chat === undefined || chat.codebaseId === null) {
      return false;
    }
    const codebase = s.codebases.find((entry) => entry.codebaseId === chat.codebaseId);
    if (codebase === undefined) {
      return false;
    }
    // Migration 9 backfilled `has_remote = 0` on pre-existing attached rows;
    // keep Commit & PR visible on attached repos until the live `diffSummaries`
    // probe confirms there is no remote, while managed repos created without a
    // remote stay quiet immediately until a live probe sees a remote added.
    return isManagedStudioCodebaseOrigin(codebase.origin) ? codebase.hasRemote !== false : true;
  });
  const prLabel = useStudioStore((s) => {
    const pr = chatId !== null ? s.prStatuses[chatId]?.pr : undefined;
    if (pr === undefined || pr === null) {
      return null;
    }
    const state = pr.state === "merged" ? "Merged" : pr.state === "closed" ? "Closed" : "Open";
    return `PR #${pr.number} · ${state}`;
  });
  const isSettled = useStudioStore((s) => chatId !== null && isStudioThreadSettled(s, chatId));
  const isRead = useStudioStore((s) => chatId !== null && s.prStatuses[chatId] !== undefined);
  if (prLabel !== null || !hasRemote) return prLabel;
  return isSettled ? (isRead ? null : "Pull request") : "Commit & PR";
};

/**
 * `N changed files +X −Y` and `Commit & PR` (or `PR #N · Open`) in the thread
 * header; a narrow one keeps `+X −Y` and the icon, so neither covers the title.
 */
export function StudioChangesHeaderPills() {
  const chatId = useStudioStore(selectGitBackedChatId);
  const summary = useStudioStore((s) => changedSummaryOf(s, chatId));
  const prLabel = useStudioPrLabel();
  const actions = useStudioStore((s) => s.actions);
  if (chatId === null || (summary === null && prLabel === null)) {
    return null;
  }
  return (
    <>
      {summary !== null ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={`Review ${changedFilesLabel(summary)}, ${summary.totalAdditions} added and ${summary.totalDeletions} removed lines`}
          onClick={() => actions.openDiffPane(chatId)}
          className="gap-2 text-muted-foreground hover:text-foreground"
        >
          <span className="hidden @[760px]/page-header:inline">{changedFilesLabel(summary)}</span>
          <StudioDiffCounts
            additions={summary.totalAdditions}
            deletions={summary.totalDeletions}
            className="text-xs"
          />
        </Button>
      ) : null}
      {prLabel !== null ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={prLabel}
          title={prLabel}
          onClick={() => actions.openPrPanel(chatId)}
          className="text-muted-foreground hover:text-foreground"
        >
          <GitPullRequestIcon aria-hidden="true" className="size-3.5" />
          <span className="hidden @[700px]/page-header:inline">{prLabel}</span>
        </Button>
      ) : null}
    </>
  );
}

/** A quiet bar above the message box: what the thread changed, and the way to review it. */
export function StudioChangesSummaryBar() {
  const chatId = useStudioStore(selectGitBackedChatId);
  const summary = useStudioStore((s) => changedSummaryOf(s, chatId));
  const showing = useStudioStore(
    (s) => s.diffPane !== null && s.diffPane.chatId === s.selectedChatId,
  );
  const actions = useStudioStore((s) => s.actions);
  if (chatId === null || summary === null) {
    return null;
  }
  return (
    <div className={cn("shrink-0 overflow-hidden pb-2", studioGutterClass)}>
      <div
        data-studio-changes-bar=""
        className={cn(
          studioCardClass,
          studioColumnClass,
          "flex items-center gap-2.5 py-2 pr-2.5 pl-4 text-detail @max-2xs:flex-wrap @max-2xs:gap-y-0",
        )}
      >
        <span className="min-w-0 truncate font-medium text-foreground">
          {changedFilesLabel(summary)}
        </span>
        <StudioDiffCounts
          additions={summary.totalAdditions}
          deletions={summary.totalDeletions}
          className="text-xs"
        />
        <button
          type="button"
          onClick={() => (showing ? closeStudioWorkPane() : actions.openDiffPane(chatId))}
          className={cn(
            studioQuietTriggerClass,
            "ml-auto min-h-6 shrink-0 text-muted-foreground hover:text-foreground",
          )}
        >
          {showing ? "Showing →" : "Review diff →"}
        </button>
      </div>
    </div>
  );
}

/** A sidebar thread's `+X −Y`, only when it has changed lines Studio has read. */
export function StudioThreadDiffCounts({
  chatId,
  className,
}: {
  readonly chatId: string;
  readonly className?: string;
}) {
  const additions = useStudioStore((s) => changedSummaryOf(s, chatId)?.totalAdditions ?? 0);
  const deletions = useStudioStore((s) => changedSummaryOf(s, chatId)?.totalDeletions ?? 0);
  if (additions === 0 && deletions === 0) {
    return null;
  }
  // A click here opens the thread with its changes beside it (`StudioThreadRow`).
  return (
    <span data-studio-diff-counts="" title="Review changes" className="shrink-0">
      <span aria-hidden="true">
        <StudioDiffCounts
          additions={additions}
          deletions={deletions}
          className={className ?? "text-xs"}
        />
      </span>
      <span className="sr-only">
        , {additions} added and {deletions} removed lines
      </span>
    </span>
  );
}

type UndoTurnPhase =
  | { readonly kind: "idle" }
  | { readonly kind: "working" }
  | { readonly kind: "confirm"; readonly changedFilesCount: number }
  | { readonly kind: "failed"; readonly message: string };

/**
 * `Undo turn` under a finished coding turn that changed files in its Git
 * checkout: puts the files back to how they were before the turn, asking
 * first when files changed since. Once done it says `Undone`, quietly. A
 * project-only or plain-folder thread never shows it.
 */
export function StudioUndoTurn({ run }: { readonly run: StudioRun }) {
  const chatId = run.chatId;
  const snapshot = useStudioStore((s) =>
    isGitBackedChat(
      s,
      s.chatPages[chatId]?.chat ?? s.chats.find((entry) => entry.chat.chatId === chatId)?.chat,
    )
      ? s.turnSnapshots[chatId]?.[run.runId]
      : undefined,
  );
  const working = useStudioStore(
    (s) => s.chatPages[chatId]?.runs.some((entry) => !isTerminalRunStatus(entry.status)) === true,
  );
  const isSettled = useStudioStore((s) => isStudioThreadSettled(s, chatId));
  const actions = useStudioStore((s) => s.actions);
  const [phase, setPhase] = useState<UndoTurnPhase>({ kind: "idle" });

  if (!isTerminalRunStatus(run.status) || snapshot === undefined || !snapshot.changedFiles) {
    return null;
  }
  if (snapshot.restored) {
    return (
      <p
        data-studio-undo-turn="undone"
        className="flex items-center gap-1.5 text-xs text-muted-foreground"
      >
        <CheckIcon aria-hidden="true" className="size-3.5" />
        Undone
      </p>
    );
  }

  if (isSettled) {
    return null;
  }

  const undo = async (confirmed: boolean) => {
    setPhase({ kind: "working" });
    const result = await actions.undoChatTurn(chatId, run.runId, confirmed);
    if (!result.ok) {
      setPhase({ kind: "failed", message: result.message });
      return;
    }
    setPhase(
      result.data.needsConfirmation
        ? { kind: "confirm", changedFilesCount: result.data.changedFilesCount }
        : { kind: "idle" },
    );
  };

  if (phase.kind === "confirm") {
    const count = phase.changedFilesCount;
    return (
      <div
        role="group"
        aria-label="Confirm undo turn"
        data-studio-undo-turn="confirm"
        className={cn(
          studioStrongCardClass,
          "flex w-full flex-wrap items-center gap-3 px-4 py-3 text-detail",
        )}
      >
        <span className="text-foreground">
          {count === 1 ? "1 file changed" : `${count} files changed`} after this turn. Undoing puts
          them back too.
        </span>
        <span className="ml-auto flex items-center gap-1.5">
          <Button type="button" variant="outline" size="sm" onClick={() => void undo(true)}>
            Undo anyway
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setPhase({ kind: "idle" })}
          >
            Keep changes
          </Button>
        </span>
      </div>
    );
  }

  return (
    <div data-studio-undo-turn="" className="flex flex-wrap items-center gap-2">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        disabled={phase.kind === "working" || working}
        onClick={() => void undo(false)}
        className="-ml-2.5 text-muted-foreground hover:text-foreground"
      >
        <RotateCcwIcon aria-hidden="true" />
        {phase.kind === "working" ? "Undoing…" : "Undo turn"}
      </Button>
      {phase.kind === "failed" ? (
        <span role="status" className="text-xs text-muted-foreground">
          {phase.message}
        </span>
      ) : null}
    </div>
  );
}
