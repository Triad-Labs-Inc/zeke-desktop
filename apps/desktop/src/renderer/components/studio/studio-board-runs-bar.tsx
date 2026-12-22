import type { StudioBoardRuns } from "../../lib/useStudioBoardRuns.ts";
import { Button } from "../ui/button.tsx";

/** Above the canvas: what each agent that finished did to the board, to keep or take back. */
export function StudioBoardRunsBar({ runs }: { readonly runs: StudioBoardRuns }) {
  const { ended, settling, notice, dismissNotice, settle } = runs;
  if (ended.length === 0 && notice === null) return null;
  return (
    <div
      data-testid="studio-board-runs"
      className="flex shrink-0 flex-col border-b border-border bg-sidebar py-1 text-[13px]/5 text-foreground"
    >
      {ended.map(({ runId, sentence }) => (
        <div key={runId} className="flex min-h-9 items-center gap-1.5 px-4">
          <p role="status" className="min-w-0 flex-1 wrap-anywhere">
            {sentence}
          </p>
          <Button
            type="button"
            variant="ghost"
            size="md"
            disabled={settling !== null}
            onClick={() => settle(runId, "discard")}
          >
            Discard
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="md"
            disabled={settling !== null}
            onClick={() => settle(runId, "keep")}
          >
            Keep
          </Button>
        </div>
      ))}
      {notice === null ? null : (
        <div className="flex min-h-9 items-center gap-1.5 px-4">
          <p role="status" className="min-w-0 flex-1 text-muted-foreground">
            {notice}
          </p>
          <Button type="button" variant="ghost" size="md" onClick={dismissNotice}>
            Dismiss
          </Button>
        </div>
      )}
    </div>
  );
}
