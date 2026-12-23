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
import { useStudioStore } from "../../lib/studioStore.ts";
import { Button } from "../ui/button.tsx";
import { StudioDiffCounts } from "./studio-diff-pane.tsx";

/**
 * The quiet Git chrome of a coding thread: the header's changed-files and
 * Commit & PR pills, the bar above the message box, and the sidebar's
 * `+X −Y`. Each reads only the few values it shows, so streaming text never
 * re-renders it, and none shows for a thread without a Git checkout.
 */

/** `N changed files +X −Y` and `Commit & PR` (or `PR #N · Open`) in the thread header. */
export function StudioChangesHeaderPills() {
  const chatId = useStudioStore(selectGitBackedChatId);
  const summary = useStudioStore((s) => changedSummaryOf(s, chatId));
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
  const actions = useStudioStore((s) => s.actions);
  if (chatId === null) {
    return null;
  }
  const showPrButton = hasRemote || prLabel !== null;
  if (summary === null && !showPrButton) {
    return null;
  }
  return (
    <>
      {summary !== null ? (
        <Button
          type="button"
          variant="ghost"
          size="md"
          aria-label={`Review ${changedFilesLabel(summary)}, ${summary.totalAdditions} added and ${summary.totalDeletions} removed lines`}
          onClick={() => actions.openDiffPane(chatId)}
          className="h-7 gap-2 rounded-full border border-border px-2.5 text-[12px]/4 text-muted-foreground hover:text-foreground"
        >
          <span>{changedFilesLabel(summary)}</span>
          <StudioDiffCounts
            additions={summary.totalAdditions}
            deletions={summary.totalDeletions}
            className="text-[11.5px]"
          />
        </Button>
      ) : null}
      {showPrButton ? (
        <Button
          type="button"
          variant="ghost"
          size="md"
          onClick={() => actions.openPrPanel(chatId)}
          className="h-7 gap-1.5 rounded-full border border-border px-2.5 text-[12px]/4 text-muted-foreground hover:text-foreground"
        >
          <GitPullRequestIcon aria-hidden="true" className="size-3.5" />
          {prLabel ?? "Commit & PR"}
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
    <div className="shrink-0 px-4 pb-2 sm:px-6">
      <div
        data-studio-changes-bar=""
        className="mx-auto flex max-w-3xl items-center gap-3 rounded-md border border-border bg-card px-3 py-1.5 text-[12.5px]/5"
      >
        <span className="text-foreground">{changedFilesLabel(summary)}</span>
        <StudioDiffCounts
          additions={summary.totalAdditions}
          deletions={summary.totalDeletions}
          className="text-[12px]"
        />
        <button
          type="button"
          onClick={() => (showing ? actions.closeDiffPane() : actions.openDiffPane(chatId))}
          className="ml-auto rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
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
          className={className ?? "text-[11px]/4"}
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
  const actions = useStudioStore((s) => s.actions);
  const [phase, setPhase] = useState<UndoTurnPhase>({ kind: "idle" });

  if (!isTerminalRunStatus(run.status) || snapshot === undefined || !snapshot.changedFiles) {
    return null;
  }
  if (snapshot.restored) {
    return (
      <p
        data-studio-undo-turn="undone"
        className="flex items-center gap-1.5 text-[12px]/4 text-muted-foreground"
      >
        <CheckIcon aria-hidden="true" className="size-3.5" />
        Undone
      </p>
    );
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
        className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-card px-3 py-1.5 text-[12.5px]/5"
      >
        <span className="text-foreground">
          {count === 1 ? "1 file changed" : `${count} files changed`} after this turn. Undoing puts
          them back too.
        </span>
        <span className="ml-auto flex items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="md"
            onClick={() => void undo(true)}
            className="h-6 px-2 text-[11.5px]"
          >
            Undo anyway
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="md"
            onClick={() => setPhase({ kind: "idle" })}
            className="h-6 px-2 text-[11.5px]"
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
        size="md"
        disabled={phase.kind === "working" || working}
        onClick={() => void undo(false)}
        className="h-6 gap-1.5 px-2 text-[12px]/4 text-muted-foreground hover:text-foreground [&_svg]:size-3.5"
      >
        <RotateCcwIcon aria-hidden="true" />
        {phase.kind === "working" ? "Undoing…" : "Undo turn"}
      </Button>
      {phase.kind === "failed" ? (
        <span role="status" className="text-[12px]/4 text-muted-foreground">
          {phase.message}
        </span>
      ) : null}
    </div>
  );
}
