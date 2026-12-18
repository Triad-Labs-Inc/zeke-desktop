import { colIndexToLetters } from "@zeke/shared/studioSheets";
import { type KeyboardEvent, type RefObject, memo } from "react";
import type {
  SheetColumnFilter,
  SheetSelectionStats,
  VisibleDataRowsModel,
} from "../../lib/studioSheetsGridModel.ts";
import { Button } from "../ui/button.tsx";

const formatStatNumber = (value: number): string => {
  if (!Number.isFinite(value)) {
    return "";
  }
  const rounded = Math.round(value * 100) / 100;
  return rounded.toLocaleString(undefined, { maximumFractionDigits: 2 });
};

export interface StudioSheetsFormulaBarProps {
  readonly inputRef: RefObject<HTMLInputElement | null>;
  readonly selectionLabel: string;
  readonly value: string;
  readonly readOnly: boolean;
  readonly isMultiCellSelection: boolean;
  readonly selectionStats: SheetSelectionStats;
  readonly onFocus: () => void;
  readonly onChange: (nextValue: string) => void;
  readonly onCompositionStart: () => void;
  readonly onCompositionEnd: (nextValue: string) => void;
  readonly onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
  readonly onBlur: () => void;
}

export const StudioSheetsFormulaBar = memo(function StudioSheetsFormulaBar({
  inputRef,
  selectionLabel,
  value,
  readOnly,
  isMultiCellSelection,
  selectionStats,
  onFocus,
  onChange,
  onCompositionStart,
  onCompositionEnd,
  onKeyDown,
  onBlur,
}: StudioSheetsFormulaBarProps) {
  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-border bg-card px-2.5 py-1.5">
      <span
        data-testid="sheets-selection-ref"
        className="min-w-16 rounded-sm border border-border bg-background px-1.5 py-0.5 text-center font-mono text-[11px] font-medium text-foreground"
      >
        {selectionLabel}
      </span>
      <span aria-hidden="true" className="font-mono text-[11px] text-muted-foreground select-none">
        fx
      </span>
      <input
        ref={inputRef}
        type="text"
        aria-label="Formula bar"
        readOnly={readOnly}
        value={value}
        onFocus={onFocus}
        onChange={(e) => onChange(e.target.value)}
        onCompositionStart={onCompositionStart}
        onCompositionEnd={(e) => onCompositionEnd(e.currentTarget.value)}
        onKeyDown={onKeyDown}
        onBlur={onBlur}
        placeholder={readOnly ? "Read-only cell formula or value" : "Enter value or =formula"}
        className="h-6 min-w-0 flex-1 rounded-sm border border-input bg-background px-2 font-mono text-[12px] text-foreground outline-none focus-visible:border-ring"
      />
      {isMultiCellSelection && selectionStats.count > 0 ? (
        <span
          data-testid="sheets-selection-stats"
          className="hidden shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground sm:inline"
        >
          {selectionStats.numericCount > 0
            ? `Sum ${formatStatNumber(selectionStats.sum)} · Count ${selectionStats.count}`
            : `Count ${selectionStats.count}`}
        </span>
      ) : null}
    </div>
  );
});

export interface StudioSheetsFilterBarProps {
  readonly columnFilter: SheetColumnFilter;
  readonly filterColCount: number;
  readonly filterActive: boolean;
  readonly visibleDataRows: VisibleDataRowsModel;
  readonly onChangeColumn: (col: number) => void;
  readonly onChangeQuery: (query: string) => void;
  readonly onClearAndClose: () => void;
  readonly onClear: () => void;
}

export const StudioSheetsFilterBar = memo(function StudioSheetsFilterBar({
  columnFilter,
  filterColCount,
  filterActive,
  visibleDataRows,
  onChangeColumn,
  onChangeQuery,
  onClearAndClose,
  onClear,
}: StudioSheetsFilterBarProps) {
  return (
    <div
      data-testid="sheets-filter-bar"
      className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-muted/30 px-2.5 py-1.5 text-[11.5px]"
    >
      <span className="text-muted-foreground">Filter column</span>
      <select
        aria-label="Filter column selector"
        value={String(columnFilter.col)}
        onChange={(e) => {
          const col = Number.parseInt(e.target.value, 10);
          if (Number.isInteger(col) && col >= 1) {
            onChangeColumn(col);
          }
        }}
        className="h-6 rounded-sm border border-input bg-background px-1.5 font-mono text-[11.5px] text-foreground outline-none focus-visible:border-ring"
      >
        {Array.from({ length: filterColCount }, (_, idx) => {
          const col = idx + 1;
          return (
            <option key={col} value={String(col)}>
              Column {colIndexToLetters(col)}
            </option>
          );
        })}
      </select>
      <input
        type="text"
        aria-label="Filter column values"
        placeholder="Contains text or number…"
        value={columnFilter.query}
        onChange={(e) => onChangeQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) {
            if (e.key === "Escape") e.stopPropagation();
            return;
          }
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onClearAndClose();
          }
        }}
        className="h-6 min-w-36 flex-1 rounded-sm border border-input bg-background px-2 text-[12px] text-foreground outline-none focus-visible:border-ring"
      />
      {filterActive ? (
        <>
          <span
            data-testid="sheets-filter-count"
            className="font-mono text-[11px] tabular-nums text-muted-foreground"
          >
            {visibleDataRows.visibleCount} of {visibleDataRows.totalDataRows} rows
          </span>
          <Button
            type="button"
            variant="ghost"
            size="md"
            onClick={onClear}
            className="h-6 px-2 text-[11px]"
          >
            Clear filter
          </Button>
        </>
      ) : null}
    </div>
  );
});
