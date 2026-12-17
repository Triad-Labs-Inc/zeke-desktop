import type {
  StudioDocumentPatchRequest,
  StudioDocumentVersionMeta,
} from "@zeke/shared/studioDocumentContracts";
import {
  applyStudioSheetPatchOps,
  extractSheetsWorkbookFromEnvelope,
  formatA1Ref,
  type StudioSheetCellAlign,
  type StudioSheetCellPatch,
  type StudioSheetChartBinding,
  type StudioSheetDefinition,
  type StudioSheetPatchOp,
  type StudioSheetsWorkbook,
} from "@zeke/shared/studioSheets";
import { useCallback, useEffect, useRef, useState } from "react";
import type { StudioDocumentIpcAnswer, StudioDocumentPatchResult } from "../../studioIpc.ts";
import {
  buildCellPatchesUndoEntry,
  buildChartRemoveUndoEntry,
  buildChartUpsertUndoEntry,
  buildClearSelectionUndoEntry,
  buildColumnWidthUndoEntry,
  buildFreezeUndoEntry,
  buildPasteCellsMap,
  buildSheetRenameUndoEntry,
  buildStyleOrFormatUndoEntry,
  generateNextSheetName,
  mergeCellStyle,
  normalizeSelectionRange,
  parseTsvClipboardDetailed,
  pushUndoEntry,
  singleCellSelection,
  type SheetSelectionRange,
  type SheetUndoEntry,
} from "./studioSheetsGridModel.ts";

export interface SheetsConflictState {
  readonly message: string;
  readonly latestVersion: StudioDocumentVersionMeta | undefined;
  readonly pendingOps: ReadonlyArray<StudioSheetPatchOp>;
  readonly canReapply: boolean;
}

export interface UseStudioSheetsMutationsOptions {
  readonly fileId: string;
  readonly versionId: string | null;
  readonly versionNumber: number | null;
  readonly workbook: StudioSheetsWorkbook;
  readonly activeSheetId: string | undefined;
  readonly selection: SheetSelectionRange;
  readonly visibleRowSet: ReadonlySet<number> | undefined;
  readonly visibleRowOrder: ReadonlyArray<number> | undefined;
  readonly readOnly: boolean;
  readonly onPatchDocument: (
    request: StudioDocumentPatchRequest,
  ) => Promise<StudioDocumentIpcAnswer<StudioDocumentPatchResult>>;
  readonly onReloadLatest: () => Promise<void>;
  readonly onSelectRange: (next: SheetSelectionRange) => void;
  readonly onSwitchSheet: (sheetId: string) => void;
}

const opReferencesSheetId = (op: StudioSheetPatchOp, sheetId: string): boolean => {
  if ("sheetId" in op && op.sheetId === sheetId) {
    return true;
  }
  if (op.op === "upsert_sheet_chart" && op.chart.sheetId === sheetId) {
    return true;
  }
  if (
    (op.op === "set_named_range" || op.op === "remove_named_range") &&
    op.scopeSheetId === sheetId
  ) {
    return true;
  }
  if (op.op === "reorder_sheets" && op.sheetIds.includes(sheetId)) {
    return true;
  }
  return false;
};

const entryReferencesSheetId = (entry: SheetUndoEntry, sheetId: string): boolean =>
  entry.undoOps.some((op) => opReferencesSheetId(op, sheetId)) ||
  entry.redoOps.some((op) => opReferencesSheetId(op, sheetId));

const mergeCellPatchRecord = (
  prevCells: Readonly<Record<string, StudioSheetCellPatch | null>>,
  nextCells: Readonly<Record<string, StudioSheetCellPatch | null>>,
): Record<string, StudioSheetCellPatch | null> => {
  const merged: Record<string, StudioSheetCellPatch | null> = { ...prevCells };
  for (const [addr, nextPatch] of Object.entries(nextCells)) {
    const prevPatch = merged[addr];
    if (nextPatch === null || prevPatch === undefined) {
      merged[addr] = nextPatch;
    } else if (prevPatch === null || prevPatch.input === null) {
      // Preserve a prior cell deletion's field resets when folding a later partial patch
      // (e.g., clearing an unformatted cell and then toggling Bold).
      merged[addr] = { input: "", numberFormat: null, style: null, ...nextPatch };
    } else {
      merged[addr] = { ...prevPatch, ...nextPatch };
    }
  }
  return merged;
};

