import type { StudioSheetDefinition } from "@zeke/shared/studioSheets";
import { type PointerEvent, useCallback, useEffect, useRef, useState } from "react";
import { clampColumnWidthPx, getColumnWidthPx } from "./studioSheetsGridModel.ts";

const noOverrides: Readonly<Record<number, number>> = {};

/**
 * Dragging a column's edge in the Sheets grid: the width follows the
 * pointer as an override, then `onCommit` saves it, and the override goes
 * once the saved width shows (or at once when the drag is cancelled or
 * changed nothing). Overrides belong to the sheet they were made on, so
 * another sheet opens without them. A drag still under way stops when the
 * grid unmounts.
 */
export function useSheetColumnResize(input: {
  readonly activeSheet: StudioSheetDefinition | undefined;
  readonly readOnly: boolean;
  readonly onCommit: (col: number, width: number) => Promise<unknown>;
}) {
  const { activeSheet, readOnly, onCommit } = input;
  const sheetId = activeSheet?.sheetId;
  const [overrides, setOverrides] = useState<{
    readonly sheetId: string | undefined;
    readonly widths: Readonly<Record<number, number>>;
  }>({ sheetId, widths: noOverrides });
  const colWidthOverrides = overrides.sheetId === sheetId ? overrides.widths : noOverrides;
  const setColWidthOverrides = useCallback(
    (next: (prev: Readonly<Record<number, number>>) => Readonly<Record<number, number>>) =>
      setOverrides((prev) => ({
        sheetId,
        widths: next(prev.sheetId === sheetId ? prev.widths : noOverrides),
      })),
    [sheetId],
  );
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  useEffect(
    () => () => {
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
    },
    [],
  );

  const startColumnResize = useCallback(
    (event: PointerEvent<HTMLDivElement>, col: number) => {
      if (readOnly || activeSheet === undefined) return;
      event.preventDefault();
      event.stopPropagation();
      resizeCleanupRef.current?.();
      const startX = event.clientX;
      const startWidth = colWidthOverrides[col] ?? getColumnWidthPx(activeSheet, col);
      let latestWidth = startWidth;
      let active = true;
      const clearOverride = () =>
        setColWidthOverrides((prev) => {
          if (prev[col] !== latestWidth) return prev;
          const next = { ...prev };
          delete next[col];
          return next;
        });
      const onMove = (moveEvent: globalThis.PointerEvent) => {
        if (!active) return;
        latestWidth = clampColumnWidthPx(startWidth + (moveEvent.clientX - startX));
        setColWidthOverrides((prev) => ({ ...prev, [col]: latestWidth }));
      };
      const detach = () => {
        active = false;
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        if (resizeCleanupRef.current === detach) resizeCleanupRef.current = null;
      };
      const onCancel = () => {
        detach();
        clearOverride();
      };
      const onUp = () => {
        detach();
        if (latestWidth !== startWidth) {
          void onCommit(col, latestWidth).finally(clearOverride);
        } else clearOverride();
      };
      resizeCleanupRef.current = detach;
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
    },
    [activeSheet, colWidthOverrides, onCommit, readOnly, setColWidthOverrides],
  );

  return { colWidthOverrides, startColumnResize };
}
