import {
  colIndexToLetters,
  formatA1Ref,
  type StudioSheetDefinition,
} from "@zeke/shared/studioSheets";
import {
  type ClipboardEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type RefObject,
  memo,
} from "react";
import {
  getCellDisplayText,
  getColumnWidthPx,
  isCellInRange,
  isNumericCell,
  rowAtVisibleIndex,
  sheetRowHeaderWidthPx,
  sheetRowHeightPx,
  type NormalizedSheetRange,
  type SheetColumnWindow,
  type SheetCoord,
  type SheetGridDimensions,
  type VisibleDataRowsModel,
} from "../../lib/studioSheetsGridModel.ts";
import {
  cellPresenceOf,
  columnPresenceOf,
  type SheetCollaborator,
} from "../../lib/sheetsPresence.ts";
import type { SheetGridCommentMarks } from "../../lib/sheetComments.ts";
import { cn } from "../../lib/utils.ts";
import {
  columnPresenceClassName,
  columnPresenceStyle,
  SheetCellPresence,
  SheetCellTyping,
} from "./studio-sheets-presence.tsx";
import { SheetCellChangeFrame, SheetCellWithEarlier } from "./studio-sheets-changes.tsx";
import { SheetCellCommentMarks } from "./studio-sheets-comments.tsx";

const overscanRows = 10;

export const emptyVisibleDataRows: VisibleDataRowsModel = {
  filtered: false,
  frozenRows: 0,
  totalDataRows: 0,
  visibleCount: 0,
  matchedRows: null,
};

export const emptyColumnWindow: SheetColumnWindow = {
  frozenOffsets: {},
  startScrollCol: 1,
  endScrollCol: 0,
  leftSpacerWidth: 0,
  rightSpacerWidth: 0,
  totalWidth: sheetRowHeaderWidthPx,
};

export const buildVisibleRowIndex = (
  frozenRows: number,
  visibleDataRows: VisibleDataRowsModel,
): {
  readonly visibleRowOrder: ReadonlyArray<number> | undefined;
  readonly visibleRowSet: ReadonlySet<number> | undefined;
} => {
  if (!visibleDataRows.filtered) {
    return { visibleRowOrder: undefined, visibleRowSet: undefined };
  }
  const order: Array<number> = [];
  for (let r = 1; r <= frozenRows; r += 1) {
    order.push(r);
  }
  if (visibleDataRows.matchedRows !== null) {
    for (const r of visibleDataRows.matchedRows) {
      order.push(r);
    }
  }
  return { visibleRowOrder: order, visibleRowSet: new Set(order) };
};

export const computeScrollOffsetsForCell = (args: {
  readonly sheet: StudioSheetDefinition;
  readonly targetRow: number;
  readonly targetCol: number;
  readonly frozenRows: number;
  readonly frozenCols: number;
  readonly visibleDataRows: VisibleDataRowsModel;
  readonly colWidthOverrides: Readonly<Record<number, number>>;
  readonly scrollTop: number;
  readonly scrollLeft: number;
  readonly viewportHeight: number;
  readonly viewportWidth: number;
}): { readonly nextScrollTop: number | null; readonly nextScrollLeft: number | null } => {
  const {
    sheet,
    targetRow,
    targetCol,
    frozenRows,
    frozenCols,
    visibleDataRows,
    colWidthOverrides,
    scrollTop,
    scrollLeft,
    viewportHeight,
    viewportWidth,
  } = args;

  let nextScrollTop: number | null = null;
  if (targetRow > frozenRows) {
    const dataIdx = visibleDataRows.filtered
      ? (visibleDataRows.matchedRows?.indexOf(targetRow) ?? -1)
      : targetRow - frozenRows - 1;
    if (dataIdx >= 0) {
      const rowTop = dataIdx * sheetRowHeightPx;
      const rowBottom = rowTop + sheetRowHeightPx;
      const visibleHeight = Math.max(
        sheetRowHeightPx,
        viewportHeight - (frozenRows + 1) * sheetRowHeightPx,
      );
      if (rowTop < scrollTop) {
        nextScrollTop = rowTop;
      } else if (rowBottom > scrollTop + visibleHeight) {
        nextScrollTop = Math.max(0, rowBottom - visibleHeight);
      }
    }
  }

  let nextScrollLeft: number | null = null;
  if (targetCol > frozenCols) {
    const widthOf = (col: number) => colWidthOverrides[col] ?? getColumnWidthPx(sheet, col);
    let frozenWidth = sheetRowHeaderWidthPx;
    for (let c = 1; c <= frozenCols; c += 1) {
      frozenWidth += widthOf(c);
    }
    let colLeft = 0;
    for (let c = frozenCols + 1; c < targetCol; c += 1) {
      colLeft += widthOf(c);
    }
    const colWidth = widthOf(targetCol);
    const colRight = colLeft + colWidth;
    const visibleWidth = Math.max(colWidth, viewportWidth - frozenWidth);
    if (colLeft < scrollLeft) {
      nextScrollLeft = colLeft;
    } else if (colRight > scrollLeft + visibleWidth) {
      nextScrollLeft = Math.max(0, colRight - visibleWidth);
    }
  }

  return { nextScrollTop, nextScrollLeft };
};

