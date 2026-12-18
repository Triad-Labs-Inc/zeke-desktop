import {
  studioMaxSheetFrozenCols,
  studioMaxSheetFrozenRows,
  type StudioSheetCell,
  type StudioSheetCellAlign,
} from "@zeke/shared/studioSheets";
import {
  AlignCenterIcon,
  AlignLeftIcon,
  AlignRightIcon,
  BarChart3Icon,
  BoldIcon,
  CheckIcon,
  ChevronDownIcon,
  DownloadIcon,
  FilterIcon,
  ItalicIcon,
  LockIcon,
  PanelTopIcon,
  Redo2Icon,
  Undo2Icon,
} from "lucide-react";
import { memo, type ReactNode } from "react";
import { studioSheetNumberFormatPresets } from "../../lib/studioSheetsGridModel.ts";
import { useNarrowEditor } from "../../lib/useNarrowWindow.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";
import {
  StudioSheetsColorControls,
  StudioSheetsQuickFormats,
} from "./studio-sheets-format-controls.tsx";
import type { SheetCommentAction } from "./studio-sheets-comments.tsx";

/**
 * What a grid's owner may put in its toolbar's place (`renderToolbar`):
 * the toolbar itself, and the filter's toggle, which works for anyone.
 */
export interface SheetsToolbarSlot {
  readonly toolbar: ReactNode;
  readonly filterOpen: boolean;
  readonly filterActive: boolean;
  readonly onToggleFilter: () => void;
  /** Comment on the selection (a commenter's button); `null` where comments are off. */
  readonly comment?: SheetCommentAction | null;
}

export interface StudioSheetsToolbarProps {
  readonly readOnly: boolean;
  readonly saving: boolean;
  readonly activeCell: StudioSheetCell | undefined;
  readonly frozenRows: number;
  readonly frozenCols: number;
  readonly activeRow: number;
  readonly activeCol: number;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly filterOpen: boolean;
  readonly filterActive: boolean;
  readonly chartsOpen: boolean;
  readonly chartCount: number;
  readonly formulaErrorCount: number;
  readonly exporting?: boolean;
  readonly onUndo: () => void;
  readonly onRedo: () => void;
  readonly onApplyNumberFormat: (format: string | null) => void;
  readonly onToggleBold: () => void;
  readonly onToggleItalic: () => void;
  readonly onSetAlign: (align: StudioSheetCellAlign) => void;
  readonly onSetTextColor?: ((textColor: string | undefined) => void) | undefined;
  readonly onSetFillColor?: ((bgColor: string | undefined) => void) | undefined;
  readonly onSetFreeze: (frozenRows: number, frozenCols: number) => void;
  readonly onToggleFilter: () => void;
  readonly onToggleCharts: () => void;
  readonly onExportXlsx?: (() => void) | undefined;
  readonly onExportCsv?: (() => void) | undefined;
}

const activeFormatLabel = (format: string | undefined): string => {
  if (format === undefined) {
    return "General";
  }
  const preset = studioSheetNumberFormatPresets.find((p) => p.format === format);
  return preset !== undefined ? preset.label : format;
};

/**
 * The grid's toolbar (D23). It wraps rather than clips; in a window under
 * 1,180 px (F31) the three alignment buttons fold into one Align menu.
 */
