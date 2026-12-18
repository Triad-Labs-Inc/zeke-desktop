import type { StudioSlidesCommand } from "@zeke/shared/studioSlidesCommands";
import {
  elementBox,
  scaleBoxInto,
  selectionFrame,
  sizeKeepingRatio,
  type SlideAlignment,
  type SlideBox,
} from "@zeke/shared/studioSlidesGeometry";
import { isOneGroup } from "@zeke/shared/studioSlidesGroups";
import type {
  StudioSlide,
  StudioSlideElement,
  StudioSlideResolvedAsset,
  StudioSlideTheme,
} from "@zeke/shared/studioSlides";
import { XIcon } from "lucide-react";
import { type KeyboardEvent, memo, type ReactNode, useState } from "react";
import type { SlidesApplyOptions } from "../../lib/slidesSession.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs.tsx";
import { ChartFormat } from "./studio-slides-chart-format.tsx";
import type { SlideCommentAction } from "./studio-slides-comment-draft.tsx";
import type { SlideChartPanelTools } from "./studio-slides-chart-overlay.tsx";
import { NumberField, PanelButton } from "./studio-slides-format-fields.tsx";
import {
  ImageFormat,
  LineFormat,
  ShapeFormat,
  shapeTitle,
} from "./studio-slides-object-format.tsx";
import { SlideFormat } from "./studio-slides-slide-format.tsx";
import type { SlideTableCellEditing } from "./studio-slides-table-editor.tsx";
import { TableFormat, tableTitle } from "./studio-slides-table-format.tsx";
import { type SlideTextFormatTools, StudioSlidesTextFormat } from "./studio-slides-text-format.tsx";
import {
  alignCommand,
  alignments,
  alignTarget,
  arrangeCommand,
  canDistribute,
  canGroup,
  canUngroup,
  groupCommand,
  minFrameSize,
  ungroupCommand,
  distributeCommand,
  distributions,
  placeCommand,
  turnCommand,
} from "./studio-slides-object-actions.ts";

/** The panel's tabs: the selection's format, the slide's own, or a Space deck's comments. */
export type SlidesPanelTab = "format" | "slide" | "comments";

/** A Space deck's Comments tab in the panel; none in Studio. */
export interface SlidesCommentsTab {
  /** Open threads in the whole deck, said beside the tab's name when there are any. */
  readonly openCount: number;
  readonly content: ReactNode;
}

export interface StudioSlidesFormatPanelProps {
  readonly slide: StudioSlide;
  readonly slideNumber: number;
  readonly tab: SlidesPanelTab;
  readonly onTabChange: (tab: SlidesPanelTab) => void;
  /** A third tab, after Format and Slide, for a Space deck's editor. */
  readonly comments?: SlidesCommentsTab | undefined;
  /** The selected objects, in drawing order; may be empty. */
  readonly selected: ReadonlyArray<StudioSlideElement>;
  readonly canEdit: boolean;
  /** Whether several objects align to the slide rather than to their own bounds. */
  readonly alignToSlide: boolean;
  readonly onAlignToSlideChange: (toSlide: boolean) => void;
  readonly apply: (
    commands: ReadonlyArray<StudioSlidesCommand>,
    options?: SlidesApplyOptions,
  ) => boolean;
  readonly theme: StudioSlideTheme;
  /** Every picture's data the deck can show, by asset id. */
  readonly images: Readonly<Record<string, StudioSlideResolvedAsset>>;
  /** The text tools, while the selection is one text box. */
  readonly textTools: SlideTextFormatTools | null;
  /** In a narrow pane the panel is a drawer: it holds the text tools and closes with ✕ or Escape. */
  readonly drawer: { readonly onClose: () => void } | null;
  /** Opens the picker for a picture to put in place of the selected one. */
  readonly onReplaceImage: () => void;
  /** The table cell being typed in, which the table's row and column actions act on. */
  readonly tableCell: SlideTableCellEditing | null;
  readonly onTableCellChange: (cell: SlideTableCellEditing) => void;
  /** The chart data grid's state, for a selected chart. */
  readonly chartTools: SlideChartPanelTools;
  /** Arrange's Comment button (board B7), where comments may be written; none in Studio. */
  readonly comment?: SlideCommentAction | undefined;
  /** The Layout and Theme menus for the Slide tab, where a narrow toolbar has no room for them. */
  readonly slideMenus?: ReactNode;
}