export interface ActiveCellEditView {
  readonly sheetId: string;
  readonly row: number;
  readonly col: number;
  readonly draft: string;
  readonly source: "cell" | "formula-bar";
}

export interface StudioSheetsGridTableProps {
  readonly scrollerRef: RefObject<HTMLDivElement | null>;
  readonly cellEditorRef: RefObject<HTMLInputElement | null>;
  readonly activeSheet: StudioSheetDefinition;
  readonly readOnly: boolean;
  readonly dimensions: SheetGridDimensions;
  readonly frozenRows: number;
  readonly frozenCols: number;
  readonly visibleDataRows: VisibleDataRowsModel;
  readonly colWindow: SheetColumnWindow;
  readonly colWidthOverrides: Readonly<Record<number, number>>;
  readonly scrollTop: number;
  readonly viewportHeight: number;
  readonly activeCoord: SheetCoord;
  readonly normSelection: NormalizedSheetRange;
  readonly editing: ActiveCellEditView | null;
  readonly onScroll: (scrollTop: number, scrollLeft: number) => void;
  readonly onGridKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  readonly onGridCopy: (event: ClipboardEvent<HTMLDivElement>) => void;
  readonly onGridCut: (event: ClipboardEvent<HTMLDivElement>) => void;
  readonly onGridPaste: (event: ClipboardEvent<HTMLDivElement>) => void;
  readonly onSelectAll: () => void;
  readonly onSelectColumn: (col: number, shiftKey: boolean) => void;
  readonly onSelectRow: (sheetRow: number, shiftKey: boolean) => void;
  readonly onStartColumnResize: (event: PointerEvent<HTMLDivElement>, col: number) => void;
  readonly onCellPointerDown: (
    event: PointerEvent<HTMLTableCellElement>,
    sheetRow: number,
    col: number,
    isEditingThis: boolean,
  ) => void;
  readonly onCellPointerEnter: (sheetRow: number, col: number) => void;
  readonly onCellDoubleClick: (sheetRow: number, col: number) => void;
  readonly onCellEditorChange: (nextDraft: string) => void;
  readonly onCellEditorCompositionStart: () => void;
  readonly onCellEditorCompositionEnd: (nextDraft: string) => void;
  readonly onCellEditorKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
  readonly onCellEditorBlur: () => void;
  /** Other people on this sheet (board D23): their frames, name tags and typed values. */
  readonly collaborators?: ReadonlyArray<SheetCollaborator> | undefined;
  /** A Space workbook's comments (board D26): corners and the open thread's cells. */
  readonly commentMarks?: SheetGridCommentMarks | null | undefined;
  readonly onSelectComment?: ((commentId: string) => void) | undefined;
  /** The cells an agent changed on this sheet, by address, with what was typed there before (`docAgentPlaces.ts`). */
  readonly changedCells?: ReadonlyMap<string, string | null> | undefined;
  /** A cell's right-click menu; the platform's own when left out. */
  readonly onCellContextMenu?:
    ((event: MouseEvent<HTMLTableCellElement>, sheetRow: number, col: number) => void) | undefined;
}

const noCollaborators: ReadonlyArray<SheetCollaborator> = [];

