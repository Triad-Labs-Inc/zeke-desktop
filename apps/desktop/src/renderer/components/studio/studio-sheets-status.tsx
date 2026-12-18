import { memo } from "react";
import type { SheetSelectionStats } from "../../lib/studioSheetsGridModel.ts";

/** A sum as the status bar reads it: at most two decimal places, grouped. */
export const formatSelectionSum = (value: number): string => {
  if (!Number.isFinite(value)) {
    return "";
  }
  const rounded = Math.round(value * 100) / 100;
  return rounded.toLocaleString(undefined, { maximumFractionDigits: 2 });
};

/**
 * The status bar's Sum of the selection's numbers (board D23), at the
 * right of the sheet tabs; nothing while the selection holds no number.
 */
export const StudioSheetsSelectionSum = memo(function StudioSheetsSelectionSum({
  stats,
}: {
  stats: SheetSelectionStats;
}) {
  if (stats.numericCount === 0) {
    return null;
  }
  return (
    <span
      data-testid="sheets-selection-stats"
      aria-live="polite"
      className="shrink-0 px-3 text-[13px]/[18px] whitespace-nowrap text-muted-foreground tabular-nums"
    >
      Sum {formatSelectionSum(stats.sum)}
    </span>
  );
});
