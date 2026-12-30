import type { StudioSheetsWorkbook } from "@zeke/shared/studioSheets";
import { type WorkbookCalcAnswer, workbookNotCalculated } from "../../workbookIpc.ts";

export interface WorkbookCalcQueue {
  readonly request: (inputs: StudioSheetsWorkbook) => void;
  /** Drops what waits, and any answer still to come. */
  readonly dispose: () => void;
}

/**
 * One page's calculations with `calculate` (main's, `calculateWorkbook`),
 * one at a time: while one is calculating, newer inputs wait in a single
 * slot, each replacing the one before, so a burst of edits never queues
 * stale work in main's worker (whose queue is bounded, and whose timeout
 * fails every waiting request). Every answer goes to `answered`, in the
 * order asked, even while newer inputs wait: someone editing faster than
 * the workbook calculates would otherwise see no result until they stop.
 * Such an answer is of earlier inputs, so whoever shows it lays it only
 * over cells that have not changed since (`withCalculatedValues`). A failed
 * or throwing call answers an error.
 */
export function makeWorkbookCalcQueue(
  calculate: (inputs: StudioSheetsWorkbook) => Promise<WorkbookCalcAnswer>,
  answered: (answer: WorkbookCalcAnswer) => void,
): WorkbookCalcQueue {
  let running: StudioSheetsWorkbook | null = null;
  let waiting: StudioSheetsWorkbook | null = null;
  let live = true;
  const run = (inputs: StudioSheetsWorkbook) => {
    running = inputs;
    let calculating: Promise<WorkbookCalcAnswer>;
    try {
      calculating = calculate(inputs);
    } catch (error) {
      // A call that throws before returning a promise must not leave `running` set.
      calculating = Promise.reject(error);
    }
    void calculating
      .catch((error: unknown): WorkbookCalcAnswer => {
        console.error("Could not calculate a workbook", error);
        return { status: "error", message: workbookNotCalculated };
      })
      .then((answer) => {
        running = null;
        if (!live) return;
        const next = waiting;
        waiting = null;
        if (next !== null) run(next);
        answered(answer);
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