const kindName: Readonly<Record<StudioSlideElement["kind"], string>> = {
  text: "Text box",
  shape: "Shape",
  image: "Image",
  table: "Table",
  chart: "Chart",
};

const titleOf = (
  selected: ReadonlyArray<StudioSlideElement>,
  tableCell: SlideTableCellEditing | null,
) => {
  const only = selected.length === 1 ? selected[0] : undefined;
  if (only === undefined) {
    return isOneGroup(selected) ? `Group of ${selected.length}` : `${selected.length} objects`;
  }
  if (only.kind === "table") {
    return tableTitle(tableCell?.elementId === only.id ? tableCell : null);
  }
  return only.kind === "shape" ? shapeTitle(only) : kindName[only.kind];
};

/** Icons for the six align buttons, from the design. */
const alignIcon: Readonly<Record<SlideAlignment, ReadonlyArray<string>>> = {
  left: ["M4 3v18", "M7 6h12v4H7z", "M7 14h8v4H7z"],
  centre: ["M12 3v18", "M5 6h14v4H5z", "M7 14h10v4H7z"],
  right: ["M20 3v18", "M5 6h12v4H5z", "M9 14h8v4H9z"],
  top: ["M3 4h18", "M6 7h4v12H6z", "M14 7h4v8h-4z"],
  middle: ["M3 12h18", "M6 5h4v14H6z", "M14 7h4v10h-4z"],
  bottom: ["M3 20h18", "M6 5h4v12H6z", "M14 9h4v8h-4z"],
};

/**
 * The Format panel for the selection: its position and size in slide units,
 * align and distribute, and its place in the stack. Every change is one undo
 * step.
 */
export const StudioSlidesFormatPanel = memo(function StudioSlidesFormatPanel(
  props: StudioSlidesFormatPanelProps,
) {
  const {
    slide,
    slideNumber,
    tab,
    onTabChange,
    theme,
    canEdit,
    apply,
    drawer,
    comments,
    slideMenus,
  } = props;
  const shown = tab === "comments" && comments === undefined ? "format" : tab;
  return (
    <FormatPanelShell
      tab={shown}
      onTabChange={onTabChange}
      drawer={drawer}
      commentsCount={comments?.openCount ?? null}
    >
      {shown === "comments" ? (
        comments?.content
      ) : shown === "slide" ? (
        <SlideFormat
          slide={slide}
          slideNumber={slideNumber}
          theme={theme}
          canEdit={canEdit}
          apply={apply}
          menus={slideMenus}
        />
      ) : (
        <SelectionFormat {...props} />
      )}
    </FormatPanelShell>
  );
});

