import {
  type DocAgentRuns,
  docAgentRunLine,
  type DocAgentRunShown,
  type DocAgentRunsView,
  docAgentShowWords,
} from "@zeke/shared/docAgentRunsView";
import { XIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef } from "react";
import { shortWhen } from "../lib/messageGroups.ts";
import { useNow } from "../lib/useNow.ts";
import { cn } from "../lib/utils.ts";
import { Announcer, useFocusAfterUndo } from "./studio/studio-doc-agent-bar.tsx";

/** Where the bar is: over a prose doc, in the editor of a deck or workbook, or on a whiteboard. */
type BarPlace = "doc" | "editor" | "board";

const barClass: Record<BarPlace, string> = {
  doc: "shrink-0 border-b",
  editor: "shrink-0 border-b",
  board: "absolute inset-x-3 top-3 z-10 rounded-lg border",
};
const lineClass: Record<BarPlace, string> = { doc: "px-6", editor: "px-4", board: "px-3.5" };

/**
 * What agents changed in the open doc of any kind in a Space, under its header, a line for each
 * of their turns: whose agent it was and when, with Show changes, Undo for those who may edit,
 * and a Close that is this person's alone. The page under it keeps its place as lines come and go.
 */
export function DocAgentBar({
  viewerId,
  view,
  runs,
  canUndo,
  place = "doc",
  beforeUndo,
  onResize,
  onScrollToChange,
  onLeave,
}: {
  readonly viewerId: string;
  readonly view: DocAgentRunsView;
  readonly runs: DocAgentRuns;
  readonly canUndo: boolean;
  /**
   * On a whiteboard it lies over the board, whose items stay under the pointer as lines come and
   * go. Anywhere but in a prose doc, what it shows is always brought into view: it may be on
   * another slide or sheet, or anywhere on the board.
   */
  readonly place?: BarPlace;
  /** Puts in the doc what the person is still writing: an Undo keeps only the edits it knows of. */
  readonly beforeUndo?: () => void;
  /** The bar takes `by` pixels more of the page below it, or fewer. Keep the three stable. */
  readonly onResize: (by: number) => void;
  readonly onScrollToChange: (runId: string) => void;
  /** The focused button is gone with its line. */
  readonly onLeave: () => void;
}) {
  const bar = useRef<HTMLDivElement>(null);
  const height = useRef(0);
  useLayoutEffect(() => {
    const next = bar.current?.offsetHeight ?? 0;
    const by = next - height.current;
    height.current = next;
    if (by !== 0) onResize(by);
  });
  // The page below outlives the bar, and is to have its place back.
  useLayoutEffect(
    () => () => {
      if (height.current !== 0) onResize(-height.current);
      height.current = 0;
    },
    [onResize],
  );

  // What an Undo left may be anywhere in the doc, and its marks are read only when asked for.
  const jumpsTo =
    view.marks.length === 0
      ? null
      : (view.runs.find(
          ({ id, undone }) => id === view.openRunId && (place !== "doc" || undone !== null),
        )?.id ?? null);
  useEffect(() => {
    if (jumpsTo === null) return undefined;
    // Once the earlier wording is drawn.
    const frame = requestAnimationFrame(() => onScrollToChange(jumpsTo));
    return () => cancelAnimationFrame(frame);
  }, [jumpsTo, onScrollToChange]);

  return (
    <>
      <Announcer lines={view.runs.map((run) => docAgentRunLine(run, viewerId))} />
      {view.runs.length === 0 ? null : (
        <div
          ref={bar}
          role="group"
          aria-label="Agents’ changes"
          className={cn(
            "max-h-[122px] overflow-y-auto border-border bg-background text-detail",
            barClass[place],
          )}
        >
          {view.runs.map((run) => (
            <RunLine
              key={run.id}
              run={run}
              viewerId={viewerId}
              isOpen={run.id === view.openRunId}
              isBusy={view.busyRunId !== null}
              canUndo={canUndo}
              className={lineClass[place]}
              problem={view.problem?.runId === run.id ? view.problem.message : null}
              onOpen={(isOpen) => void runs.open(isOpen ? run.id : null)}
              onUndo={() => {
                beforeUndo?.();
                void runs.undo(run.id);
              }}
              onClose={() => {
                runs.close(run.id);
                onLeave();
              }}
            />
          ))}
        </div>
      )}
    </>
  );
}

const actionClass =
  "shrink-0 rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";

function RunLine({
  run,
  viewerId,
  isOpen,
  isBusy,
  canUndo,
  className,
  problem,
  onOpen,
  onUndo,
  onClose,
}: {
  readonly run: DocAgentRunShown;
  readonly viewerId: string;
  readonly isOpen: boolean;
  readonly isBusy: boolean;
  readonly canUndo: boolean;
  readonly className: string;
  readonly problem: string | null;
  readonly onOpen: (isOpen: boolean) => void;
  readonly onUndo: () => void;
  readonly onClose: () => void;
}) {
  const close = useRef<HTMLButtonElement>(null);
  const keepFocus = useFocusAfterUndo(isBusy, close);
  const now = useNow(60_000);
  const showWords = docAgentShowWords(run, isOpen);
  return (
    <div className={cn("flex min-h-10 items-center gap-4 py-1.5", className)}>
      <p className="min-w-0 flex-1 text-foreground wrap-anywhere">
        <span className="font-semibold">{docAgentRunLine(run, viewerId)}</span>
        {run.undone === null ? (
          <time dateTime={run.changedAt} className="ml-2 text-muted-foreground">
            {shortWhen(run.changedAt, new Date(now))}
          </time>
        ) : null}
        {problem === null ? null : (
          <span role="alert" className="block text-destructive">
            {problem}
          </span>
        )}
      </p>
      {showWords === null ? null : (
        <button
          type="button"
          aria-expanded={isOpen}
          className={actionClass}
          onClick={() => onOpen(!isOpen)}
        >
          {showWords}
        </button>
      )}
      {canUndo && run.undone === null ? (
        <button
          type="button"
          disabled={isBusy}
          className={actionClass}
          onClick={() => {
            keepFocus();
            onUndo();
          }}
        >
          Undo
        </button>
      ) : null}
      <button
        ref={close}
        type="button"
        aria-label="Close"
        disabled={isBusy}
        className={actionClass}
        onClick={onClose}
      >
        <XIcon aria-hidden="true" className="size-3.5" />
      </button>
    </div>
  );
}
