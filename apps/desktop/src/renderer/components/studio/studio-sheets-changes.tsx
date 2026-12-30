import type { DocAgentChangedSheet } from "@zeke/shared/docAgentPlaces";
import { cn } from "../../lib/utils.ts";

/**
 * What an agent changed in a Space's workbook, while someone looks at it: a
 * frame round each changed cell with what was typed there before struck
 * through beside its value, for those who may edit, and a line under the tab
 * of each sheet that changed. Only drawn; nothing here can be clicked.
 */

/** A changed cell's value, after what was typed there before. */
export function SheetCellWithEarlier({
  was,
  display,
  align,
  isPlain,
}: {
  readonly was: string;
  readonly display: string;
  readonly align: "left" | "center" | "right";
  /** The cell has no colours of its own. */
  readonly isPlain: boolean;
}) {
  return (
    <span
      className={cn(
        "flex min-w-0 gap-2",
        align === "right" ? "justify-end" : align === "center" ? "justify-center" : "",
      )}
    >
      <span className="sr-only">Before: </span>
      {/* A narrow column takes from the earlier value first. */}
      <s
        data-testid="sheet-cell-earlier"
        className={cn(
          "min-w-0 shrink-[4] truncate decoration-1",
          isPlain ? "text-muted-foreground" : "opacity-70",
        )}
      >
        {was}
      </s>
      <span className="sr-only">, now: </span>
      <span className="min-w-0 truncate">{display}</span>
    </span>
  );
}

export function SheetCellChangeFrame() {
  return (
    <span
      data-testid="sheet-cell-changed"
      className="pointer-events-none absolute inset-0 border-2 border-control-border"
    >
      <span className="sr-only">changed</span>
    </span>
  );
}

/** The line under a changed sheet's tab, and its words after the sheet's name. */
export function SheetTabChange({ change }: { readonly change: DocAgentChangedSheet | undefined }) {
  if (change === undefined) return null;
  return (
    <span
      data-testid="sheet-tab-changed"
      className="pointer-events-none absolute inset-x-2.5 bottom-0 h-0.5 rounded-[1px] bg-control-border"
    >
      <span className="sr-only">, {change.kind ?? "changed"}</span>
    </span>
  );
}
