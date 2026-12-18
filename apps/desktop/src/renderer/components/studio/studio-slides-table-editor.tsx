import type { StudioSlidesCommand } from "@zeke/shared/studioSlidesCommands";
import type { StudioSlideElement } from "@zeke/shared/studioSlides";
import {
  studioMaxSlideCellLength,
  studioSlideTableCellPadding,
  studioSlideTableCornerRadius,
  studioSlideTableDefaultFontSize,
  type StudioSlideTableElement,
  studioSlideTableLineHeight,
  type StudioSlideTheme,
} from "@zeke/shared/studioSlides";
import {
  studioSlideTableHasCell,
  nextSlideTableCell,
  type StudioSlideTableCell,
  studioSlideTableCellChange,
  studioSlideTableColumnAlign,
  studioSlideTableLayout,
  studioSlideTableRowKind,
  studioSlideTableRowShown,
} from "@zeke/shared/studioSlidesTables";
import { type KeyboardEvent, memo, useLayoutEffect, useRef } from "react";
import type { SlidesApplyOptions } from "../../lib/slidesSession.ts";

/** The table cell being typed in. */
export interface SlideTableCellEditing extends StudioSlideTableCell {
  readonly elementId: string;
}

/**
 * The cell being typed in if its table on the slide still has it, else null:
 * a cell that an undo or another writer removed is no chosen cell anywhere.
 */
export const liveSlideTableCell = (
  elements: ReadonlyArray<StudioSlideElement>,
  cell: SlideTableCellEditing | null,
): SlideTableCellEditing | null => {
  if (cell === null) {
    return null;
  }
  const table = elements.find((el) => el.id === cell.elementId);
  return table?.kind === "table" && studioSlideTableHasCell(table, cell) ? cell : null;
};

/**
 * Types in one table cell, in place over the slide. Each change is an
 * `edit_table_cell` edit; a run of typing in one cell is one undo step. The
 * text shown is always the deck's, so an undo or someone else's version shows
 * at once. Tab moves to the next cell and Tab in the last cell adds a row;
 * Tab stops at the last row a shortened table's box shows, so no one types in
 * a cell they cannot see. Escape stops typing and leaves the table selected.
 */
export const StudioSlidesTableCellEditor = memo(function StudioSlidesTableCellEditor({
  table,
  cell,
  slideId,
  theme,
  scale,
  apply,
  onMove,
  onEnd,
}: {
  readonly table: StudioSlideTableElement;
  readonly cell: StudioSlideTableCell;
  readonly slideId: string;
  readonly theme: StudioSlideTheme;
  /** Screen pixels per slide unit, so the cell's outline stays one weight at any zoom. */
  readonly scale: number;
  readonly apply: (
    commands: ReadonlyArray<StudioSlidesCommand>,
    options?: SlidesApplyOptions,
  ) => boolean;
  readonly onMove: (cell: StudioSlideTableCell) => void;
  readonly onEnd: () => void;
}) {
  const fieldRef = useRef<HTMLTextAreaElement | null>(null);
  const layout = studioSlideTableLayout(table);
  const column = layout.columns[cell.column];
  const row = layout.rows[cell.row];

  // Typing starts at the end of each cell it moves to.
  useLayoutEffect(() => {
    const field = fieldRef.current;
    if (field !== null) {
      field.focus({ preventScroll: true });
      field.setSelectionRange(field.value.length, field.value.length);
    }
  }, [table.id, cell.row, cell.column]);

  if (column === undefined || row === undefined) {
    return null;
  }

  const cellText = table.rows[cell.row]?.[cell.column] ?? "";
  // Only the change typing made, against the text the person saw.
  const changeText = (text: string) => {
    const change = studioSlideTableCellChange(cellText, text);
    return apply(
      [
        {
          type: "edit_table_cell",
          slideId,
          elementId: table.id,
          row: cell.row,
          column: cell.column,
          ...change,
        },
      ],
      { mergeKey: `cell:${slideId}:${table.id}:${cell.row}:${cell.column}` },
    );
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onEnd();
      return;
    }
    if (event.key !== "Tab" || event.metaKey || event.ctrlKey || event.altKey) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const next = nextSlideTableCell(table, cell, event.shiftKey);
    if (next !== null) {
      if (studioSlideTableRowShown(table, layout.rows[next.row]!)) {
        onMove(next);
      }
      return;
    }
    if (
      !event.shiftKey &&
      apply([{ type: "insert_table_row", slideId, elementId: table.id, at: table.rows.length }])
    ) {
      onMove({ row: table.rows.length, column: 0 });
    }
  };

  const fontSize = table.fontSize ?? studioSlideTableDefaultFontSize;
  const header = studioSlideTableRowKind(table, cell.row) === "header";
  const rotation = table.rotation ?? 0;
  return (
    // The table's own box, turned as it is, so the cell sits where the slide
    // draws it, and clipped as the slide clips the table, so rows a shorter
    // box hides stay hidden while typing.
    <div
      data-testid="slides-table-cell-editor-box"
      className="pointer-events-none absolute overflow-hidden"
      style={{
        left: table.x,
        top: table.y,
        width: table.width,
        height: table.height,
        borderRadius: studioSlideTableCornerRadius,
        opacity: table.opacity,
        transform: rotation !== 0 ? `rotate(${rotation}deg)` : undefined,
      }}
    >
      <textarea
        ref={fieldRef}
        data-testid="slides-table-cell-editor"
        aria-label={`Row ${cell.row + 1}, column ${cell.column + 1}`}
        aria-keyshortcuts="Tab Shift+Tab Escape"
        value={cellText}
        maxLength={studioMaxSlideCellLength}
        spellCheck
        // Presses inside the cell place the caret; they are not slide gestures.
        onPointerDown={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
        onChange={(event) => changeText(event.target.value)}
        onKeyDown={onKeyDown}
        className="pointer-events-auto absolute block resize-none overflow-hidden border-0 bg-transparent outline-solid outline-slide-selection"
        style={{
          left: column.x - table.x,
          top: row.y - table.y,
          width: column.width,
          height: row.height,
          outlineWidth: 1.5 / scale,
          // Drawn inside the cell, so the box's clip never cuts it at the table's edge.
          outlineOffset: -1.5 / scale,
          // A light ring just inside it in dark, so it reads on dark slides too.
          boxShadow: `inset 0 0 0 ${2.5 / scale}px var(--slide-selection-ring)`,
          padding: `${studioSlideTableCellPadding.y}px ${studioSlideTableCellPadding.x}px`,
          fontFamily: theme.sansFont,
          fontSize,
          fontWeight: header ? 600 : 400,
          textAlign: studioSlideTableColumnAlign(table, cell.column),
          lineHeight: `${fontSize * studioSlideTableLineHeight}px`,
          color: header
            ? (table.headerColor ?? theme.foreground)
            : (table.cellColor ?? theme.foreground),
        }}
      />
    </div>
  );
});