const appendCoalescedOps = (
  existing: ReadonlyArray<StudioSheetPatchOp>,
  incoming: ReadonlyArray<StudioSheetPatchOp>,
): ReadonlyArray<StudioSheetPatchOp> => {
  const out = [...existing];
  for (const op of incoming) {
    const prev = out[out.length - 1];
    if (
      prev !== undefined &&
      prev.op === "set_cells" &&
      op.op === "set_cells" &&
      prev.sheetId === op.sheetId
    ) {
      out[out.length - 1] = {
        op: "set_cells",
        sheetId: prev.sheetId,
        cells: mergeCellPatchRecord(prev.cells, op.cells),
      };
    } else {
      out.push(op);
    }
  }
  return out;
};

/**
 * Serialized optimistic-concurrency mutation queue, synchronous ref-backed
 * undo/redo history stack, conflict recovery state, and sheet/cell/chart patch
 * helpers for Native Sheets. Plain React + TypeScript — ZERO Effect imports.
 */
export function useStudioSheetsMutations({
  fileId,
  versionId,
  versionNumber,
  workbook,
  activeSheetId,
  selection,
  visibleRowSet,
  visibleRowOrder,
  readOnly,
  onPatchDocument,
  onReloadLatest,
  onSelectRange,
  onSwitchSheet,
}: UseStudioSheetsMutationsOptions) {
  const [undoStack, setUndoStack] = useState<ReadonlyArray<SheetUndoEntry>>([]);
  const [redoStack, setRedoStack] = useState<ReadonlyArray<SheetUndoEntry>>([]);
  const [savingCount, setSavingCount] = useState(0);
  const [conflict, setConflict] = useState<SheetsConflictState | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const patchChainRef = useRef<Promise<void>>(Promise.resolve());
  const versionRef = useRef<{ versionId: string | null; versionNumber: number | null }>({
    versionId,
    versionNumber,
  });
  const workbookRef = useRef<StudioSheetsWorkbook>(workbook);
  const undoStackRef = useRef<ReadonlyArray<SheetUndoEntry>>([]);
  const redoStackRef = useRef<ReadonlyArray<SheetUndoEntry>>([]);
  const conflictRef = useRef<SheetsConflictState | null>(null);
  const lastFileIdRef = useRef(fileId);
  /** Maps `childVersionId -> parentVersionId` strictly for commits made by this viewer. */
  const selfParentsRef = useRef<Map<string, string | null>>(new Map());
  const inFlightSelfCommitsRef = useRef(0);
  const reloadPendingRef = useRef(false);
  const lastCommitFailedRef = useRef(false);

  const setUndo = useCallback((next: ReadonlyArray<SheetUndoEntry>) => {
    undoStackRef.current = next;
    setUndoStack(next);
  }, []);

  const setRedo = useCallback((next: ReadonlyArray<SheetUndoEntry>) => {
    redoStackRef.current = next;
    setRedoStack(next);
  }, []);

  const setConflictBoth = useCallback((next: SheetsConflictState | null) => {
    conflictRef.current = next;
    setConflict(next);
  }, []);

  useEffect(() => {
    const fileChanged = lastFileIdRef.current !== fileId;
    const prev = versionRef.current;
    const incomingNewer =
      fileChanged ||
      reloadPendingRef.current ||
      prev.versionNumber === null ||
      (versionNumber !== null && versionNumber > prev.versionNumber) ||
      (versionNumber === prev.versionNumber &&
        versionId !== null &&
        prev.versionId !== versionId &&
        !selfParentsRef.current.has(versionId));

    if (fileChanged) {
      lastFileIdRef.current = fileId;
      selfParentsRef.current.clear();
      reloadPendingRef.current = false;
      lastCommitFailedRef.current = false;
      versionRef.current = { versionId, versionNumber };
      workbookRef.current = workbook;
      setUndo([]);
      setRedo([]);
      setConflictBoth(null);
      setErrorMessage(null);
      return;
    }

    if (incomingNewer) {
      // If our own `onPatchDocument` is currently resolving (Zustand `set(...)` fires
      // synchronously before `onPatchDocument` returns), let `commitBuiltOps` record
      // `selfParentsRef` and advance `versionRef`; once `savingCount` returns to 0
      // this effect re-runs and reconciles any external advance that arrived mid-flight.
      if ((savingCount > 0 || inFlightSelfCommitsRef.current > 0) && !reloadPendingRef.current) {
        return;
      }
      const isExternalAdvance =
        versionId !== null &&
        prev.versionId !== null &&
        versionId !== prev.versionId &&
        !selfParentsRef.current.has(versionId);
      reloadPendingRef.current = false;
      versionRef.current = { versionId, versionNumber };
      workbookRef.current = workbook;
      if (isExternalAdvance) {
        // An external/agent edit advanced the document; drop pre-agent undo/redo
        // entries so Cmd+Z can never silently overwrite the agent's committed cells.
        setUndo([]);
        setRedo([]);
      }
    }
  }, [fileId, versionId, versionNumber, workbook, savingCount, setConflictBoth, setRedo, setUndo]);

  const wasAdvancedSolelyBySelf = useCallback(
    (fromVersionId: string | null, toVersionId: string | null): boolean => {
      if (fromVersionId === null || toVersionId === null || fromVersionId === toVersionId) {
        return false;
      }
      let cursor: string | null = toVersionId;
      let steps = 0;
      while (cursor !== null && steps < 64) {
        if (!selfParentsRef.current.has(cursor)) {
          return false;
        }
        const parent: string | null = selfParentsRef.current.get(cursor) ?? null;
        if (parent === fromVersionId) {
          return true;
        }
        cursor = parent;
        steps += 1;
      }
      return false;
    },
    [],
  );

  const getVersionSnapshot = useCallback(
    () => ({
      versionId: versionRef.current.versionId,
      versionNumber: versionRef.current.versionNumber,
    }),
    [],
  );

  const enqueueSerialized = useCallback(<T>(task: () => Promise<T>): Promise<T> => {
    const nextPromise = patchChainRef.current.then(task, task);
    patchChainRef.current = nextPromise.then(
      () => undefined,
      () => undefined,
    );
    return nextPromise;
  }, []);

  /**
   * Awaits every already-queued sheet save (including any edits added while
   * awaiting) before starting an export. Returns `false` if a version conflict
   * is active or the most recent queued save failed.
   */
  const flushPendingSaves = useCallback(async (): Promise<boolean> => {
    let tail = patchChainRef.current;
    while (true) {
      await tail;
      if (patchChainRef.current === tail) {
        break;
      }
      tail = patchChainRef.current;
    }
    return conflictRef.current === null && !lastCommitFailedRef.current;
  }, []);

  const commitBuiltOps = useCallback(
    async (options: {
      readonly ops: ReadonlyArray<StudioSheetPatchOp>;
      readonly undoEntry?: SheetUndoEntry | null;
      readonly historyMode?: "record" | "undo" | "redo" | "none";
      readonly explicitBaseVersion?: {
        readonly versionId: string | null;
        readonly versionNumber: number | null;
      };
      readonly allowDuringConflict?: boolean;
      readonly onCommitted?: (result: StudioDocumentPatchResult) => void;
    }): Promise<boolean> => {
      if (readOnly || options.ops.length === 0) {
        return false;
      }
      if (!options.allowDuringConflict && conflictRef.current !== null) {
        return false;
      }
      const mode = options.historyMode ?? "record";
      lastCommitFailedRef.current = false;
      setSavingCount((c) => c + 1);
      setErrorMessage(null);

      let baseId = versionRef.current.versionId;
      let baseNum = versionRef.current.versionNumber;
      if (options.explicitBaseVersion !== undefined) {
        const expId = options.explicitBaseVersion.versionId;
        const expNum = options.explicitBaseVersion.versionNumber;
        if (
          expId !== null &&
          versionRef.current.versionId !== null &&
          wasAdvancedSolelyBySelf(expId, versionRef.current.versionId)
        ) {
          // Only our own prior queued edits ran since this edit started — chain onto
          // our latest local version rather than self-conflicting.
          baseId = versionRef.current.versionId;
          baseNum = versionRef.current.versionNumber;
        } else {
          baseId = expId;
          baseNum = expNum;
        }
      }

      const sentBaseId = baseId;
      inFlightSelfCommitsRef.current += 1;
      try {
        const answer = await onPatchDocument({
          fileId,
          ...(baseId !== null ? { expectedBaseVersionId: baseId } : {}),
          ...(baseNum !== null ? { expectedBaseVersionNumber: baseNum } : {}),
          ops: [{ op: "replace_body", body: { sheetOps: options.ops } }],
        });

        if (!answer.ok) {
          lastCommitFailedRef.current = true;
          if (answer.error === "version_conflict") {
            setConflictBoth({
              message: answer.message,
              latestVersion: answer.latestVersion,
              pendingOps: options.ops,
              canReapply: mode === "record" || mode === "none",
            });
          } else {
            setErrorMessage(answer.message);
          }
          return false;
        }

        const nextId = answer.data.version.versionId;
        selfParentsRef.current.set(nextId, sentBaseId);
        if (selfParentsRef.current.size > 64) {
          const oldest = selfParentsRef.current.keys().next().value;
          if (oldest !== undefined) {
            selfParentsRef.current.delete(oldest);
          }
        }
        versionRef.current = {
          versionId: nextId,
          versionNumber: answer.data.version.versionNumber,
        };
        const updatedWb = extractSheetsWorkbookFromEnvelope(answer.data.document);
        if (updatedWb !== null) {
          workbookRef.current = updatedWb;
        }
        setConflictBoth(null);
        if (mode === "record" && options.undoEntry !== undefined && options.undoEntry !== null) {
          setUndo(pushUndoEntry(undoStackRef.current, options.undoEntry));
          setRedo([]);
        }
        options.onCommitted?.(answer.data);
        return true;
      } finally {
        inFlightSelfCommitsRef.current = Math.max(0, inFlightSelfCommitsRef.current - 1);
        setSavingCount((c) => Math.max(0, c - 1));
      }
    },
    [fileId, onPatchDocument, readOnly, setConflictBoth, setRedo, setUndo, wasAdvancedSolelyBySelf],
  );

  const enqueueSheetOps = useCallback(
    (options: {
      readonly ops?: ReadonlyArray<StudioSheetPatchOp>;
      readonly build?: (currentWorkbook: StudioSheetsWorkbook) => {
        readonly ops: ReadonlyArray<StudioSheetPatchOp>;
        readonly undoEntry?: SheetUndoEntry | null;
      } | null;
      readonly undoEntry?: SheetUndoEntry | null;
      readonly historyMode?: "record" | "undo" | "redo" | "none";
      readonly explicitBaseVersion?: {
        readonly versionId: string | null;
        readonly versionNumber: number | null;
      };
      readonly allowDuringConflict?: boolean;
      readonly onCommitted?: (result: StudioDocumentPatchResult) => void;
    }): Promise<boolean> => {
      if (readOnly) {
        return Promise.resolve(false);
      }
      return enqueueSerialized(async () => {
        const activeConflict = conflictRef.current;
        if (!options.allowDuringConflict && activeConflict !== null) {
          // Preserve subsequent manual edits in conflict recovery instead of silently
          // dropping them — even when the triggering conflict was a non-reapplicable
          // Undo/Redo (`canReapply: false`). For Undo/Redo conflicts, discard the
          // unsafe history op and retain only the subsequent manual edits.
          const mode = options.historyMode ?? "record";
          if (mode === "record" || mode === "none") {
            const basePendingOps = activeConflict.canReapply ? activeConflict.pendingOps : [];
            let effectiveWb = workbookRef.current;
            if (options.build !== undefined && basePendingOps.length > 0) {
              const simulated = applyStudioSheetPatchOps(effectiveWb, basePendingOps);
              if (simulated.ok) {
                effectiveWb = simulated.workbook;
              }
            }
            const deferredOps =
              options.build !== undefined
                ? (options.build(effectiveWb)?.ops ?? [])
                : (options.ops ?? []);
            if (deferredOps.length > 0) {
              setConflictBoth({
                ...activeConflict,
                ...(activeConflict.canReapply
                  ? {}
                  : {
                      message:
                        "This workbook changed elsewhere. Your earlier undo/redo could not be replayed, but your subsequent edits can be reapplied.",
                    }),
                pendingOps: appendCoalescedOps(basePendingOps, deferredOps),
                canReapply: true,
              });
            }
          }
          return false;
        }
        let ops = options.ops;
        let undoEntry = options.undoEntry;
        if (options.build !== undefined) {
          const built = options.build(workbookRef.current);
          if (built === null || built.ops.length === 0) {
            return false;
          }
          ops = built.ops;
          undoEntry = built.undoEntry;
        }
        if (ops === undefined || ops.length === 0) {
          return false;
        }
        return commitBuiltOps({
          ops,
          ...(undoEntry !== undefined ? { undoEntry } : {}),
          ...(options.historyMode !== undefined ? { historyMode: options.historyMode } : {}),
          ...(options.explicitBaseVersion !== undefined
            ? { explicitBaseVersion: options.explicitBaseVersion }
            : {}),
          ...(options.allowDuringConflict !== undefined
            ? { allowDuringConflict: options.allowDuringConflict }
            : {}),
          ...(options.onCommitted !== undefined ? { onCommitted: options.onCommitted } : {}),
        });
      });
    },
    [commitBuiltOps, enqueueSerialized, readOnly, setConflictBoth],
  );

  const findSheetInCurrent = useCallback(
    (wb: StudioSheetsWorkbook, targetId: string | undefined): StudioSheetDefinition | undefined =>
      targetId !== undefined ? wb.sheets.find((s) => s.sheetId === targetId) : wb.sheets[0],
    [],
  );

  const handleUndo = useCallback(() => {
    if (readOnly) return;
    void enqueueSerialized(async () => {
      if (conflictRef.current !== null || undoStackRef.current.length === 0) return false;
      const entry = undoStackRef.current[undoStackRef.current.length - 1]!;
      const remaining = undoStackRef.current.slice(0, -1);
      setUndo(remaining);
      const ok = await commitBuiltOps({ ops: entry.undoOps, historyMode: "undo" });
      if (ok) {
        setRedo(pushUndoEntry(redoStackRef.current, entry));
      } else if (conflictRef.current === null) {
        // Non-conflict failure (e.g., transient error): restore entry.
        setUndo(pushUndoEntry(undoStackRef.current, entry));
      }
      return ok;
    });
  }, [commitBuiltOps, enqueueSerialized, readOnly, setRedo, setUndo]);

  const handleRedo = useCallback(() => {
    if (readOnly) return;
    void enqueueSerialized(async () => {
      if (conflictRef.current !== null || redoStackRef.current.length === 0) return false;
      const entry = redoStackRef.current[redoStackRef.current.length - 1]!;
      const remaining = redoStackRef.current.slice(0, -1);
      setRedo(remaining);
      const ok = await commitBuiltOps({ ops: entry.redoOps, historyMode: "redo" });
      if (ok) {
        setUndo(pushUndoEntry(undoStackRef.current, entry));
      } else if (conflictRef.current === null) {
        setRedo(pushUndoEntry(redoStackRef.current, entry));
      }
      return ok;
    });
  }, [commitBuiltOps, enqueueSerialized, readOnly, setRedo, setUndo]);

  const handleClearSelection = useCallback(() => {
    if (readOnly || activeSheetId === undefined) return;
    const sel = selection;
    const rowSet = visibleRowSet;
    void enqueueSheetOps({
      build: (wb) => {
        const sheet = findSheetInCurrent(wb, activeSheetId);
        if (sheet === undefined) return null;
        const undoEntry = buildClearSelectionUndoEntry(sheet, sel, rowSet);
        return undoEntry !== null ? { ops: undoEntry.redoOps, undoEntry } : null;
      },
    });
  }, [activeSheetId, enqueueSheetOps, findSheetInCurrent, readOnly, selection, visibleRowSet]);

  const handleApplyNumberFormat = useCallback(
    (format: string | null) => {
      if (readOnly || activeSheetId === undefined) return;
      const sel = selection;
      const rowSet = visibleRowSet;
      void enqueueSheetOps({
        build: (wb) => {
          const sheet = findSheetInCurrent(wb, activeSheetId);
          if (sheet === undefined) return null;
          const undoEntry = buildStyleOrFormatUndoEntry(
            sheet,
            sel,
            format === null ? "Clear number format" : `Format ${format}`,
            () => ({ numberFormat: format }),
            rowSet,
          );
          return undoEntry !== null ? { ops: undoEntry.redoOps, undoEntry } : null;
        },
      });
    },
    [activeSheetId, enqueueSheetOps, findSheetInCurrent, readOnly, selection, visibleRowSet],
  );

  const handleToggleBold = useCallback(() => {
    if (readOnly || activeSheetId === undefined) return;
    const sel = selection;
    const rowSet = visibleRowSet;
    void enqueueSheetOps({
      build: (wb) => {
        const sheet = findSheetInCurrent(wb, activeSheetId);
        if (sheet === undefined) return null;
        const anchorRef = formatA1Ref(sel.anchor.row, sel.anchor.col);
        const currentlyBold = sheet.cells[anchorRef]?.style?.bold === true;
        const undoEntry = buildStyleOrFormatUndoEntry(
          sheet,
          sel,
          "Toggle bold",
          (c) => ({ style: mergeCellStyle(c?.style, { bold: !currentlyBold }) }),
          rowSet,
        );
        return undoEntry !== null ? { ops: undoEntry.redoOps, undoEntry } : null;
      },
    });
  }, [activeSheetId, enqueueSheetOps, findSheetInCurrent, readOnly, selection, visibleRowSet]);

  const handleToggleItalic = useCallback(() => {
    if (readOnly || activeSheetId === undefined) return;
    const sel = selection;
    const rowSet = visibleRowSet;
    void enqueueSheetOps({
      build: (wb) => {
        const sheet = findSheetInCurrent(wb, activeSheetId);
        if (sheet === undefined) return null;
        const anchorRef = formatA1Ref(sel.anchor.row, sel.anchor.col);
        const currentlyItalic = sheet.cells[anchorRef]?.style?.italic === true;
        const undoEntry = buildStyleOrFormatUndoEntry(
          sheet,
          sel,
          "Toggle italic",
          (c) => ({ style: mergeCellStyle(c?.style, { italic: !currentlyItalic }) }),
          rowSet,
        );
        return undoEntry !== null ? { ops: undoEntry.redoOps, undoEntry } : null;
      },
    });
  }, [activeSheetId, enqueueSheetOps, findSheetInCurrent, readOnly, selection, visibleRowSet]);

  const handleSetAlign = useCallback(
    (align: StudioSheetCellAlign) => {
      if (readOnly || activeSheetId === undefined) return;
      const sel = selection;
      const rowSet = visibleRowSet;
      void enqueueSheetOps({
        build: (wb) => {
          const sheet = findSheetInCurrent(wb, activeSheetId);
          if (sheet === undefined) return null;
          const undoEntry = buildStyleOrFormatUndoEntry(
            sheet,
            sel,
            `Align ${align}`,
            (c) => ({ style: mergeCellStyle(c?.style, { align }) }),
            rowSet,
          );
          return undoEntry !== null ? { ops: undoEntry.redoOps, undoEntry } : null;
        },
      });
    },
    [activeSheetId, enqueueSheetOps, findSheetInCurrent, readOnly, selection, visibleRowSet],
  );

  const handleSetFreeze = useCallback(
    (nextFrozenRows: number, nextFrozenCols: number) => {
      if (readOnly || activeSheetId === undefined) return;
      void enqueueSheetOps({
        build: (wb) => {
          const sheet = findSheetInCurrent(wb, activeSheetId);
          if (sheet === undefined) return null;
          const undoEntry = buildFreezeUndoEntry(sheet, nextFrozenRows, nextFrozenCols);
          return { ops: undoEntry.redoOps, undoEntry };
        },
      });
    },
    [activeSheetId, enqueueSheetOps, findSheetInCurrent, readOnly],
  );

  const handleCommitColumnWidth = useCallback(
    (col: number, nextWidth: number): Promise<boolean> => {
      if (readOnly || activeSheetId === undefined) return Promise.resolve(false);
      return enqueueSheetOps({
        build: (wb) => {
          const sheet = findSheetInCurrent(wb, activeSheetId);
          if (sheet === undefined) return null;
          const undoEntry = buildColumnWidthUndoEntry(sheet, col, nextWidth);
          return { ops: undoEntry.redoOps, undoEntry };
        },
      });
    },
    [activeSheetId, enqueueSheetOps, findSheetInCurrent, readOnly],
  );

  const handleUpsertChart = useCallback(
    (binding: StudioSheetChartBinding): Promise<boolean> => {
      if (readOnly) return Promise.resolve(false);
      return enqueueSheetOps({
        build: (wb) => {
          const undoEntry = buildChartUpsertUndoEntry(wb, binding);
          return { ops: undoEntry.redoOps, undoEntry };
        },
      });
    },
    [enqueueSheetOps, readOnly],
  );

  const handleRemoveChart = useCallback(
    (chartId: string) => {
      if (readOnly) return;
      void enqueueSheetOps({
        build: (wb) => {
          const undoEntry = buildChartRemoveUndoEntry(wb, chartId);
          return undoEntry !== null ? { ops: undoEntry.redoOps, undoEntry } : null;
        },
      });
    },
    [enqueueSheetOps, readOnly],
  );

  const handleAddSheet = useCallback(() => {
    if (readOnly) return;
    let addedSheetId = "";
    void enqueueSheetOps({
      build: (wb) => {
        const nextName = generateNextSheetName(wb.sheets);
        const existingIds = new Set(wb.sheets.map((s) => s.sheetId));
        let nextId = `sheet-${wb.sheets.length + 1}`;
        for (let i = 1; i <= 1000; i += 1) {
          const cand = `sheet-${i}`;
          if (!existingIds.has(cand)) {
            nextId = cand;
            break;
          }
        }
        addedSheetId = nextId;
        return { ops: [{ op: "add_sheet", sheetId: nextId, name: nextName }] };
      },
      historyMode: "none",
      onCommitted: () => {
        if (addedSheetId.length > 0) onSwitchSheet(addedSheetId);
      },
    });
  }, [enqueueSheetOps, onSwitchSheet, readOnly]);

  const handleRenameSheet = useCallback(
    (sheetId: string, nextName: string) => {
      if (readOnly) return;
      void enqueueSheetOps({
        build: (wb) => {
          const sheet = wb.sheets.find((s) => s.sheetId === sheetId);
          if (sheet === undefined) return null;
          const undoEntry = buildSheetRenameUndoEntry(sheet, nextName);
          return { ops: undoEntry.redoOps, undoEntry };
        },
      });
    },
    [enqueueSheetOps, readOnly],
  );

  const handleDeleteSheet = useCallback(
    (sheetId: string) => {
      if (readOnly) return;
      let fallbackId: string | undefined;
      void enqueueSheetOps({
        build: (wb) => {
          if (wb.sheets.length <= 1) return null;
          const idx = wb.sheets.findIndex((s) => s.sheetId === sheetId);
          if (idx < 0) return null;
          fallbackId = wb.sheets[idx > 0 ? idx - 1 : 1]?.sheetId;
          return { ops: [{ op: "delete_sheet", sheetId }] };
        },
        historyMode: "none",
        onCommitted: () => {
          // Prune undo/redo entries referencing the deleted sheet so Cmd+Z never wedges.
          setUndo(undoStackRef.current.filter((e) => !entryReferencesSheetId(e, sheetId)));
          setRedo(redoStackRef.current.filter((e) => !entryReferencesSheetId(e, sheetId)));
          if (fallbackId !== undefined) onSwitchSheet(fallbackId);
        },
      });
    },
    [enqueueSheetOps, onSwitchSheet, readOnly, setRedo, setUndo],
  );

  const pasteTsvText = useCallback(
    (rawText: string) => {
      if (readOnly || activeSheetId === undefined || rawText.length === 0) return;
      const parsed = parseTsvClipboardDetailed(rawText);
      const matrix = parsed.rows;
      if (matrix.length === 0) return;
      const norm = normalizeSelectionRange(selection);
      const built = buildPasteCellsMap(
        { row: norm.startRow, col: norm.startCol },
        matrix,
        visibleRowOrder,
      );
      if (parsed.truncated || built.truncated) {
        setErrorMessage(
          "Pasted data exceeds the maximum paste limit (10,000 cells, sheet bounds, or 8,192 characters per cell) and was not applied.",
        );
        return;
      }
      if (built.cellCount === 0) return;
      onSelectRange(
        built.endRow === norm.startRow && built.endCol === norm.startCol
          ? singleCellSelection(norm.startRow, norm.startCol)
          : {
              anchor: { row: norm.startRow, col: norm.startCol },
              focus: { row: built.endRow, col: built.endCol },
            },
      );
      void enqueueSheetOps({
        build: (wb) => {
          const sheet = findSheetInCurrent(wb, activeSheetId);
          if (sheet === undefined) return null;
          const undoEntry = buildCellPatchesUndoEntry(sheet, "Paste cells", built.cells);
          return { ops: undoEntry.redoOps, undoEntry };
        },
      });
    },
    [
      activeSheetId,
      enqueueSheetOps,
      findSheetInCurrent,
      onSelectRange,
      readOnly,
      selection,
      visibleRowOrder,
    ],
  );

  const handleReloadLatest = useCallback(() => {
    reloadPendingRef.current = true;
    lastCommitFailedRef.current = false;
    selfParentsRef.current.clear();
    setConflictBoth(null);
    setErrorMessage(null);
    setUndo([]);
    setRedo([]);
    void onReloadLatest();
  }, [onReloadLatest, setConflictBoth, setRedo, setUndo]);

  const handleReapplyConflict = useCallback(() => {
    const pending = conflictRef.current;
    if (pending === null || !pending.canReapply || pending.latestVersion === undefined) return;
    const latest = pending.latestVersion;
    void enqueueSerialized(async () => {
      // Guard against rapid double-clicks on "Reapply edit".
      if (conflictRef.current !== pending) return false;
      return commitBuiltOps({
        ops: pending.pendingOps,
        // Do not push a stale pre-conflict undo entry that could revert concurrent agent edits.
        historyMode: "none",
        allowDuringConflict: true,
        explicitBaseVersion: {
          versionId: latest.versionId,
          versionNumber: latest.versionNumber,
        },
        onCommitted: () => {
          setUndo([]);
          setRedo([]);
        },
      });
    });
  }, [commitBuiltOps, enqueueSerialized, setRedo, setUndo]);

  return {
    saving: savingCount > 0,
    canUndo: undoStack.length > 0,
    canRedo: redoStack.length > 0,
    conflict,
    errorMessage,
    dismissConflict: () => {
      lastCommitFailedRef.current = false;
      setConflictBoth(null);
    },
    dismissError: () => {
      lastCommitFailedRef.current = false;
      setErrorMessage(null);
    },
    getVersionSnapshot,
    flushPendingSaves,
    enqueueSheetOps,
    handleUndo,
    handleRedo,
    handleClearSelection,
    handleApplyNumberFormat,
    handleToggleBold,
    handleToggleItalic,
    handleSetAlign,
    handleSetFreeze,
    handleCommitColumnWidth,
    handleUpsertChart,
    handleRemoveChart,
    handleAddSheet,
    handleRenameSheet,
    handleDeleteSheet,
    pasteTsvText,
    handleReloadLatest,
    handleReapplyConflict,
  };
}