export const StudioSheetsGridTable = memo(function StudioSheetsGridTable({
  scrollerRef,
  cellEditorRef,
  activeSheet,
  readOnly,
  dimensions,
  frozenRows,
  frozenCols,
  visibleDataRows,
  colWindow,
  colWidthOverrides,
  scrollTop,
  viewportHeight,
  activeCoord,
  normSelection,
  editing,
  onScroll,
  onGridKeyDown,
  onGridCopy,
  onGridCut,
  onGridPaste,
  onSelectAll,
  onSelectColumn,
  onSelectRow,
  onStartColumnResize,
  onCellPointerDown,
  onCellPointerEnter,
  onCellDoubleClick,
  onCellEditorChange,
  onCellEditorCompositionStart,
  onCellEditorCompositionEnd,
  onCellEditorKeyDown,
  onCellEditorBlur,
  collaborators = noCollaborators,
  commentMarks,
  onSelectComment,
  changedCells,
  onCellContextMenu,
}: StudioSheetsGridTableProps) {
  const visibleDataAreaHeight = Math.max(
    sheetRowHeightPx,
    viewportHeight - (frozenRows + 1) * sheetRowHeightPx,
  );
  const firstVisibleDataIdx = Math.min(
    visibleDataRows.visibleCount,
    Math.max(0, Math.floor(scrollTop / sheetRowHeightPx) - overscanRows),
  );
  const lastVisibleDataIdx = Math.min(
    visibleDataRows.visibleCount,
    Math.ceil((scrollTop + visibleDataAreaHeight) / sheetRowHeightPx) + overscanRows,
  );
  const topSpacerHeight = firstVisibleDataIdx * sheetRowHeightPx;
  const bottomSpacerHeight = Math.max(
    0,
    (visibleDataRows.visibleCount - lastVisibleDataIdx) * sheetRowHeightPx,
  );

  const frozenColIndices: Array<number> = [];
  for (let c = 1; c <= frozenCols; c += 1) {
    frozenColIndices.push(c);
  }
  const scrollColIndices: Array<number> = [];
  for (let c = colWindow.startScrollCol; c <= colWindow.endScrollCol; c += 1) {
    scrollColIndices.push(c);
  }
  const hasLeftSpacer = colWindow.leftSpacerWidth > 0;
  const hasRightSpacer = colWindow.rightSpacerWidth > 0;
  const totalTableColSpan =
    1 +
    frozenColIndices.length +
    (hasLeftSpacer ? 1 : 0) +
    scrollColIndices.length +
    (hasRightSpacer ? 1 : 0);

  const renderCell = (
    sheetRow: number,
    col: number,
    isFrozenRow: boolean,
    isFrozenCol: boolean,
  ) => {
    const ref = formatA1Ref(sheetRow, col);
    const cell = activeSheet.cells[ref];
    const isActive = activeCoord.row === sheetRow && activeCoord.col === col;
    const isInSel = isCellInRange(sheetRow, col, normSelection);
    const isEditingThis =
      editing !== null &&
      editing.source === "cell" &&
      editing.sheetId === activeSheet.sheetId &&
      editing.row === sheetRow &&
      editing.col === col;
    const width = colWidthOverrides[col] ?? getColumnWidthPx(activeSheet, col);
    const display = getCellDisplayText(cell);
    const numeric = isNumericCell(cell);
    const hasError = cell?.error !== undefined && cell.error !== null && cell.error.length > 0;
    const align = cell?.style?.align ?? (numeric ? "right" : "left");
    const marks = cellPresenceOf(collaborators, sheetRow, col);
    const typing = marks.find((mark) => mark.typing !== null)?.typing ?? null;
    const tagged = marks.some((mark) => mark.tag);
    const was = changedCells?.get(ref);

    return (
      <td
        key={col}
        role="gridcell"
        aria-selected={isInSel}
        data-cell-ref={ref}
        data-row={sheetRow}
        data-col={col}
        data-frozen-row={isFrozenRow ? "true" : undefined}
        data-frozen-col={isFrozenCol ? "true" : undefined}
        onPointerDown={(event) => onCellPointerDown(event, sheetRow, col, isEditingThis)}
        onPointerEnter={() => onCellPointerEnter(sheetRow, col)}
        onDoubleClick={() => onCellDoubleClick(sheetRow, col)}
        onContextMenu={
          onCellContextMenu === undefined
            ? undefined
            : (event) => onCellContextMenu(event, sheetRow, col)
        }
        className={cn(
          "relative overflow-hidden border-r border-b border-border/70 px-1.5 text-xs select-none",
          isFrozenRow && isFrozenCol
            ? "sticky z-20 bg-background"
            : isFrozenRow
              ? "sticky z-10 bg-background"
              : isFrozenCol
                ? "sticky z-10 bg-background"
                : "bg-background",
          isInSel && !isActive && "bg-ring/10",
          isActive && "ring-2 ring-ring ring-inset",
          hasError && "text-destructive",
          cell?.style?.bold && "font-semibold",
          cell?.style?.italic && "italic",
          align === "right" ? "text-right" : align === "center" ? "text-center" : "text-left",
          numeric && "tabular-nums",
          // A name tag reaches past the cell, over the next one.
          tagged && "overflow-visible",
          tagged && !isFrozenRow && !isFrozenCol && "z-[5]",
        )}
        style={{
          width: `${width}px`,
          minWidth: `${width}px`,
          maxWidth: `${width}px`,
          height: `${sheetRowHeightPx}px`,
          ...(isFrozenRow ? { top: `${sheetRow * sheetRowHeightPx}px` } : {}),
          ...(isFrozenCol && colWindow.frozenOffsets[col] !== undefined
            ? { left: `${colWindow.frozenOffsets[col]}px` }
            : {}),
          ...(cell?.style?.bgColor !== undefined && !isInSel
            ? { backgroundColor: cell.style.bgColor }
            : {}),
          ...(cell?.style?.textColor !== undefined && !hasError
            ? { color: cell.style.textColor }
            : {}),
        }}
      >
        {isEditingThis ? (
          <input
            ref={cellEditorRef}
            type="text"
            data-testid="sheet-cell-editor"
            aria-label={`Edit cell ${ref}`}
            value={editing.draft}
            onChange={(e) => onCellEditorChange(e.target.value)}
            onCompositionStart={onCellEditorCompositionStart}
            onCompositionEnd={(e) => onCellEditorCompositionEnd(e.currentTarget.value)}
            onKeyDown={onCellEditorKeyDown}
            onBlur={onCellEditorBlur}
            className="h-full w-full bg-background font-mono text-xs text-foreground outline-none"
          />
        ) : typing !== null ? (
          <SheetCellTyping value={typing} />
        ) : typeof was === "string" && was !== "" ? (
          <SheetCellWithEarlier
            was={was}
            display={display}
            align={align}
            isPlain={cell?.style?.bgColor === undefined && cell?.style?.textColor === undefined}
          />
        ) : (
          <span className="block truncate">{display}</span>
        )}
        {was === undefined ? null : <SheetCellChangeFrame />}
        {marks.length > 0 ? <SheetCellPresence marks={marks} /> : null}
        {commentMarks === null ||
        commentMarks === undefined ||
        onSelectComment === undefined ? null : (
          <SheetCellCommentMarks
            row={sheetRow}
            col={col}
            cellRef={ref}
            marks={commentMarks}
            onSelectComment={onSelectComment}
          />
        )}
      </td>
    );
  };

  const renderRow = (sheetRow: number, isFrozenRow: boolean) => {
    const rowSelected =
      sheetRow >= normSelection.startRow &&
      sheetRow <= normSelection.endRow &&
      normSelection.startCol === 1 &&
      normSelection.endCol >= Math.max(1, dimensions.maxPopulatedCol);

    return (
      <tr
        key={sheetRow}
        role="row"
        data-sheet-row={sheetRow}
        style={{ height: `${sheetRowHeightPx}px` }}
      >
        <th
          scope="row"
          onClick={(event) => onSelectRow(sheetRow, event.shiftKey)}
          className={cn(
            "sticky left-0 cursor-pointer border-r border-b border-border bg-muted/80 px-1.5 text-center tabular-nums text-xs font-normal text-muted-foreground select-none hover:bg-muted",
            isFrozenRow ? "z-30" : "z-20",
            rowSelected && "bg-ring/15 text-foreground",
          )}
          style={{
            width: `${sheetRowHeaderWidthPx}px`,
            minWidth: `${sheetRowHeaderWidthPx}px`,
            maxWidth: `${sheetRowHeaderWidthPx}px`,
            ...(isFrozenRow ? { top: `${sheetRow * sheetRowHeightPx}px` } : {}),
          }}
        >
          {sheetRow}
        </th>
        {frozenColIndices.map((col) => renderCell(sheetRow, col, isFrozenRow, true))}
        {hasLeftSpacer ? (
          <td
            aria-hidden="true"
            style={{
              width: `${colWindow.leftSpacerWidth}px`,
              minWidth: `${colWindow.leftSpacerWidth}px`,
            }}
          />
        ) : null}
        {scrollColIndices.map((col) => renderCell(sheetRow, col, isFrozenRow, false))}
        {hasRightSpacer ? (
          <td
            aria-hidden="true"
            style={{
              width: `${colWindow.rightSpacerWidth}px`,
              minWidth: `${colWindow.rightSpacerWidth}px`,
            }}
          />
        ) : null}
      </tr>
    );
  };

  const renderColHeader = (col: number, isFrozenCol: boolean) => {
    const letters = colIndexToLetters(col);
    const width = colWidthOverrides[col] ?? getColumnWidthPx(activeSheet, col);
    const colSelected = col >= normSelection.startCol && col <= normSelection.endCol;
    const someoneHere = colSelected ? undefined : columnPresenceOf(collaborators, col);

    return (
      <th
        key={col}
        scope="col"
        data-col-header={letters}
        data-frozen-col={isFrozenCol ? "true" : undefined}
        onClick={(event) => onSelectColumn(col, event.shiftKey)}
        className={cn(
          "sticky top-0 cursor-pointer border-r border-b border-border bg-muted/80 px-2 text-center tabular-nums text-xs font-medium text-muted-foreground select-none hover:bg-muted",
          isFrozenCol ? "z-30" : "z-20",
          colSelected && "bg-ring/15 text-foreground",
          someoneHere !== undefined && columnPresenceClassName,
        )}
        style={{
          width: `${width}px`,
          minWidth: `${width}px`,
          maxWidth: `${width}px`,
          ...(isFrozenCol && colWindow.frozenOffsets[col] !== undefined
            ? { left: `${colWindow.frozenOffsets[col]}px` }
            : {}),
          ...(someoneHere === undefined ? {} : columnPresenceStyle(someoneHere.color)),
        }}
      >
        <span>{letters}</span>
        {!readOnly ? (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={`Resize column ${letters}`}
            data-testid={`col-resize-handle-${letters}`}
            onClick={(e) => e.stopPropagation()}
            onPointerDown={(e) => onStartColumnResize(e, col)}
            className="absolute top-0 right-0 bottom-0 w-1.5 cursor-col-resize hover:bg-ring/50"
          />
        ) : null}
      </th>
    );
  };

  return (
    <div
      ref={scrollerRef}
      role="grid"
      tabIndex={0}
      aria-label={`Spreadsheet ${activeSheet.name}`}
      aria-readonly={readOnly || undefined}
      onKeyDown={onGridKeyDown}
      onCopy={onGridCopy}
      onCut={onGridCut}
      onPaste={onGridPaste}
      onScroll={(event) => onScroll(event.currentTarget.scrollTop, event.currentTarget.scrollLeft)}
      className="min-h-0 flex-1 overflow-auto outline-none"
    >
      <table
        className="border-collapse"
        style={{ tableLayout: "fixed", width: `${colWindow.totalWidth}px` }}
      >
        <thead>
          <tr style={{ height: `${sheetRowHeightPx}px` }}>
            <th
              aria-label="Select all"
              onClick={onSelectAll}
              className="sticky top-0 left-0 z-40 cursor-pointer border-r border-b border-border bg-muted/80 hover:bg-muted"
              style={{
                width: `${sheetRowHeaderWidthPx}px`,
                minWidth: `${sheetRowHeaderWidthPx}px`,
              }}
            />
            {frozenColIndices.map((col) => renderColHeader(col, true))}
            {hasLeftSpacer ? (
              <th
                aria-hidden="true"
                className="sticky top-0 z-10 border-b border-border bg-muted/80"
                style={{
                  width: `${colWindow.leftSpacerWidth}px`,
                  minWidth: `${colWindow.leftSpacerWidth}px`,
                }}
              />
            ) : null}
            {scrollColIndices.map((col) => renderColHeader(col, false))}
            {hasRightSpacer ? (
              <th
                aria-hidden="true"
                className="sticky top-0 z-10 border-b border-border bg-muted/80"
                style={{
                  width: `${colWindow.rightSpacerWidth}px`,
                  minWidth: `${colWindow.rightSpacerWidth}px`,
                }}
              />
            ) : null}
          </tr>
        </thead>
        <tbody>
          {Array.from({ length: frozenRows }, (_, idx) => renderRow(idx + 1, true))}
          {topSpacerHeight > 0 ? (
            <tr aria-hidden="true" style={{ height: `${topSpacerHeight}px` }}>
              <td colSpan={totalTableColSpan} />
            </tr>
          ) : null}
          {Array.from(
            { length: Math.max(0, lastVisibleDataIdx - firstVisibleDataIdx) },
            (_, offset) => {
              const sheetRow = rowAtVisibleIndex(visibleDataRows, firstVisibleDataIdx + offset);
              return sheetRow !== null ? renderRow(sheetRow, false) : null;
            },
          )}
          {bottomSpacerHeight > 0 ? (
            <tr aria-hidden="true" style={{ height: `${bottomSpacerHeight}px` }}>
              <td colSpan={totalTableColSpan} />
            </tr>
          ) : null}
        </tbody>
      </table>
    </div>
  );
});