/** The Format tab: what the selection can change, or a hint while nothing is selected. */
function SelectionFormat({
  slide,
  selected,
  canEdit,
  alignToSlide,
  onAlignToSlideChange,
  apply,
  theme,
  images,
  textTools,
  drawer,
  onReplaceImage,
  tableCell,
  onTableCellChange,
  chartTools,
  comment,
}: StudioSlidesFormatPanelProps) {
  const [lockRatio, setLockRatio] = useState(false);
  const boxes = selected.map(elementBox);
  const only = boxes.length === 1 ? boxes[0] : undefined;
  const frame = selectionFrame(boxes);
  const minSize = minFrameSize(selected);
  if (frame === null) {
    // Kept in place with nothing selected, so the slide beside it never moves.
    return (
      <p className="px-4 py-4 text-muted-foreground">
        Select an object to set its position, size and place in the stack, or set the slide&apos;s
        background on the Slide tab.
      </p>
    );
  }
  const rotations = new Set(boxes.map((b) => b.rotation));
  const sharedRotation = rotations.size === 1 ? boxes[0]!.rotation : null;

  const setBoxes = (next: ReadonlyArray<SlideBox>) => apply([placeCommand(slide, selected, next)]);

  /** Moves or resizes the selection so its frame becomes `to`. */
  const reframe = (to: SlideBox) => {
    const target = {
      ...to,
      width: Math.max(minSize, to.width),
      height: Math.max(minSize, to.height),
    };
    setBoxes(only !== undefined ? [target] : boxes.map((box) => scaleBoxInto(box, frame, target)));
  };

  const setSize = (field: "width" | "height", value: number) => {
    if (lockRatio) {
      // One factor for both sides, so the ratio holds at the smallest and largest sizes too.
      reframe({ ...frame, ...sizeKeepingRatio(frame, field, value, minSize) });
    } else {
      reframe({ ...frame, [field]: value });
    }
  };

  const one = selected.length === 1 ? selected[0] : undefined;
  const title = titleOf(selected, tableCell);
  return (
    <div className="flex flex-col py-1.5">
      <h3 className="px-4 pb-1.5 pt-2.5 text-[14px]/5 font-semibold text-foreground">{title}</h3>

      <section
        aria-label="Position and size"
        className="flex flex-col gap-2 border-b border-border px-4 pb-3.5 pt-2.5"
      >
        <h4 className="font-semibold text-muted-foreground">Position and size</h4>
        <div className="flex gap-2">
          <NumberField
            label="X"
            name="X position"
            value={frame.x}
            disabled={!canEdit}
            onCommit={(x) => reframe({ ...frame, x })}
          />
          <NumberField
            label="Y"
            name="Y position"
            value={frame.y}
            disabled={!canEdit}
            onCommit={(y) => reframe({ ...frame, y })}
          />
          <NumberField
            label="↻"
            name="Rotation"
            unit="°"
            value={sharedRotation}
            disabled={!canEdit}
            onCommit={(deg) => apply([turnCommand(slide, selected, deg)])}
          />
        </div>
        <div className="flex gap-2">
          <NumberField
            label="W"
            name="Width"
            value={frame.width}
            disabled={!canEdit}
            onCommit={(w) => setSize("width", w)}
          />
          <NumberField
            label="H"
            name="Height"
            value={frame.height}
            disabled={!canEdit}
            onCommit={(h) => setSize("height", h)}
          />
          <Button
            type="button"
            variant="ghost"
            size="md"
            aria-pressed={lockRatio}
            disabled={!canEdit}
            onClick={() => setLockRatio((on) => !on)}
            className="h-7 flex-1 basis-0 px-1 text-[12px] font-normal text-muted-foreground aria-pressed:bg-accent aria-pressed:text-foreground"
          >
            Lock ratio
          </Button>
        </div>
      </section>

      {one?.kind === "text" && textTools !== null ? (
        <StudioSlidesTextFormat
          tools={textTools}
          theme={theme}
          canEdit={canEdit}
          withMarks={drawer !== null}
        />
      ) : null}
      {one?.kind === "shape" && one.shape !== "line" ? (
        <ShapeFormat slideId={slide.id} shape={one} theme={theme} canEdit={canEdit} apply={apply} />
      ) : null}
      {one?.kind === "shape" && one.shape === "line" ? (
        <LineFormat slideId={slide.id} line={one} theme={theme} canEdit={canEdit} apply={apply} />
      ) : null}
      {one?.kind === "image" ? (
        <ImageFormat
          slideId={slide.id}
          image={one}
          asset={Object.hasOwn(images, one.assetId) ? images[one.assetId] : undefined}
          theme={theme}
          canEdit={canEdit}
          apply={apply}
          onReplace={onReplaceImage}
        />
      ) : null}

      {one?.kind === "table" ? (
        <TableFormat
          slideId={slide.id}
          table={one}
          cell={tableCell?.elementId === one.id ? tableCell : null}
          theme={theme}
          canEdit={canEdit}
          apply={apply}
          onCellChange={(cell) => onTableCellChange({ elementId: one.id, ...cell })}
        />
      ) : null}

      {one?.kind === "chart" ? (
        <ChartFormat
          slideId={slide.id}
          element={one}
          theme={theme}
          canEdit={canEdit}
          apply={apply}
          dataOpen={chartTools.dataOpen}
          onEditData={chartTools.onToggleData}
          sourceOnSlide={one.chartId !== undefined && chartTools.inlineChartIds.has(one.chartId)}
        />
      ) : null}

      <section aria-label="Align" className="flex flex-col gap-2 px-4 pb-3.5 pt-3">
        <div className="flex justify-between">
          <h4 className="font-semibold text-muted-foreground">Align</h4>
          <Button
            type="button"
            variant="ghost"
            size="md"
            aria-pressed={alignTarget(selected, alignToSlide) === "slide"}
            disabled={!canEdit || selected.length < 2}
            onClick={() => onAlignToSlideChange(!alignToSlide)}
            className="h-auto px-1 py-0 text-[12px] font-normal text-muted-foreground aria-pressed:bg-accent aria-pressed:text-foreground"
          >
            to slide
          </Button>
        </div>
        <div className="flex gap-1">
          {alignments.map(({ alignment, label }) => (
            <Button
              key={alignment}
              type="button"
              variant="ghost"
              size="md"
              aria-label={label}
              title={label}
              disabled={!canEdit}
              onClick={() => apply([alignCommand(slide, selected, alignment, alignToSlide)])}
              className="h-7 w-9 shrink-0 bg-muted p-0 text-muted-foreground [&_svg]:size-4"
            >
              <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor">
                {alignIcon[alignment].map((d, i) => (
                  <path
                    key={d}
                    d={d}
                    strokeWidth={i === 0 ? 2 : 1.9}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                ))}
              </svg>
            </Button>
          ))}
        </div>
        <div className="flex gap-1.5">
          {distributions.map(({ axis, label }) => (
            <PanelButton
              key={axis}
              disabled={!canEdit || !canDistribute(selected)}
              onClick={() => apply([distributeCommand(slide, selected, axis)])}
            >
              {label}
            </PanelButton>
          ))}
        </div>
      </section>

      <section
        aria-label="Arrange"
        className="flex flex-col gap-2 border-t border-border px-4 py-3"
      >
        <h4 className="font-semibold text-muted-foreground">Arrange</h4>
        <div className="flex flex-wrap gap-1.5">
          <PanelButton
            disabled={!canEdit}
            onClick={() => apply([arrangeCommand(slide, selected, "forward")])}
          >
            Bring forward
          </PanelButton>
          <PanelButton
            disabled={!canEdit}
            onClick={() => apply([arrangeCommand(slide, selected, "backward")])}
          >
            Send backward
          </PanelButton>
          {comment === undefined ? null : (
            <PanelButton disabled={!comment.enabled} onClick={comment.start}>
              Comment
            </PanelButton>
          )}
          <PanelButton
            disabled={!canEdit || !canGroup(selected)}
            onClick={() => apply([groupCommand(slide, selected)])}
          >
            Group
          </PanelButton>
          {canUngroup(selected) ? (
            <PanelButton
              disabled={!canEdit}
              onClick={() => apply([ungroupCommand(slide, selected)])}
            >
              Ungroup
            </PanelButton>
          ) : null}
        </div>
      </section>
    </div>
  );
}

