import {
  type StudioChartSpec,
  studioChartMaxCategories,
  studioChartMaxSeries,
} from "@zeke/shared/studioCharts";
import {
  countStudioSlideChartNonNumbers,
  isCircularStudioChartKind,
  parseStudioSlideChartValue,
  type StudioSlideChartGridCell,
  studioSlideChartCellText,
  studioSlideChartGridSize,
  studioSlideChartMaxSeries,
  studioSlideChartValueText,
} from "@zeke/shared/studioSlidesCharts";
import type { StudioSlidesCommand } from "@zeke/shared/studioSlidesCommands";
import { XIcon } from "lucide-react";
import {
  type ClipboardEvent,
  type KeyboardEvent,
  memo,
  useCallback,
  useRef,
  useState,
} from "react";
import type { SlidesApplyOptions } from "../../lib/slidesSession.ts";
import {
  type ChartClipboardCells,
  chartCellsFromClipboard,
  readChartClipboard,
} from "../../lib/studioSlidesChartPaste.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";

type Apply = (
  commands: ReadonlyArray<StudioSlidesCommand>,
  options?: SlidesApplyOptions,
) => boolean;

export interface StudioSlidesChartDataProps {
  readonly slideId: string;
  readonly elementId: string;
  readonly chart: StudioChartSpec;
  readonly canEdit: boolean;
  readonly apply: Apply;
  readonly onNotice: (message: string) => void;
  readonly onClose: () => void;
}

export const pastedCutOff =
  "Some copied cells were cut off: the clipboard held more than one paste can take.";
export const pastedNonNumbers =
  "Some pasted values weren't numbers, so those cells were left empty.";

/** What a cell holds: the category labels, the series names, or values. */
type CellKind = "label" | "name" | "value";

const cellKind = (cell: StudioSlideChartGridCell): CellKind =>
  cell.row === 0 ? "name" : cell.column === 0 ? "label" : "value";

/**
 * Whether typed text can go into a cell: a value must be a number or empty,
 * and a series keeps a name.
 */
const acceptsText = (kind: CellKind, text: string): boolean =>
  kind === "value"
    ? parseStudioSlideChartValue(text) !== undefined
    : kind === "name"
      ? text.trim().length > 0
      : true;

/** The text a cell shows once typed text is applied, so the typed text keeps showing while they agree. */
const appliedText = (kind: CellKind, text: string): string =>
  kind === "value" ? studioSlideChartValueText(parseStudioSlideChartValue(text)) : text;

const cellSelector = (cell: StudioSlideChartGridCell) =>
  `[data-chart-cell="${cell.row}:${cell.column}"]`;

// Numbers visits to cells, so the edits of one visit share one undo step
// however long the person pauses, and the next visit starts another. It lives
// outside the grid so reopening the grid never reuses an earlier visit's number.
let cellVisits = 0;
const nextCellVisit = (): number => {
  cellVisits += 1;
  return cellVisits;
};

/**
 * The chart data editor beside the Format panel: a small grid of category
 * labels down the left, series names along the top and values in between.
 * Typing a value updates the chart at once, and keeps one undo step for
 * each visit to a cell; text that is not a number stays in its cell, marked,
 * until it is one. Pasting cells copied from a Zeke sheet or any spreadsheet
 * into a cell fills the grid from that cell, adding rows and series as
 * needed; "Replace from clipboard" makes the copied table the chart's data.
 */
