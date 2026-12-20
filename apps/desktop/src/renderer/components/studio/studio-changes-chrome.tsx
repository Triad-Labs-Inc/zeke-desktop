import { GitPullRequestIcon } from "lucide-react";
import {
  changedFilesLabel,
  changedSummaryOf,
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
  const prLabel = useStudioStore((s) => {
    const pr = chatId !== null ? s.prStatuses[chatId]?.pr : undefined;
    if (pr === undefined || pr === null) {
      return "Commit & PR";
    }
    const state = pr.state === "merged" ? "Merged" : pr.state === "closed" ? "Closed" : "Open";
    return `PR #${pr.number} · ${state}`;
  });
  const actions = useStudioStore((s) => s.actions);
  if (chatId === null) {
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
      <Button
        type="button"
        variant="ghost"
        size="md"
        onClick={() => actions.openPrPanel(chatId)}
        className="h-7 gap-1.5 rounded-full border border-border px-2.5 text-[12px]/4 text-muted-foreground hover:text-foreground"
      >
        <GitPullRequestIcon aria-hidden="true" className="size-3.5" />
        {prLabel}
      </Button>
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
