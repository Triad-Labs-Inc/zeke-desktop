import type { StudioScope } from "@zeke/shared";
import type {
  StudioDocumentPatchRequest,
  StudioDocumentVersionMeta,
} from "@zeke/shared/studioDocumentContracts";
import type {
  StudioSheetCellAlign,
  StudioSheetChartBinding,
  StudioSheetPatchOp,
  StudioSheetsWorkbook,
} from "@zeke/shared/studioSheets";
import type { StudioDocumentIpcAnswer, StudioDocumentPatchResult } from "../../studioIpc.ts";
import type { SheetSelectionRange, SheetUndoEntry } from "./studioSheetsGridModel.ts";

/**
 * The one interface the Sheets grid (`studio-sheets-viewer.tsx`) edits
 * through, so it never sees how or where a workbook is kept. A session is
 * a small storage port ({@link SheetsStoragePort}) under the grid's
 * commands (`useSheetCommands.ts`), which build the same operations for
 * every storage (`studioSheetsGridModel.ts`):
 *
 * - Studio's (`useStudioSheetsMutations`) saves versions of a private
 *   `.sheets.json`, with conflicts when another save came first.
 * - A Space's (`useSpaceSheetsSession`) writes each operation into the
 *   live document's Yjs copy, where simultaneous edits merge; it has no
 *   versions and never a conflict, and its undo is the standard Yjs undo.
 */

/** A Studio version an edit starts on; `null`s before the first. */
export interface SheetsVersion {
  readonly versionId: string | null;
  readonly versionNumber: number | null;
}

/** How the grid hands a session its operations. */
export interface SheetsEnqueueOptions {
  readonly ops?: ReadonlyArray<StudioSheetPatchOp>;
  /** Builds the operations from the workbook as the session holds it when they run. */
  readonly build?: (currentWorkbook: StudioSheetsWorkbook) => {
    readonly ops: ReadonlyArray<StudioSheetPatchOp>;
    readonly undoEntry?: SheetUndoEntry | null;
  } | null;
  readonly undoEntry?: SheetUndoEntry | null;
  /** `none` keeps the edit out of undo (adding and deleting sheets). */
  readonly historyMode?: "record" | "undo" | "redo" | "none";
  /** Studio only: the version an edit was started on. */
  readonly explicitBaseVersion?: SheetsVersion;
  readonly allowDuringConflict?: boolean;
  /** Runs once the edit is kept. */
  readonly onCommitted?: () => void;
}

export interface SheetsConflictState {
  readonly message: string;
  readonly latestVersion: StudioDocumentVersionMeta | undefined;
  readonly pendingOps: ReadonlyArray<StudioSheetPatchOp>;
  readonly canReapply: boolean;
}

/** Studio only: its versions, and what it offers when another save came first. */
export interface StudioConflictControls {
  readonly conflict: SheetsConflictState | null;
  readonly dismissConflict: () => void;
  readonly reloadLatest: () => void;
  readonly reapplyConflict: () => void;
  readonly versionSnapshot: () => SheetsVersion;
  /** Resolves once every edit so far is saved; `false` if one could not be. */
  readonly flushPendingSaves: () => Promise<boolean>;
}

/** Where a workbook is kept, as the grid's commands see it. */
export interface SheetsStoragePort {
  readonly enqueue: (options: SheetsEnqueueOptions) => Promise<boolean>;
  readonly undo: () => void;
  readonly redo: () => void;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly saving: boolean;
  readonly errorMessage: string | null;
  readonly showError: (message: string) => void;
  readonly dismissError: () => void;
  /** Drops what undo holds of a deleted sheet, for an undo that cannot follow it. */
  readonly forgetSheet?: (sheetId: string) => void;
  readonly conflict?: StudioConflictControls;
}

/** The grid's state its commands work on. */
export interface SheetsGridOptions {
  readonly activeSheetId: string | undefined;
  readonly selection: SheetSelectionRange;
  readonly visibleRowSet: ReadonlySet<number> | undefined;
  readonly visibleRowOrder: ReadonlyArray<number> | undefined;
  readonly readOnly: boolean;
  readonly onSelectRange: (next: SheetSelectionRange) => void;
  readonly onSwitchSheet: (sheetId: string) => void;
}

/** What the grid edits through. */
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
  readonly getVersionSnapshot: () => SheetsVersion;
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
  /** Sets (or, with `undefined`, clears) the selection's text colour, a `#RRGGBB`. */
  readonly handleSetTextColor: (textColor: string | undefined) => void;
  /** Sets (or, with `undefined`, clears) the selection's fill colour, a `#RRGGBB`. */
  readonly handleSetFillColor: (bgColor: string | undefined) => void;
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

/** How Studio keeps a workbook: versions it saves and reloads. */
export interface StudioSheetsSaving {
  /** The Studio scope the workbook is opened in: its saves go there or nowhere. */
  readonly scope?: StudioScope | null | undefined;
  readonly versionId: string | null;
  readonly versionNumber: number | null;
  readonly onPatchDocument: (
    request: StudioDocumentPatchRequest,
    docScope?: StudioScope,
  ) => Promise<StudioDocumentIpcAnswer<StudioDocumentPatchResult>>;
  readonly onReloadLatest: () => Promise<void>;
}

/** What the grid gives its session: Studio's saving only when the grid is Studio's. */
export interface SheetsSessionOptions extends SheetsGridOptions {
  readonly fileId: string;
  readonly workbook: StudioSheetsWorkbook;
  readonly scope?: StudioSheetsSaving["scope"];
  readonly versionId?: StudioSheetsSaving["versionId"] | undefined;
  readonly versionNumber?: StudioSheetsSaving["versionNumber"] | undefined;
  readonly onPatchDocument?: StudioSheetsSaving["onPatchDocument"] | undefined;
  readonly onReloadLatest?: StudioSheetsSaving["onReloadLatest"] | undefined;
}

/**
 * A hook that makes the session the grid edits through. The grid calls
 * the one it is given on every render, so it must stay the same hook for
 * the grid's whole life.
 */
export type UseSheetsSession = (options: SheetsSessionOptions) => SheetsSession;

/** The grid's props saying how it edits: Studio's saving, or a session of its own. */
export type SheetsSessionSource =
  | (StudioSheetsSaving & { readonly useSheetsSession?: undefined })
  | {
      readonly useSheetsSession: UseSheetsSession;
      readonly scope?: undefined;
      readonly versionId?: undefined;
      readonly versionNumber?: undefined;
      readonly onPatchDocument?: undefined;
      readonly onReloadLatest?: undefined;
    };
