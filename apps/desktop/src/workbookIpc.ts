import type { StudioSheetsWorkbook } from "@zeke/shared/studioSheets";

/**
 * The IPC of a Space workbook's calculation, apart from `ipc.ts` like
 * `docsIpc.ts` (which `ipc.ts` spreads into `IpcChannel`, and whose
 * `ZekeApi` extends {@link WorkbookZekeApi}).
 *
 * A workbook's Yjs copy syncs like every doc's (`docsIpc.ts`: the window's
 * copy and main's, async binary IPC). Calculated values are never stored
 * in it: the window reads the workbook's inputs from its copy and asks main
 * to calculate them with IronCalc (`main/docs/WorkbookCalc.ts`), the same
 * engine Studio Sheets uses, request and answer.
 */
export const WorkbookIpcChannel = {
  calculateWorkbook: "docs:calculate-workbook",
} as const;

/** The channels the window invokes for workbooks, like `docsChannels`. */
export const workbookChannels = [WorkbookIpcChannel.calculateWorkbook] as const;

export type WorkbookChannel = (typeof workbookChannels)[number];

/** Said when a workbook could not be calculated, by main or over IPC; its inputs still show. */
export const workbookNotCalculated =
  "Zeke could not calculate this sheet. Its values may be out of date.";

/** A calculated workbook, or one calm sentence saying why not. Never a thrown error. */
export type WorkbookCalcAnswer =
  | { readonly status: "done"; readonly value: StudioSheetsWorkbook }
  | { readonly status: "error"; readonly message: string };

/** What `window.zeke` offers for workbooks. */
export interface WorkbookZekeApi {
  /**
   * Calculates `workbook` (its inputs, as the window's copy of a Space
   * workbook reads) with IronCalc: values, formatted text and errors.
   */
  calculateWorkbook(workbook: StudioSheetsWorkbook): Promise<WorkbookCalcAnswer>;
}
