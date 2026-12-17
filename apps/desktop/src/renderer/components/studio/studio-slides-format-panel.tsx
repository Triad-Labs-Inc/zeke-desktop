import type { StudioSlidesCommand } from "@zeke/shared/studioSlidesCommands";
import {
  elementBox,
  minElementSize,
  normalizeRotation,
  roundTenth,
  scaleBoxInto,
  selectionFrame,
  sizeKeepingRatio,
  type SlideAlignment,
  type SlideBox,
} from "@zeke/shared/studioSlidesGeometry";
import type { StudioSlide, StudioSlideElement } from "@zeke/shared/studioSlides";
import { type KeyboardEvent, memo, type ReactNode, useState } from "react";
import type { SlidesApplyOptions } from "../../lib/slidesSession.ts";
import { Button } from "../ui/button.tsx";
import {
  alignCommand,
  alignments,
  alignTarget,
  arrangeCommand,
  canDistribute,
  canGroup,
  canUngroup,
  groupCommand,
  isOneGroup,
  ungroupCommand,
  distributeCommand,
  distributions,
  placeCommand,
} from "./studio-slides-object-actions.ts";

export interface StudioSlidesFormatPanelProps {
  readonly slide: StudioSlide;
  /** The selected objects, in drawing order; never empty. */
  readonly selected: ReadonlyArray<StudioSlideElement>;
  readonly canEdit: boolean;
  /** Whether several objects align to the slide rather than to their own bounds. */
  readonly alignToSlide: boolean;
  readonly onAlignToSlideChange: (toSlide: boolean) => void;
  readonly apply: (
    commands: ReadonlyArray<StudioSlidesCommand>,
    options?: SlidesApplyOptions,
  ) => boolean;
}

const kindName: Readonly<Record<StudioSlideElement["kind"], string>> = {
  text: "Text box",
  shape: "Shape",
  image: "Image",
  table: "Table",
  chart: "Chart",
};

const titleOf = (selected: ReadonlyArray<StudioSlideElement>) => {
  const only = selected.length === 1 ? selected[0] : undefined;
  if (only === undefined) {
    return isOneGroup(selected) ? `Group of ${selected.length}` : `${selected.length} objects`;
  }
  return only.kind === "shape" && only.shape === "line" ? "Line" : kindName[only.kind];
};

const shown = (value: number) => String(roundTenth(value));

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
export const StudioSlidesFormatPanel = memo(function StudioSlidesFormatPanel({
  slide,
  selected,
  canEdit,
  alignToSlide,
  onAlignToSlideChange,
  apply,
}: StudioSlidesFormatPanelProps) {
  const [lockRatio, setLockRatio] = useState(false);
  const boxes = selected.map(elementBox);
  const only = boxes.length === 1 ? boxes[0] : undefined;
  const frame = selectionFrame(boxes);
  if (frame === null) {
    // Kept in place with nothing selected, so the slide beside it never moves.
    return (
      <FormatPanelShell>
        <p className="px-4 py-4 text-muted-foreground">
          Select an object to set its position, size and place in the stack.
        </p>
      </FormatPanelShell>
    );
  }
  const rotations = new Set(boxes.map((b) => b.rotation));
  const sharedRotation = rotations.size === 1 ? boxes[0]!.rotation : null;

  const setBoxes = (next: ReadonlyArray<SlideBox>) => apply([placeCommand(slide, selected, next)]);

  /** Moves or resizes the selection so its frame becomes `to`. */
  const reframe = (to: SlideBox) => {
    const min = only !== undefined ? minElementSize(selected[0]!) : 1;
    const target = {
      ...to,
      width: Math.max(min, to.width),
      height: Math.max(min, to.height),
    };
    setBoxes(only !== undefined ? [target] : boxes.map((box) => scaleBoxInto(box, frame, target)));
  };

  const setSize = (field: "width" | "height", value: number) => {
    if (lockRatio) {
      // One factor for both sides, so the ratio holds at the smallest and largest sizes too.
      const min = only !== undefined ? minElementSize(selected[0]!) : 1;
      reframe({ ...frame, ...sizeKeepingRatio(frame, field, value, min) });
    } else {
      reframe({ ...frame, [field]: value });
    }
  };

  return (
    <FormatPanelShell>
      <div className="flex flex-col py-1.5">
        <h3 className="px-4 pb-1.5 pt-2.5 text-[14px]/5 font-semibold text-foreground">
          {titleOf(selected)}
        </h3>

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
              onCommit={(deg) =>
                setBoxes(boxes.map((box) => ({ ...box, rotation: normalizeRotation(deg) })))
              }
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
            {canUngroup(selected) ? (
              <PanelButton
                disabled={!canEdit}
                onClick={() => apply([ungroupCommand(slide, selected)])}
              >
                Ungroup
              </PanelButton>
            ) : (
              <PanelButton
                disabled={!canEdit || !canGroup(selected)}
                onClick={() => apply([groupCommand(slide, selected)])}
              >
                Group
              </PanelButton>
            )}
          </div>
        </section>
      </div>
    </FormatPanelShell>
  );
});