export const StudioSheetsToolbar = memo(function StudioSheetsToolbar({
  readOnly,
  saving,
  activeCell,
  frozenRows,
  frozenCols,
  activeRow,
  activeCol,
  canUndo,
  canRedo,
  filterOpen,
  filterActive,
  chartsOpen,
  chartCount,
  formulaErrorCount,
  exporting = false,
  onUndo,
  onRedo,
  onApplyNumberFormat,
  onToggleBold,
  onToggleItalic,
  onSetAlign,
  onSetTextColor,
  onSetFillColor,
  onSetFreeze,
  onToggleFilter,
  onToggleCharts,
  onExportXlsx,
  onExportCsv,
}: StudioSheetsToolbarProps) {
  const isBold = activeCell?.style?.bold === true;
  const isItalic = activeCell?.style?.italic === true;
  const align = activeCell?.style?.align;
  const currentFormat = activeCell?.numberFormat ?? "__general__";
  const hasFreeze = frozenRows > 0 || frozenCols > 0;
  const narrow = useNarrowEditor();

  return (
    <div
      role="toolbar"
      aria-label="Spreadsheet formatting and view controls"
      className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border bg-card px-2.5 py-1.5"
    >
      {!readOnly ? (
        <>
          <div className="inline-flex items-center gap-0.5">
            <Button
              type="button"
              variant="ghost"
              size="md"
              disabled={!canUndo}
              onClick={onUndo}
              aria-label="Undo"
              title="Undo (Cmd/Ctrl+Z)"
              className="size-6 p-0 [&_svg]:size-3.5"
            >
              <Undo2Icon aria-hidden="true" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="md"
              disabled={!canRedo}
              onClick={onRedo}
              aria-label="Redo"
              title="Redo (Cmd/Ctrl+Shift+Z)"
              className="size-6 p-0 [&_svg]:size-3.5"
            >
              <Redo2Icon aria-hidden="true" />
            </Button>
          </div>

          <span aria-hidden="true" className="mx-0.5 h-4 w-px bg-border" />

          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="outline"
                  size="md"
                  aria-label="Number format"
                  className="h-6 gap-1 px-2 text-[11px]"
                />
              }
            >
              <span className="max-w-24 truncate">
                {activeFormatLabel(activeCell?.numberFormat)}
              </span>
              <ChevronDownIcon aria-hidden="true" className="size-3 text-muted-foreground" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuRadioGroup
                value={currentFormat}
                onValueChange={(nextValue) => {
                  onApplyNumberFormat(nextValue === "__general__" ? null : nextValue);
                }}
              >
                <DropdownMenuLabel>Number format</DropdownMenuLabel>
                <DropdownMenuSeparator />
                {studioSheetNumberFormatPresets.map((preset) => (
                  <DropdownMenuRadioItem
                    key={preset.id}
                    value={preset.format ?? "__general__"}
                    label={preset.label}
                    closeOnSelect
                  >
                    <span className="font-medium">{preset.label}</span>
                    <span className="ml-auto pl-4 font-mono text-[11px] text-muted-foreground">
                      {preset.example}
                    </span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>

          <StudioSheetsQuickFormats
            activeCell={activeCell}
            onApplyNumberFormat={onApplyNumberFormat}
          />

          <div className="inline-flex items-center gap-0.5">
            <Button
              type="button"
              variant={isBold ? "secondary" : "ghost"}
              size="md"
              aria-label="Bold"
              aria-pressed={isBold}
              onClick={onToggleBold}
              className="size-6 p-0 [&_svg]:size-3.5"
            >
              <BoldIcon aria-hidden="true" />
            </Button>
            <Button
              type="button"
              variant={isItalic ? "secondary" : "ghost"}
              size="md"
              aria-label="Italic"
              aria-pressed={isItalic}
              onClick={onToggleItalic}
              className="size-6 p-0 [&_svg]:size-3.5"
            >
              <ItalicIcon aria-hidden="true" />
            </Button>
          </div>

          {onSetTextColor !== undefined && onSetFillColor !== undefined ? (
            <StudioSheetsColorControls
              activeCell={activeCell}
              onSetTextColor={onSetTextColor}
              onSetFillColor={onSetFillColor}
            />
          ) : null}

          {narrow ? (
            <AlignMenu align={align} onSetAlign={onSetAlign} />
          ) : (
            <div className="inline-flex items-center gap-0.5">
              <Button
                type="button"
                variant={align === "left" ? "secondary" : "ghost"}
                size="md"
                aria-label="Align left"
                aria-pressed={align === "left"}
                onClick={() => onSetAlign("left")}
                className="size-6 p-0 [&_svg]:size-3.5"
              >
                <AlignLeftIcon aria-hidden="true" />
              </Button>
              <Button
                type="button"
                variant={align === "center" ? "secondary" : "ghost"}
                size="md"
                aria-label="Align center"
                aria-pressed={align === "center"}
                onClick={() => onSetAlign("center")}
                className="size-6 p-0 [&_svg]:size-3.5"
              >
                <AlignCenterIcon aria-hidden="true" />
              </Button>
              <Button
                type="button"
                variant={align === "right" ? "secondary" : "ghost"}
                size="md"
                aria-label="Align right"
                aria-pressed={align === "right"}
                onClick={() => onSetAlign("right")}
                className="size-6 p-0 [&_svg]:size-3.5"
              >
                <AlignRightIcon aria-hidden="true" />
              </Button>
            </div>
          )}

          <span aria-hidden="true" className="mx-0.5 h-4 w-px bg-border" />

          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant={hasFreeze ? "secondary" : "ghost"}
                  size="md"
                  aria-label="Freeze headers"
                  className="h-6 gap-1 px-2 text-[11px] [&_svg]:size-3"
                />
              }
            >
              <PanelTopIcon aria-hidden="true" />
              <span>{hasFreeze ? `Frozen ${frozenRows}r/${frozenCols}c` : "Freeze"}</span>
              <ChevronDownIcon aria-hidden="true" className="size-3 text-muted-foreground" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuGroup>
                <DropdownMenuLabel>Freeze panes</DropdownMenuLabel>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={() => onSetFreeze(1, frozenCols)}>
                  Freeze top row
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => onSetFreeze(frozenRows, 1)}>
                  Freeze first column
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => onSetFreeze(1, 1)}>
                  Freeze top row &amp; first column
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() =>
                    onSetFreeze(
                      Math.min(studioMaxSheetFrozenRows, Math.max(0, activeRow - 1)),
                      Math.min(studioMaxSheetFrozenCols, Math.max(0, activeCol - 1)),
                    )
                  }
                >
                  Freeze up to current cell
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem disabled={!hasFreeze} onClick={() => onSetFreeze(0, 0)}>
                  Unfreeze all
                </DropdownMenuItem>
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </>
      ) : (
        <span
          data-testid="sheets-readonly-badge"
          className="inline-flex items-center gap-1 rounded-sm border border-border bg-muted/60 px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
        >
          <LockIcon aria-hidden="true" className="size-3" />
          Read-only version
        </span>
      )}

      <Button
        type="button"
        variant={filterOpen || filterActive ? "secondary" : "ghost"}
        size="md"
        aria-label="Filter column"
        aria-pressed={filterOpen || filterActive}
        onClick={onToggleFilter}
        className="h-6 gap-1 px-2 text-[11px] [&_svg]:size-3"
      >
        <FilterIcon aria-hidden="true" />
        <span>{filterActive ? "Filtered" : "Filter"}</span>
      </Button>

      <Button
        type="button"
        variant={chartsOpen ? "secondary" : "ghost"}
        size="md"
        aria-label="Toggle charts panel"
        aria-pressed={chartsOpen}
        onClick={onToggleCharts}
        className="h-6 gap-1 px-2 text-[11px] [&_svg]:size-3"
      >
        <BarChart3Icon aria-hidden="true" />
        <span>Charts{chartCount > 0 ? ` (${chartCount})` : ""}</span>
      </Button>

      {onExportXlsx !== undefined || onExportCsv !== undefined ? (
        <>
          <span aria-hidden="true" className="mx-0.5 h-4 w-px bg-border" />
          {onExportXlsx !== undefined ? (
            <Button
              type="button"
              variant="ghost"
              size="md"
              disabled={exporting}
              onClick={onExportXlsx}
              aria-label="Export XLSX"
              className="h-6 gap-1 px-2 text-[11px] [&_svg]:size-3"
            >
              <DownloadIcon aria-hidden="true" />
              <span>Export XLSX</span>
            </Button>
          ) : null}
          {onExportCsv !== undefined ? (
            <Button
              type="button"
              variant="ghost"
              size="md"
              disabled={exporting}
              onClick={onExportCsv}
              aria-label="Export CSV"
              className="h-6 gap-1 px-2 text-[11px] [&_svg]:size-3"
            >
              <DownloadIcon aria-hidden="true" />
              <span>Export CSV</span>
            </Button>
          ) : null}
        </>
      ) : null}

      <div className="ml-auto flex items-center gap-2 text-[11px] text-muted-foreground">
        {formulaErrorCount > 0 ? (
          <span
            data-testid="sheets-formula-error-count"
            className="rounded-sm bg-destructive/10 px-1.5 py-0.5 font-medium text-destructive"
          >
            {formulaErrorCount} formula {formulaErrorCount === 1 ? "error" : "errors"}
          </span>
        ) : null}
        {saving ? (
          <span
            data-testid="sheets-saving-indicator"
            className={cn("text-[11px] text-muted-foreground")}
          >
            Saving…
          </span>
        ) : null}
      </div>
    </div>
  );
});