/**
 * The panel's frame and its Format and Slide tabs, the same whether or not
 * anything is selected. As a drawer it also closes with ✕ or Escape.
 */
function FormatPanelShell({
  tab,
  onTabChange,
  drawer,
  commentsCount,
  children,
}: {
  readonly tab: SlidesPanelTab;
  readonly onTabChange: (tab: SlidesPanelTab) => void;
  readonly drawer: { readonly onClose: () => void } | null;
  /** The open threads beside the Comments tab; `null` for no Comments tab. */
  readonly commentsCount: number | null;
  readonly children: ReactNode;
}) {
  return (
    <SidePanelFrame
      label={tab === "comments" ? "Comments" : "Format"}
      drawer={drawer}
      className="overflow-y-auto text-[12px]/4"
    >
      <Tabs<SlidesPanelTab>
        value={tab}
        onValueChange={(value) => {
          if (value !== null) onTabChange(value);
        }}
        className={tab === "comments" ? "min-h-0 flex-1 gap-0" : "gap-0"}
      >
        <div className="flex h-11 shrink-0 items-center justify-between border-b border-border pr-2 pl-4">
          <TabsList aria-label="Format panel" className="h-11 gap-4">
            <TabsTrigger value="format" className="h-11 text-[13px]">
              Format
            </TabsTrigger>
            <TabsTrigger value="slide" className="h-11 text-[13px]">
              Slide
            </TabsTrigger>
            {commentsCount === null ? null : (
              <TabsTrigger value="comments" className="h-11 text-[13px]">
                {commentsTabLabel(commentsCount)}
              </TabsTrigger>
            )}
          </TabsList>
          <DrawerCloseButton drawer={drawer} label="Close Format" />
        </div>
        <TabsContent
          value={tab}
          className={
            tab === "comments"
              ? "flex min-h-0 flex-1 flex-col rounded-none focus-visible:outline-offset-[-2px]"
              : "rounded-none focus-visible:outline-offset-[-2px]"
          }
        >
          {children}
        </TabsContent>
      </Tabs>
    </SidePanelFrame>
  );
}

