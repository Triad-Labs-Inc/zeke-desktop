import { type KeyboardEvent, useState } from "react";
import { cn } from "../../lib/utils.ts";
import { DropdownMenuItem } from "../ui/dropdown-menu.tsx";

/** The largest table the picker offers; rows and columns can be added after. */
const pickerRows = 8;
const pickerColumns = 8;

const arrowSteps: Readonly<Record<string, readonly [number, number]>> = {
  ArrowUp: [-1, 0],
  ArrowDown: [1, 0],
  ArrowLeft: [0, -1],
  ArrowRight: [0, 1],
};

/**
 * The Insert menu's rows-by-columns picker: a grid whose cells up to the one
 * under the pointer or the keyboard light up, and a press inserts a table of
 * that size. The arrows move across and down the grid.
 */
export function SlideTableSizePicker({
  onPick,
}: {
  readonly onPick: (rows: number, columns: number) => void;
}) {
  const [size, setSize] = useState({ rows: 1, columns: 1 });

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // The menu presses the item it highlighted, which the arrows here do not
    // move, so Enter and Space press the focused cell instead.
    if (event.key === "Enter" || event.key === " ") {
      const cell =
        event.target instanceof HTMLElement ? event.target.closest("[data-table-size]") : null;
      if (cell instanceof HTMLElement) {
        event.preventDefault();
        event.stopPropagation();
        cell.click();
      }
      return;
    }
    const step = arrowSteps[event.key];
    if (step === undefined) {
      return;
    }
    // The menu's own arrows move through the items one by one, and ← closes it.
    event.preventDefault();
    event.stopPropagation();
    const rows = Math.min(pickerRows, Math.max(1, size.rows + step[0]));
    const columns = Math.min(pickerColumns, Math.max(1, size.columns + step[1]));
    event.currentTarget
      .querySelector<HTMLElement>(`[data-table-size="${rows}x${columns}"]`)
      ?.focus();
  };

  return (
    <div className="flex flex-col gap-2 p-1">
      <div
        role="group"
        aria-label="Table size"
        onKeyDownCapture={onKeyDown}
        className="grid gap-[3px]"
        style={{ gridTemplateColumns: `repeat(${pickerColumns}, 16px)` }}
      >
        {Array.from({ length: pickerRows * pickerColumns }, (_, index) => {
          const rows = Math.floor(index / pickerColumns) + 1;
          const columns = (index % pickerColumns) + 1;
          const lit = rows <= size.rows && columns <= size.columns;
          return (
            <DropdownMenuItem
              key={index}
              data-table-size={`${rows}x${columns}`}
              aria-label={`${rows} by ${columns} table`}
              onFocus={() => setSize({ rows, columns })}
              onPointerEnter={() => setSize({ rows, columns })}
              onClick={() => onPick(rows, columns)}
              className={cn(
                "size-4 rounded-[2px] border p-0 data-highlighted:bg-transparent",
                lit ? "border-foreground/60 bg-foreground/10" : "border-border bg-background",
              )}
            />
          );
        })}
      </div>
      <span aria-live="polite" className="text-center text-[12px]/4 text-muted-foreground">
        {size.rows} × {size.columns}
      </span>
    </div>
  );
}
