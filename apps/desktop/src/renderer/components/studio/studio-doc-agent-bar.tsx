import type { StudioScope } from "@zeke/shared";
import { XIcon } from "lucide-react";
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { StudioDocRun } from "../../../studioIpc.ts";
import {
  canUndoStudioDocRun,
  closeStudioDocRun,
  keptByUndo,
  openStudioDocRun,
  showKeptWords,
  shownStudioDocRuns,
  studioDocRunLine,
  type StudioDocRunsView,
  undoStudioDocRun,
} from "../../lib/studioDocRuns.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { StudioProviderIcon } from "./studio-provider-icons.tsx";

/**
 * What agents do in the open private doc, one line for each: who is editing,
 * with Stop, and once it is done what changed, with Show changes and Undo.
 * The page under it keeps its place as lines come and go.
 */
export function StudioDocAgentBar({
  fileId,
  scope,
  view,
  onResize,
  onScrollToChange,
  onLeave,
}: {
  readonly fileId: string;
  readonly scope: StudioScope;
  readonly view: StudioDocRunsView;
  /** The bar takes `by` pixels more of the page below it, or fewer. */
  readonly onResize: (by: number) => void;
  /** Keep it stable. */
  readonly onScrollToChange: (runId: string) => void;
  /** The focused button is gone with its line: the caret takes over, where it was. */
  readonly onLeave: () => void;
}) {
  const bar = useRef<HTMLDivElement>(null);
  const shown = shownStudioDocRuns(view);

  const height = useRef(0);
  useLayoutEffect(() => {
    const next = bar.current?.offsetHeight ?? 0;
    const by = next - height.current;
    height.current = next;
    if (by !== 0) onResize(by);
  });

  // Asked for here or under the reply, which may only now have opened the doc.
  const jumpsTo =
    shown.find(({ runId, undone }) => runId === view.openRunId && undone !== null)?.runId ?? null;
  useEffect(() => {
    if (jumpsTo === null) return undefined;
    // Once the earlier wording is drawn.
    const frame = requestAnimationFrame(() => onScrollToChange(jumpsTo));
    return () => cancelAnimationFrame(frame);
  }, [jumpsTo, onScrollToChange]);

  return (
    <>
      <Announcer lines={shown.map((run) => studioDocRunLine(run) ?? "")} />
      {shown.length === 0 ? null : (
        <div
          ref={bar}
          role="group"
          aria-label="Agents in this doc"
          data-testid="studio-doc-agent-bar"
          className="max-h-[122px] shrink-0 overflow-y-auto border-b border-border bg-sidebar text-detail"
        >
          {shown.map((run) => (
            <RunLine
              key={run.runId}
              run={run}
              isOpen={run.runId === view.openRunId}
              isBusy={view.busyRunId !== null}
              problem={view.problem?.runId === run.runId ? view.problem.message : null}
              onOpen={(isOpen) => openStudioDocRun(scope, fileId, isOpen ? run.runId : null)}
              onUndo={() => void undoStudioDocRun(scope, fileId, run.runId)}
              onClose={() => {
                void closeStudioDocRun(scope, fileId, run.runId);
                onLeave();
              }}
            />
          ))}
        </div>
      )}
    </>
  );
}

/** The Undo that was pressed goes once it is done; focus then goes to `target`, not to nowhere. */
export const useFocusAfterUndo = (
  isBusy: boolean,
  target: RefObject<HTMLElement | null>,
): (() => void) => {
  const wasPressed = useRef(false);
  useLayoutEffect(() => {
    if (isBusy || !wasPressed.current) return;
    wasPressed.current = false;
    if (document.activeElement === document.body) target.current?.focus({ preventScroll: true });
  }, [isBusy, target]);
  return () => {
    wasPressed.current = true;
  };
};

const actionClass =
  "shrink-0 rounded-sm font-medium text-foreground underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";

function RunLine({
  run,
  isOpen,
  isBusy,
  problem,
  onOpen,
  onUndo,
  onClose,
}: {
  readonly run: StudioDocRun;
  readonly isOpen: boolean;
  readonly isBusy: boolean;
  readonly problem: string | null;
  readonly onOpen: (isOpen: boolean) => void;
  readonly onUndo: () => void;
  readonly onClose: () => void;
}) {
  const close = useRef<HTMLButtonElement>(null);
  const { chatId, runId, isActive, undone } = run;
  const keepFocus = useFocusAfterUndo(isBusy, close);
  const hasMarks = undone === null ? run.marks.length > 0 : keptByUndo(run) > 0;
  return (
    <div className="flex min-h-10 items-center gap-2 px-3.5 py-1.5">
      <StudioProviderIcon provider={run.provider} className="size-3.5 shrink-0" />
      <p className="min-w-0 flex-1 font-medium text-foreground wrap-anywhere">
        {studioDocRunLine(run)}
        {problem === null ? null : (
          <span role="alert" className="block font-normal text-destructive">
            {problem}
          </span>
        )}
      </p>
      <span className="flex shrink-0 items-center gap-4">
        {isActive ? (
          <StopButton chatId={chatId} runId={runId} />
        ) : (
          <>
            {hasMarks ? (
              <button
                type="button"
                aria-expanded={isOpen}
                className={actionClass}
                onClick={() => onOpen(!isOpen)}
              >
                {undone !== null
                  ? showKeptWords(run, isOpen)
                  : isOpen
                    ? "Hide changes"
                    : "Show changes"}
              </button>
            ) : null}
            {canUndoStudioDocRun(run) ? (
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
              className="shrink-0 rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
              onClick={onClose}
            >
              <XIcon aria-hidden="true" className="size-3.5" />
            </button>
          </>
        )}
      </span>
    </div>
  );
}

/** Stops this one task, and nothing its thread is at by the time. */
function StopButton({ chatId, runId }: { readonly chatId: string; readonly runId: string }) {
  const stopThread = useStudioStore((s) => s.actions.stopThread);
  const [isStopping, setIsStopping] = useState(false);
  return (
    <button
      type="button"
      disabled={isStopping}
      className={actionClass}
      onClick={() => {
        setIsStopping(true);
        const done = () => setIsStopping(false);
        void stopThread(chatId, { runId, withInside: false }).then(done, done);
      }}
    >
      Stop
    </button>
  );
}

/** Says each line once to a screen reader, whatever else on the bar changes. */
export function Announcer({ lines }: { readonly lines: ReadonlyArray<string> }) {
  const said = useRef(new Set<string>());
  const [words, setWords] = useState("");
  const all = lines.join("\n");
  useEffect(() => {
    const fresh = all.split("\n").filter((line) => line !== "" && !said.current.has(line));
    // A later "is editing" is news again once this one is over.
    said.current = new Set(all.split("\n"));
    if (fresh.length > 0) setWords(fresh.join(". "));
  }, [all]);
  return (
    <p role="status" className="sr-only">
      {words}
    </p>
  );
}