/**
 * The right panel's frame (Format's, or a commenter's comments): beside
 * the slide, or in a narrow pane a drawer that also closes with Escape.
 */
function SidePanelFrame({
  label,
  drawer,
  className,
  children,
}: {
  readonly label: string;
  readonly drawer: { readonly onClose: () => void } | null;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    // A field's own Escape puts its value back first and stops there.
    if (drawer !== null && event.key === "Escape" && !event.defaultPrevented) {
      event.preventDefault();
      event.stopPropagation();
      drawer.onClose();
    }
  };
  return (
    <aside
      aria-label={label}
      onKeyDown={onKeyDown}
      className={cn(
        "flex shrink-0 flex-col border-l border-border bg-background",
        drawer !== null ? "w-[280px]" : "w-[296px]",
        className,
      )}
    >
      {children}
    </aside>
  );
}

/** The drawer's ✕, at the end of the panel's top row; none beside the slide. */
function DrawerCloseButton({
  drawer,
  label,
}: {
  readonly drawer: { readonly onClose: () => void } | null;
  readonly label: string;
}) {
  return drawer === null ? null : (
    <Button
      type="button"
      variant="ghost"
      size="md"
      aria-label={label}
      onClick={drawer.onClose}
      className="size-7 p-0 text-muted-foreground [&_svg]:size-4"
    >
      <XIcon aria-hidden="true" />
    </Button>
  );
}

/** "Comments", with the open threads beside it when there are any (board B13: "Comments 3"). */
const commentsTabLabel = (openCount: number): string =>
  openCount > 0 ? `Comments ${openCount}` : "Comments";

/**
 * A commenter's whole right panel (board C18): the deck's comments under
 * a Comments heading drawn as the editor's tab, with nothing that changes
 * the deck (no Format or Slide tab). In a narrow pane it is a drawer
 * that closes with ✕ or Escape.
 */
export function SlidesCommentsPanel({
  openCount,
  drawer,
  children,
}: {
  readonly openCount: number;
  readonly drawer: { readonly onClose: () => void } | null;
  readonly children: ReactNode;
}) {
  return (
    <SidePanelFrame label="Comments" drawer={drawer}>
      <div className="flex h-11 shrink-0 items-center justify-between border-b border-border pr-2 pl-4">
        <h2 className="flex h-11 items-center gap-1.5 border-b-2 border-foreground text-[13px] font-semibold text-foreground">
          {commentsTabLabel(openCount)}
        </h2>
        <DrawerCloseButton drawer={drawer} label="Close comments" />
      </div>
      {children}
    </SidePanelFrame>
  );
}