const alignChoices: ReadonlyArray<{
  readonly align: StudioSheetCellAlign;
  readonly label: string;
  readonly Icon: typeof AlignLeftIcon;
}> = [
  { align: "left", label: "Align left", Icon: AlignLeftIcon },
  { align: "center", label: "Align center", Icon: AlignCenterIcon },
  { align: "right", label: "Align right", Icon: AlignRightIcon },
];

/**
 * The alignment buttons folded into one menu, its button showing the cell's
 * alignment. Plain items rather than radio ones: choosing the current
 * alignment again still applies it to the whole selection, as the buttons do.
 */
function AlignMenu({
  align,
  onSetAlign,
}: {
  align: StudioSheetCellAlign | undefined;
  onSetAlign: (align: StudioSheetCellAlign) => void;
}) {
  const Shown = alignChoices.find((choice) => choice.align === align)?.Icon ?? AlignLeftIcon;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant={align === undefined ? "ghost" : "secondary"}
            size="md"
            aria-label="Align"
            className="h-6 gap-0.5 px-1 [&_svg]:size-3.5"
          />
        }
      >
        <Shown aria-hidden="true" />
        <ChevronDownIcon aria-hidden="true" className="size-3! text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {alignChoices.map(({ align: each, label, Icon }) => (
          <DropdownMenuItem
            key={each}
            label={label}
            data-current={each === align ? "" : undefined}
            aria-current={each === align ? "true" : undefined}
            onSelect={() => {
              onSetAlign(each);
            }}
            className="pr-7 data-current:font-medium"
          >
            <Icon aria-hidden="true" className="size-3.5" />
            {label}
            {each === align ? (
              <CheckIcon aria-hidden="true" className="absolute right-2 size-3.5!" />
            ) : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
