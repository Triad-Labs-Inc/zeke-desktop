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
  exportWorkbookCopy: "docs:export-workbook-copy",
} as const;

/** The channels the window invokes for workbooks, like `docsChannels`. */
export const workbookChannels = [
  WorkbookIpcChannel.calculateWorkbook,
  WorkbookIpcChannel.exportWorkbookCopy,
] as const;

export type WorkbookChannel = (typeof workbookChannels)[number];

/** Said when a workbook could not be calculated, by main or over IPC; its inputs still show. */
export const workbookNotCalculated =
  "Zeke could not calculate this sheet. Its values may be out of date.";

/** A calculated workbook, or one calm sentence saying why not. Never a thrown error. */
export type WorkbookCalcAnswer =
  | { readonly status: "done"; readonly value: StudioSheetsWorkbook }
  | { readonly status: "error"; readonly message: string };

/** Said when a copy of a workbook could not be exported or saved. */
export const workbookNotExported = "Zeke could not export a copy of this sheet. Try again.";

/**
 * A copy of a Space workbook to save on this computer: the inputs the
 * window's copy reads (main calculates them first), its title for the file
 * name, and for CSV the sheet to write (the active one).
 */
export interface WorkbookExportRequest {
  readonly workbook: StudioSheetsWorkbook;
  readonly title: string;
  readonly format: "xlsx" | "csv";
  readonly sheetId?: string | undefined;
}

/** Saved under `fileName`, the save dialog cancelled, or one calm sentence. */
export type WorkbookExportAnswer =
  /** `warnings`: what the copy leaves out (a workbook's charts, in `.xlsx`), to show once saved. */
  | {
      readonly status: "saved";
      readonly fileName: string;
      readonly warnings: ReadonlyArray<string>;
    }
  | { readonly status: "cancelled" }
  | { readonly status: "error"; readonly message: string };

/** What `window.zeke` offers for workbooks. */
export interface WorkbookZekeApi {
  /**
   * Calculates `workbook` (its inputs, as the window's copy of a Space
   * workbook reads) with IronCalc: values, formatted text and errors.
   */
  calculateWorkbook(workbook: StudioSheetsWorkbook): Promise<WorkbookCalcAnswer>;
  /**
   * Calculates `request`'s workbook, writes it as `.xlsx` (every sheet) or
   * `.csv` (one sheet), and saves it where the person picks in a save
   * dialog. Never changes the workbook.
   */
  exportWorkbookCopy(request: WorkbookExportRequest): Promise<WorkbookExportAnswer>;
}
