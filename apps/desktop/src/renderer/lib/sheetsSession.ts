import type {
  StudioSheetCellAlign,
  StudioSheetChartBinding,
  StudioSheetPatchOp,
  StudioSheetsWorkbook,
} from "@zeke/shared/studioSheets";
import type { StudioDocumentPatchResult } from "../../studioIpc.ts";
import type { SheetUndoEntry } from "./studioSheetsGridModel.ts";
import type {
  SheetsConflictState,
  UseStudioSheetsMutationsOptions,
} from "./useStudioSheetsMutations.ts";

/**
 * The one interface the Sheets grid (`studio-sheets-viewer.tsx`) edits
 * through, so it never sees how or where a workbook is kept:
 *
 * - Studio's (`useStudioSheetsMutations`) saves versions of a private
 *   `.sheets.json`, with conflicts when another save came first.
 * - A Space's (`useSpaceSheetsSession`) writes each operation into the
 *   live document's Yjs copy, where simultaneous edits merge; it has no
 *   versions and never a conflict, and its undo is the standard Yjs undo.
 *
 * The grid builds the same operations for both (`studioSheetsGridModel.ts`).
 */

/** How the grid hands a session its operations; see `useStudioSheetsMutations`. */
export interface SheetsEnqueueOptions {
  readonly ops?: ReadonlyArray<StudioSheetPatchOp>;
  /** Builds the operations from the workbook as the session holds it when they run. */
  readonly build?: (currentWorkbook: StudioSheetsWorkbook) => {
    readonly ops: ReadonlyArray<StudioSheetPatchOp>;
    readonly undoEntry?: SheetUndoEntry | null;
  } | null;
  readonly undoEntry?: SheetUndoEntry | null;
  readonly historyMode?: "record" | "undo" | "redo" | "none";
  /** The Studio version an edit was started on; a Space session has none. */
  readonly explicitBaseVersion?: {
    readonly versionId: string | null;
    readonly versionNumber: number | null;
  };
  readonly allowDuringConflict?: boolean;
  readonly onCommitted?: (result: StudioDocumentPatchResult) => void;
}

export interface SheetsSession {
  readonly saving: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  /** Studio only: another save came first. A Space session is always `null`. */
  readonly conflict: SheetsConflictState | null;
  readonly errorMessage: string | null;
  readonly dismissConflict: () => void;
  readonly dismissError: () => void;
  /** The Studio version an edit starts on; `null`s in a Space. */
  readonly getVersionSnapshot: () => {
    readonly versionId: string | null;
    readonly versionNumber: number | null;
  };
  /** Resolves once every edit so far is kept; `false` if one could not be. */
  readonly flushPendingSaves: () => Promise<boolean>;
  readonly enqueueSheetOps: (options: SheetsEnqueueOptions) => Promise<boolean>;
  readonly handleUndo: () => void;
  readonly handleRedo: () => void;
  readonly handleClearSelection: () => void;
  readonly handleApplyNumberFormat: (format: string | null) => void;
  readonly handleToggleBold: () => void;
  readonly handleToggleItalic: () => void;
  readonly handleSetAlign: (align: StudioSheetCellAlign) => void;
  readonly handleSetFreeze: (nextFrozenRows: number, nextFrozenCols: number) => void;
  readonly handleCommitColumnWidth: (col: number, nextWidth: number) => Promise<boolean>;
  readonly handleUpsertChart: (binding: StudioSheetChartBinding) => Promise<boolean>;
  readonly handleRemoveChart: (chartId: string) => void;
  readonly handleAddSheet: () => void;
  readonly handleRenameSheet: (sheetId: string, nextName: string) => void;
  readonly handleDeleteSheet: (sheetId: string) => void;
  readonly pasteTsvText: (rawText: string) => void;
  readonly handleReloadLatest: () => void;
  readonly handleReapplyConflict: () => void;
}

/** What the grid gives a session: the workbook it shows, its selection and callbacks. */
export type SheetsSessionOptions = UseStudioSheetsMutationsOptions;

/**
 * A hook that makes the session the grid edits through. The grid calls
 * the one it is given on every render, so it must stay the same hook for
 * the grid's whole life.
 */
export type UseSheetsSession = (options: SheetsSessionOptions) => SheetsSession;