/** The panel's frame and Format heading, the same whether or not anything is selected. */
function FormatPanelShell({ children }: { readonly children: ReactNode }) {
  return (
    <aside
      aria-label="Format"
      className="flex w-[296px] shrink-0 flex-col overflow-y-auto border-l border-border bg-background text-[12px]/4"
    >
      <div className="flex h-11 shrink-0 items-center border-b border-border px-4">
        <span className="flex h-11 items-center border-b-2 border-foreground text-[13px] font-semibold text-foreground">
          Format
        </span>
      </div>
      {children}
    </aside>
  );
}

function PanelButton({
  disabled,
  onClick,
  children,
}: {
  readonly disabled: boolean;
  readonly onClick: () => void;
  readonly children: string;
}) {
  return (
    <Button
      type="button"
      variant="outline"
      size="md"
      disabled={disabled}
      onClick={onClick}
      className="h-auto px-2 py-[3px] text-[12px]/[18px] font-normal"
    >
      {children}
    </Button>
  );
}

/**
 * A number in slide units. Typing changes nothing until Enter or leaving the
 * field; Escape puts the value back. A value that is not a number is ignored.
 */
function NumberField({
  label,
  name,
  value,
  unit = "",
  disabled,
  onCommit,
}: {
  readonly label: string;
  readonly name: string;
  /** Null when the selected objects differ, as rotations can. */
  readonly value: number | null;
  readonly unit?: string;
  readonly disabled: boolean;
  readonly onCommit: (value: number) => void;
}) {
  const text = value === null ? "" : `${shown(value)}${unit}`;
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft === null) {
      return;
    }
    setDraft(null);
    const parsed = Number.parseFloat(draft.replaceAll(unit, "").trim());
    // Anything that rounds to the value already stored changes nothing.
    if (Number.isFinite(parsed) && (value === null || roundTenth(parsed) !== roundTenth(value))) {
      onCommit(parsed);
    }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      commit();
    } else if (event.key === "Escape") {
      // Puts the value back and keeps the editor open.
      event.preventDefault();
      event.stopPropagation();
      setDraft(null);
    } else if (
      draft !== null &&
      (event.metaKey || event.ctrlKey) &&
      ["z", "y"].includes(event.key.toLowerCase())
    ) {
      // While something is typed and not yet applied, undo is the field's own.
      event.stopPropagation();
    }
  };
  return (
    <label className="flex h-7 min-w-0 flex-1 basis-0 items-center gap-1.5 rounded-[5px] bg-muted px-2 text-[13px]/[18px] focus-within:ring-2 focus-within:ring-ring/50">
      <span aria-hidden="true" className="text-muted-foreground">
        {label}
      </span>
      <input
        aria-label={name}
        inputMode="decimal"
        disabled={disabled}
        value={draft ?? text}
        placeholder={value === null ? "Mixed" : undefined}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={onKeyDown}
        className="w-full min-w-0 bg-transparent text-foreground outline-none disabled:opacity-60"
      />
    </label>
  );
}
