import type { StudioChartSpec } from "@zeke/shared/studioCharts";
import type { StudioSheetsWorkbook } from "@zeke/shared/studioSheets";
import { useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import type * as Y from "yjs";
import type { DocSessionState } from "../../docsIpc.ts";
import {
  chartsOf,
  makeSpaceWorkbook,
  type SpaceWorkbook,
  withCalculatedValues,
} from "./spaceWorkbook.ts";
import { makeWorkbookCalcQueue } from "./workbookCalcQueue.ts";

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

/** How long after its first edit the page calculates a burst of them. */
export const calcPauseMs = 30;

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
 * destroyed one. `null` until the effect has run, and while there is no copy.
 */
export function useSpaceWorkbook(ydoc: Y.Doc | null): SpaceWorkbook | null {
  const [made, setMade] = useState<{
    readonly ydoc: Y.Doc;
    readonly workbook: SpaceWorkbook;
  } | null>(null);
  useLayoutEffect(() => {
    if (ydoc === null) {
      return undefined;
    }
    const workbook = makeSpaceWorkbook(ydoc);
    // oxlint-disable-next-line react/set-state-in-effect -- the workbook holds listeners on `ydoc`: made here, destroyed by this layout effect's cleanup
    setMade({ ydoc, workbook });
    return () => {
      workbook.destroy();
      setMade((current) => (current?.workbook === workbook ? null : current));
    };
  }, [ydoc]);
  return ydoc !== null && made?.ydoc === ydoc ? made.workbook : null;
}

/**
 * `workbook`'s inputs with its values worked out by main's IronCalc
 * (`calculateWorkbook`) each time its inputs change, whoever changed them.
 * A burst of changes calculates once, after a short pause, one calculation
 * at a time ({@link makeWorkbookCalcQueue}); the grid shows the last answer
 * over the new inputs, so steady edits keep showing results that are at
 * most one calculation behind. Values are kept per workbook: a new one
 * never shows the old one's.
 */
export function useWorkbookValues(workbook: SpaceWorkbook): SpaceWorkbookView {
  const inputs = useSyncExternalStore(workbook.subscribe, workbook.inputs);
  const [calculated, setCalculated] = useState<{
    readonly workbook: SpaceWorkbook;
    readonly value: StudioSheetsWorkbook | null;
    readonly problem: string | null;
  } | null>(null);
  useEffect(() => {
    const queue = makeWorkbookCalcQueue(
      (of) => window.zeke.calculateWorkbook(of),
      (answer) => {
        setCalculated((previous) =>
          answer.status === "done"
            ? { workbook, value: answer.value, problem: null }
            : {
                workbook,
                value: previous?.workbook === workbook ? previous.value : null,
                problem: answer.message,
              },
        );
      },
    );
    let requested: StudioSheetsWorkbook | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const requestLatest = () => {
      timer = undefined;
      const latest = workbook.inputs();
      if (latest === requested || latest.sheets.length === 0) return;
      requested = latest;
      queue.request(latest);
    };
    // A short pause lets a burst of edits (typing, a remote paste) calculate once.
    // Later edits do not start it again, or edits without a gap would never calculate.
    const pauseThenRequest = () => {
      timer ??= setTimeout(requestLatest, calcPauseMs);
    };
    pauseThenRequest();
    const unsubscribe = workbook.subscribe(pauseThenRequest);
    return () => {
      unsubscribe();
      clearTimeout(timer);
      queue.dispose();
    };
  }, [workbook]);

  const current = calculated?.workbook === workbook ? calculated : null;
  const shown = useMemo(
    () => withCalculatedValues(inputs, current?.value ?? null),
    [inputs, current],
  );
  const charts = useMemo(() => chartsOf(shown), [shown]);
  return { shown, charts, calcProblem: current?.problem ?? null };
}
