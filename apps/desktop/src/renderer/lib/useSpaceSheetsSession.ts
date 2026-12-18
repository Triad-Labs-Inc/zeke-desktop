import type { StudioSheetPatchOp } from "@zeke/shared/studioSheets";
import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import type { SheetsEnqueueOptions, SheetsStoragePort, UseSheetsSession } from "./sheetsSession.ts";
import type { SpaceWorkbook } from "./spaceWorkbook.ts";
import { useSheetCommands } from "./useSheetCommands.ts";

/** Said when the grid built an edit the workbook refused; nothing was written. */
export const spaceSheetEditRefused = "That change could not be made to this sheet.";

/** A Space's added sheet: random, so two people adding one at once never pick the same id. */
export const spaceNewSheetId = (): string => crypto.randomUUID();

/**
 * The Sheets grid's session for a Space workbook (`sheetsSession.ts`):
 * each operation the grid builds, the same ones as in Studio, is written
 * at once into the window's Yjs copy (`spaceWorkbook.ts`), which sends it
 * on. There is nothing to save or reload and never a conflict: offline
 * edits wait in main's queue (`DocSync.ts`). Undo and redo are the copy's
 * Yjs undo, this person's edits only. The workbook the operations are
 * built on is the copy's inputs as they are when each runs.
 *
 * A hook of its own for each workbook, so the grid gets one hook for its
 * whole life: make it with `useMemo` and key the grid by the workbook.
 *
 * `canEditNow` is whether the person may edit at this moment (the doc
 * session's state, read when an edit is made): the grid's `readOnly` comes
 * with the next render, and an edit made between a role dropping and that
 * render is never written, so it never shows.
 */
export const makeUseSpaceSheetsSession =
  (workbook: SpaceWorkbook, canEditNow: () => boolean = () => true): UseSheetsSession =>
  (options) =>
    useSheetCommands(
      useSpaceSheetsPort(workbook, options.readOnly, canEditNow),
      options,
      spaceNewSheetId,
    );

function useSpaceSheetsPort(
  workbook: SpaceWorkbook,
  readOnly: boolean,
  canEditNow: () => boolean,
): SheetsStoragePort {
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const canUndo = useSyncExternalStore(workbook.subscribe, workbook.canUndo);
  const canRedo = useSyncExternalStore(workbook.subscribe, workbook.canRedo);

  const enqueue = useCallback(
    (options: SheetsEnqueueOptions): Promise<boolean> => {
      const ops: ReadonlyArray<StudioSheetPatchOp> =
        options.build === undefined
          ? (options.ops ?? [])
          : (options.build(workbook.inputs())?.ops ?? []);
      if (readOnly || !canEditNow() || ops.length === 0) {
        return Promise.resolve(false);
      }
      const result = workbook.apply(ops, { undoable: options.historyMode !== "none" });
      if (!result.ok) {
        setErrorMessage(spaceSheetEditRefused);
        return Promise.resolve(false);
      }
      options.onCommitted?.();
      return Promise.resolve(true);
    },
    [canEditNow, readOnly, workbook],
  );

  return useMemo<SheetsStoragePort>(
    () => ({
      enqueue,
      undo: () => {
        if (!readOnly && canEditNow()) workbook.undo();
      },
      redo: () => {
        if (!readOnly && canEditNow()) workbook.redo();
      },
      canUndo: !readOnly && canUndo,
      canRedo: !readOnly && canRedo,
      // Every edit is in the copy at once; sending it is main's (`DocSync.ts`).
      saving: false,
      errorMessage,
      showError: setErrorMessage,
      dismissError: () => setErrorMessage(null),
    }),
    [canEditNow, canRedo, canUndo, enqueue, errorMessage, readOnly, workbook],
  );
}
