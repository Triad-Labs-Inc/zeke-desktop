import type { StudioSheetCell } from "@zeke/shared/studioSheets";
import { PaintBucketIcon } from "lucide-react";
import { memo, type ReactNode } from "react";
import {
  quickCurrencyFormat,
  quickPercentFormat,
  shiftDecimalPlaces,
} from "../../lib/sheetsQuickFormats.ts";
import { Button } from "../ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";

/**
 * The Sheets toolbar's quick formats and colours (board D23), in Studio
 * and in a Space alike: `$`, `%`, one decimal place fewer (`.0`) or more
 * (`.00`), and the text and fill colours a cell's style already holds.
 * Font, size, underline, borders and zoom wait for later (#423).
 */

/** A colour a cell may take, with the name the menu reads out. */
interface SheetSwatch {
  readonly name: string;
  readonly hex: string;
}

/** Text colours: strong enough to read on a white cell. */
export const sheetTextSwatches: ReadonlyArray<SheetSwatch> = [
  { name: "Ink", hex: "#37352F" },
  { name: "Grey", hex: "#72716E" },
  { name: "Red", hex: "#B4412F" },
  { name: "Orange", hex: "#C2603F" },
  { name: "Ochre", hex: "#A27A1E" },
  { name: "Green", hex: "#2F7D4F" },
  { name: "Teal", hex: "#2F8A8A" },
  { name: "Blue", hex: "#5B6FB5" },
  { name: "Purple", hex: "#8A5A9E" },
];

/** Fill colours: light enough for ink text on them. */
export const sheetFillSwatches: ReadonlyArray<SheetSwatch> = [
  { name: "Yellow", hex: "#FDECC8" },
  { name: "Cream", hex: "#FBF4E2" },
  { name: "Green", hex: "#E9F4EC" },
  { name: "Red", hex: "#FBEBE7" },
  { name: "Blue", hex: "#DCE2F0" },
  { name: "Purple", hex: "#E9DEEE" },
  { name: "Teal", hex: "#D5E8E8" },
  { name: "Grey", hex: "#F1F1EF" },
];

const quickButton = "h-6 min-w-6 px-1 text-[12px]";

export interface StudioSheetsQuickFormatsProps {
  readonly activeCell: StudioSheetCell | undefined;
  readonly onApplyNumberFormat: (format: string | null) => void;
}

/** `$`, `%`, `.0` and `.00`, applied to the selection from the active cell's format. */
export const StudioSheetsQuickFormats = memo(function StudioSheetsQuickFormats({
  activeCell,
  onApplyNumberFormat,
}: StudioSheetsQuickFormatsProps) {
  const format = activeCell?.numberFormat;
  return (
    <div className="inline-flex items-center gap-0.5">
      <Button
        type="button"
        variant={format === quickCurrencyFormat ? "secondary" : "ghost"}
        size="md"
        aria-label="Format as currency"
        aria-pressed={format === quickCurrencyFormat}
        title="Format as currency"
        onClick={() => onApplyNumberFormat(quickCurrencyFormat)}
        className={`${quickButton} font-semibold`}
      >
        $
      </Button>
      <Button
        type="button"
        variant={format === quickPercentFormat ? "secondary" : "ghost"}
        size="md"
        aria-label="Format as percent"
        aria-pressed={format === quickPercentFormat}
        title="Format as percent"
        onClick={() => onApplyNumberFormat(quickPercentFormat)}
        className={`${quickButton} font-semibold`}
      >
        %
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="md"
        aria-label="Fewer decimal places"
        title="Fewer decimal places"
        onClick={() => onApplyNumberFormat(shiftDecimalPlaces(format, -1))}
        className={`${quickButton} font-mono`}
      >
        .0
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="md"
        aria-label="More decimal places"
        title="More decimal places"
        onClick={() => onApplyNumberFormat(shiftDecimalPlaces(format, 1))}
        className={`${quickButton} font-mono`}
      >
        .00
      </Button>
    </div>
  );
});

export interface StudioSheetsColorControlsProps {
  readonly activeCell: StudioSheetCell | undefined;
  readonly onSetTextColor: (textColor: string | undefined) => void;
  readonly onSetFillColor: (bgColor: string | undefined) => void;
}

/** Text colour (an A over its colour) and fill colour (a bucket over its colour). */
export const StudioSheetsColorControls = memo(function StudioSheetsColorControls({
  activeCell,
  onSetTextColor,
  onSetFillColor,
}: StudioSheetsColorControlsProps) {
  const textColor = activeCell?.style?.textColor;
  const fillColor = activeCell?.style?.bgColor;
  return (
    <div className="inline-flex items-center gap-0.5">
      <SwatchMenu
        label="Text colour"
        swatches={sheetTextSwatches}
        current={textColor}
        onPick={onSetTextColor}
        icon={<span className="text-[13px]/[13px] font-semibold">A</span>}
        bar={textColor ?? "var(--foreground)"}
      />
      <SwatchMenu
        label="Fill colour"
        swatches={sheetFillSwatches}
        current={fillColor}
        onPick={onSetFillColor}
        icon={<PaintBucketIcon aria-hidden="true" />}
        bar={fillColor ?? "transparent"}
      />
    </div>
  );
});

function SwatchMenu({
  label,
  swatches,
  current,
  onPick,
  icon,
  bar,
}: {
  label: string;
  swatches: ReadonlyArray<SheetSwatch>;
  current: string | undefined;
  onPick: (hex: string | undefined) => void;
  icon: ReactNode;
  bar: string;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="md"
            aria-label={label}
            title={label}
            className="size-6 flex-col gap-px p-0 [&_svg]:size-3"
          />
        }
      >
        {icon}
        <span
          aria-hidden="true"
          className="h-[3px] w-3.5 rounded-[1px] border-[0.5px] border-border"
          style={{ backgroundColor: bar }}
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" aria-label={label}>
        <DropdownMenuGroup>
          <DropdownMenuLabel>{label}</DropdownMenuLabel>
          <DropdownMenuSeparator />
          {swatches.map((swatch) => (
            <DropdownMenuItem key={swatch.hex} onClick={() => onPick(swatch.hex)}>
              <span
                aria-hidden="true"
                className="size-3.5 rounded-[3px] border border-border"
                style={{ backgroundColor: swatch.hex }}
              />
              {swatch.name}
              {current?.toUpperCase() === swatch.hex ? (
                <span className="ml-auto pl-3 text-[11px] text-muted-foreground">Current</span>
              ) : null}
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => onPick(undefined)}>No colour</DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
