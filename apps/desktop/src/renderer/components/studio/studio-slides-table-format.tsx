import type { StudioSlidesCommand } from "@zeke/shared/studioSlidesCommands";
import {
  studioMaxTableCols,
  studioMaxTableRows,
  type StudioSlideTableBorders,
  type StudioSlideTableElement,
  type StudioSlideTheme,
} from "@zeke/shared/studioSlides";
import {
  allStudioSlideTableCells,
  studioSlideTableColumnCount,
  type StudioSlideTableCell,
  studioSlideTableCellFill,
  studioSlideTableColumnAlign,
} from "@zeke/shared/studioSlidesTables";
import { useId } from "react";
import { Button } from "../ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";
import { Switch } from "../ui/switch.tsx";
import {
  ColourField,
  FormatRow,
  FormatSection,
  PanelButton,
} from "./studio-slides-format-fields.tsx";
import { SlideAlignControl } from "./studio-slides-text-toolbar.tsx";

type Apply = (commands: ReadonlyArray<StudioSlidesCommand>) => boolean;

const borderChoices: ReadonlyArray<{
  readonly value: StudioSlideTableBorders;
  readonly label: string;
}> = [
  { value: "all", label: "All" },
  { value: "rows", label: "Rows only" },
  { value: "none", label: "None" },
];

/** The panel's title for a table, naming the cell being typed in. */
export const tableTitle = (cell: StudioSlideTableCell | null): string =>
  cell === null ? "Table" : `Table · row ${cell.row + 1}, column ${cell.column + 1}`;

/**
 * A table: with a cell chosen, rows and columns added beside it or deleted
 * and its column's alignment; then the header row, the chosen cell's fill (every cell's when none is
 * chosen) and which lines show. Each change is one edit command, so one undo
 * step.
 */
export function TableFormat({
  slideId,
  table,
  cell,
  theme,
  canEdit,
  apply,
  onCellChange,
}: {
  readonly slideId: string;
  readonly table: StudioSlideTableElement;
  /** The cell being typed in, or null. */
  readonly cell: StudioSlideTableCell | null;
  readonly theme: StudioSlideTheme;
  readonly canEdit: boolean;
  readonly apply: Apply;
  /** Keeps typing in the same cell after rows or columns move it. */
  readonly onCellChange: (cell: StudioSlideTableCell) => void;
}) {
  const headerLabelId = useId();
  const disabled = !canEdit;
  const target = { slideId, elementId: table.id } as const;
  const rowCount = table.rows.length;
  const columns = studioSlideTableColumnCount(table);

  /** Applies a row or column change, then follows the chosen cell to where it now is. */
  const reshape = (command: StudioSlidesCommand, next: StudioSlideTableCell) => {
    if (apply([command])) {
      onCellChange(next);
    }
  };

  const fillCells = cell !== null ? [cell] : allStudioSlideTableCells(table);
  const fills = new Set(fillCells.map((c) => studioSlideTableCellFill(table, c)));
  const shownFill = fills.size === 1 ? [...fills][0]! : null;
  const borders = table.borders ?? "all";
  const bordersLabel = borderChoices.find((choice) => choice.value === borders)?.label ?? "All";

  return (
    <>
      <FormatSection label="Table">
        {cell !== null ? (
          <div className="flex flex-wrap gap-1.5">
            <PanelButton
              disabled={disabled || rowCount >= studioMaxTableRows}
              onClick={() =>
                reshape(
                  { type: "insert_table_row", ...target, at: cell.row },
                  { ...cell, row: cell.row + 1 },
                )
              }
            >
              Row above
            </PanelButton>
            <PanelButton
              disabled={disabled || rowCount >= studioMaxTableRows}
              onClick={() =>
                reshape({ type: "insert_table_row", ...target, at: cell.row + 1 }, cell)
              }
            >
              Row below
            </PanelButton>
            <PanelButton
              disabled={disabled || columns >= studioMaxTableCols}
              onClick={() =>
                reshape(
                  { type: "insert_table_column", ...target, at: cell.column },
                  { ...cell, column: cell.column + 1 },
                )
              }
            >
              Column left
            </PanelButton>
            <PanelButton
              disabled={disabled || columns >= studioMaxTableCols}
              onClick={() =>
                reshape({ type: "insert_table_column", ...target, at: cell.column + 1 }, cell)
              }
            >
              Column right
            </PanelButton>
            <PanelButton
              destructive
              disabled={disabled || rowCount <= 1}
              onClick={() =>
                reshape(
                  { type: "remove_table_row", ...target, row: cell.row },
                  { ...cell, row: Math.min(cell.row, rowCount - 2) },
                )
              }
            >
              Delete row
            </PanelButton>
            <PanelButton
              destructive
              disabled={disabled || columns <= 1}
              onClick={() =>
                reshape(
                  { type: "remove_table_column", ...target, column: cell.column },
                  { ...cell, column: Math.min(cell.column, columns - 2) },
                )
              }
            >
              Delete column
            </PanelButton>
          </div>
        ) : null}
        {cell !== null ? (
          <FormatRow label="Column alignment">
            <SlideAlignControl
              label={`Column ${cell.column + 1} alignment`}
              value={studioSlideTableColumnAlign(table, cell.column)}
              disabled={disabled}
              onChange={(align) =>
                apply([{ type: "align_table_column", ...target, column: cell.column, align }])
              }
            />
          </FormatRow>
        ) : null}
        <FormatRow label="Header row" labelId={headerLabelId}>
          <Switch
            aria-labelledby={headerLabelId}
            checked={table.headerRow !== false}
            disabled={disabled}
            onCheckedChange={(on) =>
              apply([
                {
                  type: "update_element",
                  ...target,
                  kind: "table",
                  // A header is the default, so turning it on removes the setting.
                  changes: { headerRow: on ? undefined : false },
                },
              ])
            }
          />
        </FormatRow>
        <FormatRow label="Cell fill">
          <ColourField
            name="Cell fill"
            color={shownFill}
            theme={theme}
            disabled={disabled}
            onColor={(fill) =>
              apply([{ type: "fill_table_cells", ...target, cells: fillCells, fill }])
            }
            onNone={() =>
              apply([{ type: "fill_table_cells", ...target, cells: fillCells, fill: null }])
            }
          />
        </FormatRow>
        <FormatRow label="Borders">
          <DropdownMenu>
            <DropdownMenuTrigger
              disabled={disabled}
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="md"
                  aria-label={`Borders, ${bordersLabel}`}
                  className="h-7 px-1.5 text-[13px]/[18px] font-normal text-foreground"
                />
              }
            >
              {bordersLabel}
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-[160px]">
              <DropdownMenuRadioGroup<StudioSlideTableBorders>
                value={borders}
                onValueChange={(value) =>
                  apply([
                    {
                      type: "update_element",
                      ...target,
                      kind: "table",
                      changes: { borders: value === "all" ? undefined : value },
                    },
                  ])
                }
              >
                {borderChoices.map((choice) => (
                  <DropdownMenuRadioItem key={choice.value} value={choice.value} closeOnSelect>
                    {choice.label}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </FormatRow>
      </FormatSection>
      <FormatSection label="Typing in a table">
        <p className="text-muted-foreground">
          Tab moves to the next cell; Tab in the last cell adds a row.
        </p>
      </FormatSection>
    </>
  );
}
