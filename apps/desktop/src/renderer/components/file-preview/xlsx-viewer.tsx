import { AlertTriangleIcon, CheckIcon, CopyIcon, LoaderCircleIcon, Table2Icon } from "lucide-react";
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { OfficeParseError } from "../../../office/ooxmlZip.ts";
import {
  type ParsedXlsxCell,
  type ParsedXlsxWorkbook,
  xlsxColIndexToLetters,
} from "../../../office/parseXlsx.ts";
import { copyToClipboard } from "../../lib/clipboard.ts";
import { officeWork } from "../../lib/office/officeClient.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";

const defaultColWidthPx = 112;
const rowHeaderWidthPx = 48;
const rowHeightPx = 28;
const overscanRows = 12;

/**
 * Read-only virtualized spreadsheet viewer (`.xlsx`).
 * Parses workbooks strictly off the main UI thread inside the network-blocked
 * `blob:` Web Worker (`officeWork.parseXlsx`), rendering multiple sheet tabs,
 * frozen headers, formatted cached values, explicit uncached-formula badges,
 * OOXML fidelity disclosures, cell selection & copy, and a read-only formula bar.
 */
export function XlsxViewer({
  bytes,
  zoom,
  busy = false,
  onOpenExternal,
  onEditAsSheet,
}: {
  readonly bytes: Uint8Array;
  readonly zoom: number;
  readonly busy?: boolean;
  readonly onOpenExternal?: (() => Promise<void>) | undefined;
  readonly onEditAsSheet?: (() => Promise<void>) | undefined;
}) {
  const [state, setState] = useState<
    | { readonly status: "loading" }
    | { readonly status: "ready"; readonly workbook: ParsedXlsxWorkbook }
    | { readonly status: "error"; readonly message: string }
  >({ status: "loading" });
  const [sheetIndex, setSheetIndex] = useState(0);
  const [selectedCell, setSelectedCell] = useState<{ readonly row: number; readonly col: number }>({
    row: 0,
    col: 0,
  });
  const [copied, setCopied] = useState(false);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(480);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    officeWork
      .parseXlsx(bytes)
      .then((workbook) => {
        if (!cancelled) {
          setState({ status: "ready", workbook });
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          const message =
            error instanceof OfficeParseError
              ? error.message
              : "This spreadsheet could not be previewed.";
          setState({ status: "error", message });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [bytes]);

  const isReady = state.status === "ready";
  useEffect(() => {
    const el = scrollerRef.current;
    if (!isReady || el === null) {
      return undefined;
    }
    const updateHeight = () => {
      if (el.clientHeight > 0) {
        setViewportHeight(el.clientHeight);
      }
    };
    updateHeight();
    if (typeof ResizeObserver === "undefined") {
      return undefined;
    }
    const observer = new ResizeObserver(updateHeight);
    observer.observe(el);
    return () => observer.disconnect();
  }, [isReady]);

  const activeSheet =
    state.status === "ready"
      ? (state.workbook.sheets[sheetIndex] ?? state.workbook.sheets[0])
      : undefined;

  const cellMap = useMemo(() => {
    const map = new Map<string, ParsedXlsxCell>();
    if (activeSheet === undefined) {
      return map;
    }
    for (const cell of activeSheet.cells) {
      map.set(`${cell.row}:${cell.col}`, cell);
    }
    return map;
  }, [activeSheet]);

  const activeCell = cellMap.get(`${selectedCell.row}:${selectedCell.col}`);
  const activeCellRef = `${xlsxColIndexToLetters(selectedCell.col)}${selectedCell.row + 1}`;
  const formulaBarValue = activeCell?.formula ?? activeCell?.display ?? "";

  const copySelectedValue = useCallback(() => {
    const textToCopy =
      activeCell !== undefined && activeCell.display.length > 0
        ? activeCell.display
        : (activeCell?.formula ?? "");
    if (textToCopy.length === 0) {
      return;
    }
    void copyToClipboard(textToCopy, "Could not copy spreadsheet cell.").then((ok) => {
      if (ok) {
        setCopied(true);
        if (copiedTimerRef.current !== null) {
          clearTimeout(copiedTimerRef.current);
        }
        copiedTimerRef.current = setTimeout(() => {
          copiedTimerRef.current = null;
          setCopied(false);
        }, 1200);
      }
    });
  }, [activeCell]);

  const scrollCellIntoView = useCallback(
    (nextRow: number, nextCol: number) => {
      const el = scrollerRef.current;
      if (el === null || activeSheet === undefined) {
        return;
      }
      const displayRows = Math.max(activeSheet.rowCount, 1);
      const displayCols = Math.max(activeSheet.colCount, 1);
      const sheetFrozenRows = Math.min(activeSheet.frozenRows, displayRows);
      const sheetFrozenCols = Math.min(activeSheet.frozenCols, displayCols);
      const rowH = Math.max(22, Math.round(rowHeightPx * zoom));

      if (nextRow >= sheetFrozenRows && el.clientHeight > 0) {
        const frozenTopPx = rowH * (1 + sheetFrozenRows);
        const visibleScrollHeight = Math.max(rowH, el.clientHeight - frozenTopPx);
        const cellTop = (nextRow - sheetFrozenRows) * rowH;
        const cellBottom = cellTop + rowH;
        if (cellTop < el.scrollTop) {
          el.scrollTop = cellTop;
          setScrollTop(cellTop);
        } else if (cellBottom > el.scrollTop + visibleScrollHeight) {
          const targetTop = cellBottom - visibleScrollHeight;
          el.scrollTop = targetTop;
          setScrollTop(targetTop);
        }
      }

      if (nextCol >= sheetFrozenCols && el.clientWidth > 0) {
        let frozenLeftPx = rowHeaderWidthPx;
        for (let c = 0; c < sheetFrozenCols; c += 1) {
          frozenLeftPx += Math.round((activeSheet.colWidths[c] ?? defaultColWidthPx) * zoom);
        }
        let cellLeft = frozenLeftPx;
        for (let c = sheetFrozenCols; c < nextCol; c += 1) {
          cellLeft += Math.round((activeSheet.colWidths[c] ?? defaultColWidthPx) * zoom);
        }
        const cellWidth = Math.round((activeSheet.colWidths[nextCol] ?? defaultColWidthPx) * zoom);
        const relLeft = cellLeft - frozenLeftPx;
        const relRight = relLeft + cellWidth;
        const visibleScrollWidth = Math.max(cellWidth, el.clientWidth - frozenLeftPx);
        if (relLeft < el.scrollLeft) {
          el.scrollLeft = relLeft;
        } else if (relRight > el.scrollLeft + visibleScrollWidth) {
          el.scrollLeft = relRight - visibleScrollWidth;
        }
      }
    },
    [activeSheet, zoom],
  );

  const handleGridKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (activeSheet === undefined) {
      return;
    }
    const maxRow = Math.max(0, activeSheet.rowCount - 1);
    const maxCol = Math.max(0, activeSheet.colCount - 1);
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "c") {
      event.preventDefault();
      copySelectedValue();
      return;
    }
    let nextRow = selectedCell.row;
    let nextCol = selectedCell.col;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      nextRow = Math.min(maxRow, selectedCell.row + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      nextRow = Math.max(0, selectedCell.row - 1);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      nextCol = Math.min(maxCol, selectedCell.col + 1);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      nextCol = Math.max(0, selectedCell.col - 1);
    } else {
      return;
    }
    setSelectedCell({ row: nextRow, col: nextCol });
    scrollCellIntoView(nextRow, nextCol);
  };

  if (state.status === "loading") {
    return (
      <div className="flex flex-1 items-center justify-center p-8 text-[13px]/5 text-muted-foreground">
        <LoaderCircleIcon aria-hidden="true" className="mr-2 size-4 animate-spin" />
        Loading spreadsheet…
      </div>
    );
  }

  if (state.status === "error" || activeSheet === undefined) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
        <p className="max-w-sm text-[13px]/5 text-muted-foreground">
          {state.status === "error" ? state.message : "No worksheets found."}
        </p>
        {onOpenExternal !== undefined ? (
          <Button
            type="button"
            variant="outline"
            size="md"
            onClick={() => {
              void onOpenExternal();
            }}
          >
            Open in app
          </Button>
        ) : null}
      </div>
    );
  }

  const displayRowCount = Math.max(activeSheet.rowCount, 1);
  const displayColCount = Math.max(activeSheet.colCount, 1);
  const frozenRows = Math.min(activeSheet.frozenRows, displayRowCount);
  const frozenCols = Math.min(activeSheet.frozenCols, displayColsSafe(displayColCount));
  const scaledRowHeight = Math.max(22, Math.round(rowHeightPx * zoom));

  const colOffsets: Array<number> = [];
  let runningLeft = rowHeaderWidthPx;
  for (let c = 0; c < displayColCount; c += 1) {
    colOffsets.push(runningLeft);
    const width = Math.round((activeSheet.colWidths[c] ?? defaultColWidthPx) * zoom);
    runningLeft += width;
  }

  const scrollableRowCount = Math.max(0, displayRowCount - frozenRows);
  const firstVisibleOffset = Math.min(
    scrollableRowCount,
    Math.max(0, Math.floor(scrollTop / scaledRowHeight) - overscanRows),
  );
  const visibleWindowCount = Math.ceil(viewportHeight / scaledRowHeight) + overscanRows * 2;
  const startScrollRow = frozenRows + firstVisibleOffset;
  const endScrollRow = Math.min(displayRowCount, startScrollRow + visibleWindowCount);
  const topSpacerHeight = firstVisibleOffset * scaledRowHeight;
  const bottomSpacerHeight = Math.max(
    0,
    (scrollableRowCount - (endScrollRow - frozenRows)) * scaledRowHeight,
  );

  const renderRow = (rowIdx: number, isFrozenRow: boolean) => {
    const stickyTop = isFrozenRow ? scaledRowHeight * (rowIdx + 1) : undefined;
    return (
      <tr key={rowIdx} style={{ height: `${scaledRowHeight}px` }}>
        <th
          scope="row"
          className={cn(
            "sticky left-0 border-r border-b border-border bg-muted/60 px-2 text-right font-mono text-[11px] font-normal text-muted-foreground select-none",
            isFrozenRow ? "z-30" : "z-10",
          )}
          style={{
            width: `${rowHeaderWidthPx}px`,
            minWidth: `${rowHeaderWidthPx}px`,
            ...(stickyTop !== undefined ? { top: `${stickyTop}px` } : {}),
          }}
        >
          {rowIdx + 1}
        </th>
        {Array.from({ length: displayColCount }, (_unused, colIdx) => {
          const cell = cellMap.get(`${rowIdx}:${colIdx}`);
          const isSelected = selectedCell.row === rowIdx && selectedCell.col === colIdx;
          const isFrozenCol = colIdx < frozenCols;
          const isUncached = cell?.uncachedFormula === true;
          const width = Math.round((activeSheet.colWidths[colIdx] ?? defaultColWidthPx) * zoom);
          const cellTitle = isUncached
            ? `Uncached formula value (${cell?.formula ?? "formula"}) — edit as Studio Sheet to recalculate`
            : cell?.formula
              ? `${cell.display} (${cell.formula})`
              : cell?.display;
          return (
            <td
              key={colIdx}
              role="gridcell"
              aria-selected={isSelected}
              data-uncached-formula={isUncached ? "true" : undefined}
              onClick={() => setSelectedCell({ row: rowIdx, col: colIdx })}
              title={cellTitle}
              className={cn(
                "cursor-default truncate border-r border-b border-border/70 px-2 text-[12px]/5 select-text",
                cell?.align === "right"
                  ? "text-right tabular-nums"
                  : cell?.align === "center"
                    ? "text-center"
                    : "text-left",
                isUncached
                  ? "bg-amber-500/10 text-amber-800 dark:text-amber-300"
                  : isFrozenRow
                    ? "bg-muted/40 font-medium"
                    : "bg-background",
                isFrozenCol && !isFrozenRow && !isUncached ? "bg-card" : "",
                isFrozenRow && isFrozenCol
                  ? "sticky z-30"
                  : isFrozenRow
                    ? "sticky z-20"
                    : isFrozenCol
                      ? "sticky z-10"
                      : "",
                isSelected ? "ring-2 ring-inset ring-ring" : "",
              )}
              style={{
                width: `${width}px`,
                minWidth: `${width}px`,
                maxWidth: `${width}px`,
                ...(stickyTop !== undefined ? { top: `${stickyTop}px` } : {}),
                ...(isFrozenCol ? { left: `${colOffsets[colIdx]}px` } : {}),
              }}
            >
              {isUncached ? (
                <span
                  data-testid="xlsx-uncached-cell"
                  className="inline-flex items-center gap-1 font-mono text-[11px]"
                >
                  Uncached
                </span>
              ) : (
                (cell?.display ?? "")
              )}
            </td>
          );
        })}
      </tr>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background">
      {/* Read-only formula bar */}
      <div
        aria-label="Formula bar"
        className="flex items-center gap-2 border-b border-border bg-card px-3 py-1.5 text-[12px]/4"
      >
        <span className="min-w-[44px] rounded border border-border bg-muted/40 px-1.5 py-0.5 text-center font-mono text-[11px] font-medium text-foreground">
          {activeCellRef}
        </span>
        <span className="font-mono text-[11px] text-muted-foreground select-none">fx</span>
        <input
          type="text"
          readOnly
          aria-label="Selected cell formula or value"
          value={formulaBarValue}
          className="min-w-0 flex-1 bg-transparent font-mono text-[12px]/4 text-foreground outline-none"
        />
        {activeCell?.uncachedFormula === true ? (
          <span
            data-testid="xlsx-selected-uncached-badge"
            className="shrink-0 rounded-sm bg-amber-500/15 px-1.5 py-0.5 text-[10.5px] font-medium text-amber-800 dark:text-amber-300"
          >
            Uncached formula
          </span>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          size="md"
          disabled={
            activeCell === undefined ||
            (activeCell.display.length === 0 && (activeCell.formula?.length ?? 0) === 0)
          }
          onClick={copySelectedValue}
          aria-label="Copy cell value"
          className="h-6 gap-1 px-2 text-[11px]"
        >
          {copied ? (
            <>
              <CheckIcon aria-hidden="true" className="size-3" />
              Copied
            </>
          ) : (
            <>
              <CopyIcon aria-hidden="true" className="size-3" />
              Copy
            </>
          )}
        </Button>
      </div>

      {/* Explicit OOXML fidelity & uncached-formula disclosures */}
      {state.workbook.warnings.length > 0 ? (
        <div
          role="status"
          data-testid="xlsx-fidelity-banner"
          className="flex shrink-0 flex-col gap-1.5 border-b border-border bg-amber-500/10 px-3 py-2 text-[12px]/4 text-foreground"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="flex min-w-0 items-start gap-2">
              <AlertTriangleIcon
                aria-hidden="true"
                className="mt-0.5 size-3.5 shrink-0 text-amber-600"
              />
              <ul className="min-w-0 space-y-0.5 text-[11.5px]/4 text-foreground">
                {state.workbook.warnings.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            </div>
            {onEditAsSheet !== undefined ? (
              <Button
                type="button"
                variant="outline"
                size="md"
                disabled={busy}
                onClick={() => {
                  void onEditAsSheet();
                }}
                className="h-6 shrink-0 gap-1 px-2 text-[11px] [&_svg]:size-3"
              >
                <Table2Icon aria-hidden="true" />
                Edit as Studio Sheet
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {state.workbook.truncated || activeSheet.truncated ? (
        <div className="border-b border-border bg-muted/40 px-3 py-1.5 text-[12px]/4 text-muted-foreground">
          Large workbook truncated for inline preview. Use Open in app to inspect every cell.
        </div>
      ) : null}

      {/* Virtualized spreadsheet grid */}
      <div
        ref={scrollerRef}
        role="grid"
        tabIndex={0}
        aria-label={`Spreadsheet ${activeSheet.name}`}
        onKeyDown={handleGridKeyDown}
        onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
        className="min-h-0 flex-1 overflow-auto outline-none"
      >
        <table className="border-collapse" style={{ tableLayout: "fixed" }}>
          <thead>
            <tr style={{ height: `${scaledRowHeight}px` }}>
              <th
                className="sticky top-0 left-0 z-40 border-r border-b border-border bg-muted/80"
                style={{ width: `${rowHeaderWidthPx}px`, minWidth: `${rowHeaderWidthPx}px` }}
              />
              {Array.from({ length: displayColCount }, (_unused, colIdx) => {
                const isFrozenCol = colIdx < frozenCols;
                const width = Math.round(
                  (activeSheet.colWidths[colIdx] ?? defaultColWidthPx) * zoom,
                );
                return (
                  <th
                    key={colIdx}
                    scope="col"
                    className={cn(
                      "sticky top-0 border-r border-b border-border bg-muted/80 px-2 text-center font-mono text-[11px] font-medium text-muted-foreground select-none",
                      isFrozenCol ? "z-30" : "z-20",
                    )}
                    style={{
                      width: `${width}px`,
                      minWidth: `${width}px`,
                      maxWidth: `${width}px`,
                      ...(isFrozenCol ? { left: `${colOffsets[colIdx]}px` } : {}),
                    }}
                  >
                    {xlsxColIndexToLetters(colIdx)}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {Array.from({ length: frozenRows }, (_unused, idx) => renderRow(idx, true))}
            {topSpacerHeight > 0 ? (
              <tr aria-hidden="true" style={{ height: `${topSpacerHeight}px` }}>
                <td colSpan={displayColCount + 1} />
              </tr>
            ) : null}
            {Array.from({ length: Math.max(0, endScrollRow - startScrollRow) }, (_unused, offset) =>
              renderRow(startScrollRow + offset, false),
            )}
            {bottomSpacerHeight > 0 ? (
              <tr aria-hidden="true" style={{ height: `${bottomSpacerHeight}px` }}>
                <td colSpan={displayColCount + 1} />
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>

      {/* Sheet tabs */}
      <div
        role="tablist"
        aria-label="Worksheets"
        className="flex items-center gap-1 overflow-x-auto border-t border-border bg-card px-2 py-1.5"
      >
        {state.workbook.sheets.map((sheet, idx) => {
          const active = idx === sheetIndex;
          return (
            <button
              key={`${sheet.name}-${idx}`}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => {
                setSheetIndex(idx);
                setSelectedCell({ row: 0, col: 0 });
                setScrollTop(0);
                if (scrollerRef.current !== null) {
                  scrollerRef.current.scrollTop = 0;
                  scrollerRef.current.scrollLeft = 0;
                }
              }}
              className={cn(
                "shrink-0 rounded-md px-2.5 py-1 text-[12px]/4 font-medium transition-colors",
                active
                  ? "bg-muted text-foreground"
                  : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
              )}
            >
              {sheet.name}
            </button>
          );
        })}
      </div>
    </div>
  );
}

const displayColsSafe = (colCount: number): number => Math.max(1, colCount);