export const StudioSlidesChartData = memo(function StudioSlidesChartData({
  slideId,
  elementId,
  chart,
  canEdit,
  apply,
  onNotice,
  onClose,
}: StudioSlidesChartDataProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [focused, setFocused] = useState<StudioSlideChartGridCell | null>(null);
  const visit = useRef(0);
  const focusCellAt = useCallback((cell: StudioSlideChartGridCell | null) => {
    visit.current = nextCellVisit();
    setFocused(cell);
  }, []);
  const size = studioSlideChartGridSize(chart);
  const target = { slideId, elementId } as const;
  // Kept in the grid after rows or series go, so the actions below never name a gone cell.
  const chosen =
    focused !== null && focused.row < size.rows && focused.column < size.columns ? focused : null;

  const focusCell = (cell: StudioSlideChartGridCell) => {
    rootRef.current?.querySelector<HTMLInputElement>(cellSelector(cell))?.focus();
  };

  const writeCells = (
    at: StudioSlideChartGridCell,
    cells: ReadonlyArray<ReadonlyArray<string>>,
    options?: { readonly fit?: true },
  ): boolean =>
    apply([
      {
        type: "edit_chart_cells",
        ...target,
        row: at.row,
        column: at.column,
        cells,
        ...(options?.fit === true ? { fit: true as const } : {}),
      },
    ]);

  // The same function for every render, so a row whose text is unchanged is not redrawn.
  const typeCell = useCallback(
    (cell: StudioSlideChartGridCell, text: string): boolean =>
      apply(
        [
          {
            type: "edit_chart_cells",
            slideId,
            elementId,
            row: cell.row,
            column: cell.column,
            cells: [[text]],
          },
        ],
        {
          mergeKey: `chart:${elementId}:${cell.row}:${cell.column}:${visit.current}`,
          mergeAcrossPauses: true,
        },
      ),
    [apply, slideId, elementId],
  );

  /** Pastes a block at `at`, cut to what the chart holds, and says what did not fit. */
  const pasteBlock = (
    at: StudioSlideChartGridCell,
    { rows: block, truncated }: ChartClipboardCells,
    fit: boolean,
  ) => {
    const rows = studioChartMaxCategories + 1 - at.row;
    const columns = studioSlideChartMaxSeries(chart.kind) + 1 - at.column;
    const kept = block.slice(0, rows).map((row) => row.slice(0, columns));
    const cut = kept.length < block.length || block.some((row) => row.length > columns);
    if (!writeCells(at, kept, fit ? { fit: true } : undefined)) {
      return;
    }
    const notices = [
      ...(truncated ? [pastedCutOff] : []),
      ...(cut
        ? [
            isCircularStudioChartKind(chart.kind)
              ? "Some pasted cells didn't fit: a pie chart shows one series."
              : `Some pasted cells didn't fit: a chart holds at most ${studioChartMaxCategories} rows and ${studioChartMaxSeries} series.`,
          ]
        : []),
      ...(countStudioSlideChartNonNumbers(at, kept) > 0 ? [pastedNonNumbers] : []),
    ];
    if (notices.length > 0) {
      onNotice(notices.join(" "));
    }
  };

  const onPaste = (event: ClipboardEvent<HTMLDivElement>) => {
    const cell = chosen;
    if (!canEdit || cell === null) {
      return;
    }
    const text = event.clipboardData.getData("text/plain");
    const block = chartCellsFromClipboard({ text, html: event.clipboardData.getData("text/html") });
    // One plain value is typed into the cell as any text would be; one cell
    // of an HTML table with no plain text beside it has nothing to type.
    const single = block !== null && block.rows.length === 1 && block.rows[0]!.length === 1;
    if (block === null || (single && text.trim().length > 0)) {
      return;
    }
    event.preventDefault();
    pasteBlock(cell, block, false);
  };

  /** Makes the copied table the chart's data, its first row the series names. */
  const replaceFromClipboard = async () => {
    const clipboard = await readChartClipboard();
    const block = clipboard === null ? null : chartCellsFromClipboard(clipboard);
    if (block === null) {
      onNotice("Copy cells from a sheet first. To paste into one spot, press ⌘V in a cell.");
      return;
    }
    pasteBlock({ row: 0, column: 0 }, block, true);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      // Escape closes the grid, never the deck.
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (chosen === null || event.metaKey || event.ctrlKey || event.altKey) {
      return;
    }
    const down = event.key === "ArrowDown" || (event.key === "Enter" && !event.shiftKey);
    const up = event.key === "ArrowUp" || (event.key === "Enter" && event.shiftKey);
    if (!down && !up) {
      return;
    }
    event.preventDefault();
    const row = chosen.row + (down ? 1 : -1);
    if (row >= 0 && row < size.rows) {
      focusCell({ ...chosen, row });
    }
  };

  const insertRow = () => {
    const at = chosen !== null && chosen.row > 0 ? chosen.row : chart.categories.length;
    if (apply([{ type: "insert_chart_category", ...target, at }])) {
      focusCell({ row: at + 1, column: 0 });
    }
  };
  const insertSeries = () => {
    const at = chosen !== null && chosen.column > 0 ? chosen.column : chart.series.length;
    if (apply([{ type: "insert_chart_series", ...target, at }])) {
      focusCell({ row: 0, column: at + 1 });
    }
  };

  const seriesFull = chart.series.length >= studioSlideChartMaxSeries(chart.kind);
  const rowsFull = chart.categories.length >= studioChartMaxCategories;

  return (
    <div
      ref={rootRef}
      role="region"
      aria-label="Chart data"
      onKeyDown={onKeyDown}
      onPaste={onPaste}
      className="flex max-h-[min(480px,calc(100%-24px))] w-[276px] flex-col rounded-[8px] border border-border bg-background text-[12px]/4 shadow-[0_12px_32px_rgb(55_53_47/0.16)] dark:shadow-[0_12px_32px_rgb(0_0_0/0.45)]"
    >
      <div className="flex shrink-0 items-center justify-between border-b border-border py-1.5 pl-3 pr-1.5">
        <h3 className="text-[13px]/[18px] font-semibold text-foreground">Chart data</h3>
        <Button
          type="button"
          variant="ghost"
          size="md"
          aria-label="Close chart data"
          onClick={onClose}
          className="size-7 p-0 text-muted-foreground [&_svg]:size-3.5"
        >
          <XIcon aria-hidden="true" />
        </Button>
      </div>
      <div className="min-h-0 overflow-auto">
        <table className="w-full border-collapse text-[13px]/[18px]">
          <tbody>
            {Array.from({ length: size.rows }, (_, row) => (
              <ChartDataRow
                key={row}
                row={row}
                texts={Array.from({ length: size.columns }, (_unused, column) =>
                  studioSlideChartCellText(chart, { row, column }),
                )}
                categoryName={row === 0 ? "" : (chart.categories[row - 1] ?? "")}
                seriesNames={chart.series.map((s) => s.name)}
                canEdit={canEdit}
                onFocusCell={focusCellAt}
                onType={typeCell}
              />
            ))}
          </tbody>
        </table>
      </div>
      {canEdit ? (
        <div className="flex shrink-0 flex-col gap-1 border-t border-border px-3 py-2 text-muted-foreground">
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1">
              <FooterButton disabled={rowsFull} onClick={insertRow}>
                + Row
              </FooterButton>
              <span aria-hidden="true">·</span>
              <FooterButton disabled={seriesFull} onClick={insertSeries}>
                + Series
              </FooterButton>
            </span>
            <FooterButton disabled={false} onClick={() => void replaceFromClipboard()}>
              Replace from clipboard
            </FooterButton>
          </div>
          {chosen !== null && (chosen.row > 0 || chosen.column > 0) ? (
            <div className="flex items-center gap-2">
              {chosen.row > 0 ? (
                <FooterButton
                  destructive
                  disabled={chart.categories.length <= 1}
                  onClick={() =>
                    apply([{ type: "remove_chart_category", ...target, index: chosen.row - 1 }])
                  }
                >
                  Delete row
                </FooterButton>
              ) : null}
              {chosen.column > 0 ? (
                <FooterButton
                  destructive
                  disabled={chart.series.length <= 1}
                  onClick={() =>
                    apply([{ type: "remove_chart_series", ...target, index: chosen.column - 1 }])
                  }
                >
                  Delete series
                </FooterButton>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});

function FooterButton({
  disabled,
  destructive = false,
  onClick,
  children,
}: {
  readonly disabled: boolean;
  readonly destructive?: boolean;
  readonly onClick: () => void;
  readonly children: string;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="md"
      disabled={disabled}
      // Pressing it keeps the chosen cell, which it acts on.
      onPointerDown={(event) => event.preventDefault()}
      onClick={onClick}
      className={cn(
        "h-auto px-1 py-0.5 text-[12px]/4 font-normal",
        destructive ? "text-destructive" : "text-muted-foreground",
      )}
    >
      {children}
    </Button>
  );
}

interface ChartDataRowProps {
  readonly row: number;
  readonly texts: ReadonlyArray<string>;
  readonly categoryName: string;
  readonly seriesNames: ReadonlyArray<string>;
  readonly canEdit: boolean;
  readonly onFocusCell: (cell: StudioSlideChartGridCell | null) => void;
  readonly onType: (cell: StudioSlideChartGridCell, text: string) => boolean;
}

const sameTexts = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean =>
  a.length === b.length && a.every((text, i) => text === b[i]);

/** Whether each prop of a row is the same; the type requires one check for every prop. */
const sameRowProp: Record<
  keyof ChartDataRowProps,
  (a: ChartDataRowProps, b: ChartDataRowProps) => boolean
> = {
  row: (a, b) => a.row === b.row,
  texts: (a, b) => sameTexts(a.texts, b.texts),
  categoryName: (a, b) => a.categoryName === b.categoryName,
  seriesNames: (a, b) => sameTexts(a.seriesNames, b.seriesNames),
  canEdit: (a, b) => a.canEdit === b.canEdit,
  onFocusCell: (a, b) => a.onFocusCell === b.onFocusCell,
  onType: (a, b) => a.onType === b.onType,
};

const sameChartDataRowProps = (a: ChartDataRowProps, b: ChartDataRowProps): boolean =>
  Object.values(sameRowProp).every((same) => same(a, b));

/** One row of the grid. It redraws only when its own text changes, so typing stays quick in a long table. */
const ChartDataRow = memo(function ChartDataRow({
  row,
  texts,
  categoryName,
  seriesNames,
  canEdit,
  onFocusCell,
  onType,
}: ChartDataRowProps) {
  return (
    <tr className={cn("border-b border-border", row === 0 ? "bg-muted/70" : null)}>
      {texts.map((text, column) =>
        row === 0 && column === 0 ? (
          <th
            key="corner"
            scope="col"
            className="w-[110px] border-r border-border px-2.5 py-1.5 text-left font-normal text-muted-foreground"
          >
            Category
          </th>
        ) : (
          <td
            key={column}
            className={cn(
              "p-0",
              column === 0 ? "w-[110px] border-r border-border" : "min-w-[72px]",
            )}
          >
            <ChartDataCell
              cell={{ row, column }}
              // Opening the grid puts the keys in its first value, so the
              // keyboard alone can edit it.
              autoFocus={row === 1 && column === 1}
              text={text}
              label={
                row === 0
                  ? `Series ${column} name`
                  : column === 0
                    ? `Row ${row} label`
                    : `${categoryName || `Row ${row}`}, ${seriesNames[column - 1] ?? `Series ${column}`}`
              }
              canEdit={canEdit}
              onFocusCell={onFocusCell}
              onType={(typed) => onType({ row, column }, typed)}
            />
          </td>
        ),
      )}
    </tr>
  );
}, sameChartDataRowProps);

/**
 * One cell. Typed text the chart takes is applied as it is typed and keeps
 * showing as typed, such as "3." while the chart holds 3; text it cannot take
 * stays here, marked, and goes when the cell loses the keys.
 */
function ChartDataCell({
  cell,
  autoFocus,
  text,
  label,
  canEdit,
  onFocusCell,
  onType,
}: {
  readonly cell: StudioSlideChartGridCell;
  readonly autoFocus: boolean;
  readonly text: string;
  readonly label: string;
  readonly canEdit: boolean;
  readonly onFocusCell: (cell: StudioSlideChartGridCell | null) => void;
  readonly onType: (text: string) => boolean;
}) {
  const kind = cellKind(cell);
  // The typed text, and the text the chart showed for it; an undo or another
  // writer that changes the cell replaces what was typed.
  const [draft, setDraft] = useState<{ readonly typed: string; readonly shows: string } | null>(
    null,
  );
  const current = draft !== null && draft.shows === text ? draft : null;
  const shown = current?.typed ?? text;
  const invalid = current !== null && appliedText(kind, current.typed) !== text;
  return (
    <input
      data-chart-cell={`${cell.row}:${cell.column}`}
      autoFocus={autoFocus}
      aria-label={label}
      aria-invalid={invalid || undefined}
      inputMode={kind === "value" ? "decimal" : undefined}
      readOnly={!canEdit}
      value={shown}
      onFocus={() => onFocusCell(cell)}
      onBlur={() => setDraft(null)}
      onChange={(event) => {
        const typed = event.target.value;
        const applied = acceptsText(kind, typed) && onType(typed);
        setDraft({ typed, shows: applied ? appliedText(kind, typed) : text });
      }}
      className={cn(
        "h-[30px] w-full min-w-0 bg-transparent px-2.5 text-foreground outline-none focus:bg-background focus:shadow-[inset_0_0_0_1.5px_var(--color-foreground)]",
        kind === "value" ? "text-right font-mono" : null,
        kind === "name" ? "text-right text-muted-foreground focus:text-foreground" : null,
        invalid ? "text-destructive shadow-[inset_0_0_0_1.5px_var(--color-destructive)]" : null,
      )}
    />
  );
}
