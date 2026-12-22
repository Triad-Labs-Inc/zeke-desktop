import type { StudioBoardRuns } from "../../lib/useStudioBoardRuns.ts";
import { Button } from "../ui/button.tsx";

/**
 * What each agent that finished did to the board, to keep or take back. It
 * lies over the canvas: one that pushed it down would move the board under
 * whatever the person is drawing just then.
 */
export function StudioBoardRunsBar({ runs }: { readonly runs: StudioBoardRuns }) {
  const { ended, settling, notice, dismissNotice, settle } = runs;
  if (ended.length === 0 && notice === null) return null;
  return (
    <div
      data-testid="studio-board-runs"
      className="absolute inset-x-3 top-3 z-10 mx-auto flex max-w-[640px] flex-col rounded-xl border border-border bg-popover py-1 text-[13px]/5 text-foreground shadow-xs"
    >
      {ended.map(({ runId, sentence }) => (
        <div key={runId} className="flex min-h-9 items-center gap-1.5 pr-2 pl-3.5">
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
        <div className="flex min-h-9 items-center gap-1.5 pr-2 pl-3.5">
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
