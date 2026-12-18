import type { StudioSlideShapeKind } from "@zeke/shared/studioSlides";
import {
  studioSlideChartPickerKinds,
  type StudioSlideChartPickerKind,
} from "@zeke/shared/studioSlidesCharts";
import { ChevronDownIcon, PlusIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "../ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";
import { ToolbarButton } from "../ui/toolbar.tsx";
import { SlideTableSizePicker } from "./studio-slides-table-picker.tsx";

/** A shape the Insert menu offers; a line is its own item. */
export type SlideInsertShape = Exclude<StudioSlideShapeKind, "line">;

/** What can be put on a slide from the Insert menu, its icons and its keys. */
export type SlideInsert =
  | { readonly kind: "text" }
  | { readonly kind: "image" }
  | { readonly kind: "shape"; readonly shape: SlideInsertShape }
  | { readonly kind: "line" }
  | { readonly kind: "table"; readonly rows: number; readonly columns: number }
  | { readonly kind: "chart"; readonly chartKind: StudioSlideChartPickerKind };

/** ⌃M adds a slide: the design's ⌘M is macOS's Minimize. */
export const newSlideShortcut = "Control+M";

/** Whether a key press is ⌃M, the new-slide shortcut. */
export const isNewSlideKey = (event: {
  readonly key: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
}): boolean =>
  event.ctrlKey &&
  !event.metaKey &&
  !event.altKey &&
  !event.shiftKey &&
  event.key.toLowerCase() === "m";

/** T inserts a text box and L a line, while the slide or the editor has the keys. */
export const slideInsertForKey = (event: {
  readonly key: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
}): SlideInsert | null => {
  if (event.metaKey || event.ctrlKey || event.altKey) {
    return null;
  }
  const key = event.key.toLowerCase();
  return key === "t" ? { kind: "text" } : key === "l" ? { kind: "line" } : null;
};

const shapeChoices: ReadonlyArray<{
  readonly shape: SlideInsertShape;
  readonly label: string;
  /** The small outline drawn beside the name, as in the design. */
  readonly icon: string;
}> = [
  { shape: "rect", label: "Rectangle", icon: "h-3 w-[18px]" },
  { shape: "roundRect", label: "Rounded rectangle", icon: "h-3 w-[18px] rounded-[4px]" },
  { shape: "ellipse", label: "Ellipse", icon: "h-3 w-[18px] rounded-full" },
  { shape: "pill", label: "Pill", icon: "h-2.5 w-[18px] rounded-full" },
];

function ShapeItems({ onInsert }: { readonly onInsert: (insert: SlideInsert) => void }) {
  return shapeChoices.map((choice) => (
    <DropdownMenuItem
      key={choice.shape}
      onClick={() => onInsert({ kind: "shape", shape: choice.shape })}
      className="gap-2.5"
    >
      <span
        aria-hidden="true"
        className={`${choice.icon} shrink-0 border-[1.6px] border-foreground/70`}
      />
      {choice.label}
    </DropdownMenuItem>
  ));
}

/** A small drawing of each chart type, beside its name. */
const chartIcon: Readonly<Record<StudioSlideChartPickerKind, string>> = {
  column: "M5 20V11M10 20V6M15 20v-7M20 20V9",
  line: "m3 17 5-6 4 3 8-9",
  pie: "M12 4a8 8 0 1 0 8 8h-8zM15 2.6A8 8 0 0 1 21.4 9H15z",
  area: "M3 20v-6l5-5 4 3 9-7v15z",
};

function ChartItems({ onInsert }: { readonly onInsert: (insert: SlideInsert) => void }) {
  return studioSlideChartPickerKinds.map((choice) => (
    <DropdownMenuItem
      key={choice.kind}
      onClick={() => onInsert({ kind: "chart", chartKind: choice.kind })}
      className="gap-2.5"
    >
      <svg viewBox="0 0 24 24" aria-hidden="true" className="size-4 shrink-0 text-foreground/70">
        <path
          d={chartIcon[choice.kind]}
          fill="none"
          stroke="currentColor"
          strokeWidth={1.9}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      {choice.label}
    </DropdownMenuItem>
  ));
}

const iconClass = "size-[30px] shrink-0 p-0 text-foreground/75 [&_svg]:size-4";

function InsertIcon({
  label,
  shortcut,
  onClick,
  children,
}: {
  readonly label: string;
  readonly shortcut?: string;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <ToolbarButton
      render={
        <Button
          type="button"
          variant="ghost"
          size="md"
          aria-label={label}
          aria-keyshortcuts={shortcut}
          title={label}
          onClick={onClick}
          className={iconClass}
        />
      }
    >
      {children}
    </ToolbarButton>
  );
}

/**
 * The toolbar's insert group, as in the design: shortcuts for a text box, a
 * picture, a shape and a line, then the Insert menu with every kind and a
 * new slide. A narrow pane keeps only the menu.
 */
export function StudioSlidesInsertTools({
  compact,
  onInsert,
  onNewSlide,
}: {
  readonly compact: boolean;
  readonly onInsert: (insert: SlideInsert) => void;
  readonly onNewSlide: () => void;
}) {
  const strokeProps = {
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.9,
    strokeLinecap: "round",
    strokeLinejoin: "round",
  } as const;
  return (
    <>
      {compact ? null : (
        <>
          <InsertIcon label="Text box" shortcut="T" onClick={() => onInsert({ kind: "text" })}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M5 6V4h14v2M12 4v16M9 20h6" {...strokeProps} strokeWidth={2} />
            </svg>
          </InsertIcon>
          <InsertIcon label="Image" onClick={() => onInsert({ kind: "image" })}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <rect x="3" y="5" width="18" height="14" rx="2" {...strokeProps} />
              <circle cx="9" cy="10" r="1.8" {...strokeProps} strokeWidth={1.8} />
              <path d="m3 17 5-5 4 4 3-3 6 6" {...strokeProps} />
            </svg>
          </InsertIcon>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="md"
                  aria-label="Shape"
                  title="Shape"
                  className={iconClass}
                />
              }
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <rect x="3" y="3" width="11" height="11" rx="1.5" {...strokeProps} />
                <circle cx="15" cy="15" r="6" {...strokeProps} className="fill-background" />
              </svg>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-[196px]">
              <ShapeItems onInsert={onInsert} />
            </DropdownMenuContent>
          </DropdownMenu>
          <InsertIcon label="Line" shortcut="L" onClick={() => onInsert({ kind: "line" })}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M5 19 19 5" {...strokeProps} strokeWidth={2} />
            </svg>
          </InsertIcon>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="md"
                  aria-label="Chart"
                  title="Chart"
                  className={iconClass}
                />
              }
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M4 4v16h16M8 16v-5M12 16V8M16 16v-3" {...strokeProps} />
              </svg>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-[160px]">
              <ChartItems onInsert={onInsert} />
            </DropdownMenuContent>
          </DropdownMenu>
        </>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="md"
              className="h-[30px] shrink-0 gap-1 px-1.5 text-[13px] font-normal text-muted-foreground [&_svg]:size-2.5"
            />
          }
        >
          {compact ? <PlusIcon aria-hidden="true" className="!size-[15px]" /> : null}
          Insert
          <ChevronDownIcon aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-[236px]">
          <DropdownMenuItem aria-keyshortcuts="T" onClick={() => onInsert({ kind: "text" })}>
            <span className="flex-1">Text box</span>
            <span className="text-muted-foreground">T</span>
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => onInsert({ kind: "image" })}>
            <span className="flex-1">Image…</span>
            <span className="text-muted-foreground">from file or paste</span>
          </DropdownMenuItem>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>Shape</DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-[196px]">
              <ShapeItems onInsert={onInsert} />
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuItem aria-keyshortcuts="L" onClick={() => onInsert({ kind: "line" })}>
            <span className="flex-1">Line</span>
            <span className="text-muted-foreground">L</span>
          </DropdownMenuItem>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>Table</DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <SlideTableSizePicker
                onPick={(rows, columns) => onInsert({ kind: "table", rows, columns })}
              />
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>Chart</DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-[160px]">
              <ChartItems onInsert={onInsert} />
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            label="New slide"
            aria-keyshortcuts={newSlideShortcut}
            onClick={onNewSlide}
          >
            <span className="flex-1">New slide</span>
            <span className="text-muted-foreground">⌃M</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}
