import type { StudioChartSpec } from "@zeke/shared/studioCharts";
import type { StudioSheetsWorkbook } from "@zeke/shared/studioSheets";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type * as Y from "yjs";
import type { DocSessionState } from "../../docsIpc.ts";
import { type WorkbookCalcAnswer, workbookNotCalculated } from "../../workbookIpc.ts";
import {
  chartsOf,
  makeSpaceWorkbook,
  type SpaceWorkbook,
  withCalculatedValues,
} from "./spaceWorkbook.ts";

/**
 * How a Space workbook's page stands (board C22, in "sheet" words):
 *
 * - `loading`: nothing to show yet: main has not answered, or this
 *   computer has no copy and the room's has not arrived. The editor's
 *   frame shows at once, with grey shapes where the grid will be. A copy
 *   cached here opens without it.
 * - `failed`: it could not open, or the connection failed with no copy
 *   here: Try again, and a way back to the Space.
 * - `ready`: the grid. A workbook that was ready once never goes back to
 *   loading or failed (`everReady`): its copy is there to edit.
 */
export type SheetPageView = "loading" | "failed" | "ready";

export function sheetPageViewOf(input: {
  /** Why opening failed, or `null`. */
  readonly error: string | null;
  readonly state: DocSessionState | null;
  /** How many sheets the window's copy holds now. */
  readonly sheetCount: number;
  /** Whether this page was `ready` before. */
  readonly everReady: boolean;
}): SheetPageView {
  if (input.everReady) {
    return "ready";
  }
  if (input.error !== null) {
    return "failed";
  }
  if (input.sheetCount > 0) {
    return "ready";
  }
  const state = input.state;
  if (state === null || state.status === "connecting") {
    return "loading";
  }
  // Synced, or ended: whatever the copy holds is all there is to show.
  if (state.synced || state.status !== "offline") {
    return "ready";
  }
  return "failed";
}

/** What `useWorkbookValues` gives the page. */
export interface SpaceWorkbookView {
  /** The inputs with the latest calculated values laid over them. */
  readonly shown: StudioSheetsWorkbook;
  readonly charts: ReadonlyArray<StudioChartSpec>;
  /** Why the last calculation failed, or `null`. */
  readonly calcProblem: string | null;
}

/**
 * The workbook of the window's copy `ydoc` (`spaceWorkbook.ts`), made and
 * destroyed by a layout effect: its listeners and undo live exactly as long as
 * the page is mounted, so a remount (React's StrictMode runs every effect
 * twice in development) makes a live one again rather than keeping a
 * destroyed one. `null` until the effect has run.
 */
export function useSpaceWorkbook(ydoc: Y.Doc): SpaceWorkbook | null {
  const [made, setMade] = useState<{
    readonly ydoc: Y.Doc;
    readonly workbook: SpaceWorkbook;
  } | null>(null);
  useLayoutEffect(() => {
    const workbook = makeSpaceWorkbook(ydoc);
    // oxlint-disable-next-line react/set-state-in-effect -- the workbook holds listeners on `ydoc`: made here, destroyed by this layout effect's cleanup
    setMade({ ydoc, workbook });
    return () => {
      workbook.destroy();
      setMade((current) => (current?.workbook === workbook ? null : current));
    };
  }, [ydoc]);
  return made?.ydoc === ydoc ? made.workbook : null;
}

/**
 * Main's calculation of one page's inputs, one at a time: while one is
 * calculating, newer inputs wait in a single slot, each replacing the one
 * before, so a burst of edits never queues stale work in main's worker
 * (whose queue is bounded, and whose timeout fails every waiting request).
 * An answer is passed on only when no newer inputs wait for their turn.
 */
interface WorkbookCalcQueue {
  readonly request: (inputs: StudioSheetsWorkbook) => void;
  readonly dispose: () => void;
}

function makeWorkbookCalcQueue(
  answered: (of: StudioSheetsWorkbook, answer: WorkbookCalcAnswer) => void,
): WorkbookCalcQueue {
  let running: StudioSheetsWorkbook | null = null;
  let waiting: StudioSheetsWorkbook | null = null;
  let live = true;
  const run = (inputs: StudioSheetsWorkbook) => {
    running = inputs;
    void window.zeke
      .calculateWorkbook(inputs)
      .catch((error: unknown): WorkbookCalcAnswer => {
        console.error("Could not calculate a workbook", error);
        return { status: "error", message: workbookNotCalculated };
      })
      .then((answer) => {
        running = null;
        if (!live) return;
        const next = waiting;
        waiting = null;
        if (next === null) {
          answered(inputs, answer);
        } else {
          run(next);
        }
      });
  };
  return {
    request: (inputs) => {
      if (!live) return;
      if (running === null) {
        run(inputs);
      } else {
        // Inputs already calculating need not wait again.
        waiting = inputs === running ? null : inputs;
      }
    },
    dispose: () => {
      live = false;
      waiting = null;
    },
  };
}

/**
 * `workbook`'s inputs with its values worked out by main's IronCalc
 * (`calculateWorkbook`) each time its inputs change, whoever changed them.
 * A burst of changes calculates once, one calculation at a time, and only
 * the answer for the latest inputs is kept ({@link makeWorkbookCalcQueue});
 * until it comes the grid shows the last values over the new inputs.
 */
export function useWorkbookValues(workbook: SpaceWorkbook): SpaceWorkbookView {
  const inputs = useSyncExternalStore(workbook.subscribe, workbook.inputs);
  const [calculated, setCalculated] = useState<{
    readonly of: StudioSheetsWorkbook;
    readonly value: StudioSheetsWorkbook | null;
    readonly problem: string | null;
  } | null>(null);
  // The calculations of this page's workbook: a new workbook (or an unmount) drops the old one's.
  const queue = useRef<{ readonly of: SpaceWorkbook; readonly queue: WorkbookCalcQueue } | null>(
    null,
  );
  useEffect(
    () => () => {
      queue.current?.queue.dispose();
      queue.current = null;
    },
    [],
  );

  useEffect(() => {
    if (inputs.sheets.length === 0 || calculated?.of === inputs) {
      return undefined;
    }
    // A short pause lets a burst of edits (typing, a remote paste) calculate once.
    const timer = setTimeout(() => {
      if (queue.current?.of !== workbook) {
        queue.current?.queue.dispose();
        queue.current = {
          of: workbook,
          queue: makeWorkbookCalcQueue((of, answer) => {
            setCalculated((previous) =>
              answer.status === "done"
                ? { of, value: answer.value, problem: null }
                : { of, value: previous?.value ?? null, problem: answer.message },
            );
          }),
        };
      }
      queue.current.queue.request(inputs);
    }, 30);
    return () => clearTimeout(timer);
  }, [workbook, inputs, calculated]);

  const shown = useMemo(
    () => withCalculatedValues(inputs, calculated?.value ?? null),
    [inputs, calculated],
  );
  const charts = useMemo(() => chartsOf(shown), [shown]);
  return { shown, charts, calcProblem: calculated?.problem ?? null };
}
