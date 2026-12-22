import {
  applyStudioSheetPatchOps,
  extractSheetsWorkbookFromEnvelope,
  type StudioSheetCellPatch,
  type StudioSheetPatchOp,
  type StudioSheetsWorkbook,
} from "@zeke/shared/studioSheets";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { StudioDocumentPatchResult } from "../../studioIpc.ts";
import type {
  SheetsConflictState,
  SheetsEnqueueOptions,
  SheetsSession,
  SheetsSessionOptions,
  SheetsStoragePort,
  StudioSheetsSaving,
} from "./sheetsSession.ts";
import {
  patchInOpeningScope,
  saveBeforeWorkspaceSwitch,
  waitForClosingSave,
} from "./studioWorkspaceSwitch.ts";
import { pushUndoEntry, type SheetUndoEntry } from "./studioSheetsGridModel.ts";
import { useSheetCommands } from "./useSheetCommands.ts";

/**
 * Studio's saving, which its grid always passes (`SheetsSessionSource`
 * makes the grid's props say so).
 */
const studioSaving = <A>(value: A | undefined, name: string): A => {
  if (value === undefined) {
    throw new Error(`Studio's Sheets grid saves through ${name}.`);
  }
  return value;
};

/** Studio's next free `sheet-N`. */
const studioNewSheetId = (workbook: StudioSheetsWorkbook): string => {
  const existingIds = new Set(workbook.sheets.map((s) => s.sheetId));
  for (let i = 1; i <= 1000; i += 1) {
    const cand = `sheet-${i}`;
    if (!existingIds.has(cand)) {
      return cand;
    }
  }
  return `sheet-${workbook.sheets.length + 1}`;
};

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
  scope,
  versionId: givenVersionId,
  versionNumber: givenVersionNumber,
  workbook,
  onPatchDocument,
  onReloadLatest,
  ...grid
}: SheetsSessionOptions): SheetsSession {
  const { readOnly } = grid;
  const versionId: StudioSheetsSaving["versionId"] = givenVersionId ?? null;
  const versionNumber: StudioSheetsSaving["versionNumber"] = givenVersionNumber ?? null;
  // Every save goes to the workspace the sheet was opened in, one queued before a switch too.
  const [sheetScope] = useState(() => scope ?? undefined);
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

  useEffect(() => {
    const stop = saveBeforeWorkspaceSwitch(flushPendingSaves);
    return () => {
      stop();
      waitForClosingSave(flushPendingSaves());
    };
  }, [flushPendingSaves]);

  const commitBuiltOps = useCallback(
    async (
      options: Omit<SheetsEnqueueOptions, "ops" | "build" | "onCommitted"> & {
        readonly ops: ReadonlyArray<StudioSheetPatchOp>;
        readonly onCommitted?: (result: StudioDocumentPatchResult) => void;
      },
    ): Promise<boolean> => {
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
        const answer = await patchInOpeningScope(
          {
            fileId,
            ...(baseId !== null ? { expectedBaseVersionId: baseId } : {}),
            ...(baseNum !== null ? { expectedBaseVersionNumber: baseNum } : {}),
            ops: [{ op: "replace_body", body: { sheetOps: options.ops } }],
          },
          sheetScope,
          studioSaving(onPatchDocument, "onPatchDocument"),
          true,
        );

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
    [
      fileId,
      onPatchDocument,
      readOnly,
      setConflictBoth,
      setRedo,
      setUndo,
      sheetScope,
      wasAdvancedSolelyBySelf,
    ],
  );

  const enqueueSheetOps = useCallback(
    (options: SheetsEnqueueOptions): Promise<boolean> => {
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

  const handleReloadLatest = useCallback(() => {
    reloadPendingRef.current = true;
    lastCommitFailedRef.current = false;
    selfParentsRef.current.clear();
    setConflictBoth(null);
    setErrorMessage(null);
    setUndo([]);
    setRedo([]);
    void studioSaving(onReloadLatest, "onReloadLatest")();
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

  const dismissError = useCallback(() => {
    lastCommitFailedRef.current = false;
    setErrorMessage(null);
  }, []);
  const forgetSheet = useCallback(
    (sheetId: string) => {
      // Prune undo/redo entries referencing the deleted sheet so Cmd+Z never wedges.
      setUndo(undoStackRef.current.filter((e) => !entryReferencesSheetId(e, sheetId)));
      setRedo(redoStackRef.current.filter((e) => !entryReferencesSheetId(e, sheetId)));
    },
    [setRedo, setUndo],
  );
  const conflictControls = useMemo(
    () => ({
      conflict,
      dismissConflict: () => {
        lastCommitFailedRef.current = false;
        setConflictBoth(null);
      },
      reloadLatest: handleReloadLatest,
      reapplyConflict: handleReapplyConflict,
      versionSnapshot: getVersionSnapshot,
      flushPendingSaves,
    }),
    [
      conflict,
      flushPendingSaves,
      getVersionSnapshot,
      handleReapplyConflict,
      handleReloadLatest,
      setConflictBoth,
    ],
  );
  const port: SheetsStoragePort = {
    enqueue: enqueueSheetOps,
    undo: handleUndo,
    redo: handleRedo,
    canUndo: undoStack.length > 0,
    canRedo: redoStack.length > 0,
    saving: savingCount > 0,
    errorMessage,
    showError: setErrorMessage,
    dismissError,
    forgetSheet,
    conflict: conflictControls,
  };
  return useSheetCommands(port, grid, studioNewSheetId);
}
