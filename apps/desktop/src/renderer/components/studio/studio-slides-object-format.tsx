import type {
  StudioSlideElementUpdate,
  StudioSlidesCommand,
} from "@zeke/shared/studioSlidesCommands";
import { probeDataUrlDimensions } from "@zeke/shared/studioRasterDimensions";
import {
  studioMaxSlideAltLength,
  studioMaxSlideCellLength,
  studioMaxSlideImageCrop,
  type StudioSlideImageCrop,
  type StudioSlideImageElement,
  type StudioSlideResolvedAsset,
  type StudioSlideShapeElement,
  type StudioSlideShapeKind,
  type StudioSlideTextAlign,
  type StudioSlideTheme,
} from "@zeke/shared/studioSlides";
import {
  cropStudioSlideImage,
  naturalStudioSlideImageBox,
  roundShare,
  shownStudioSlideImageCrop,
  studioSlideLineWeight,
} from "@zeke/shared/studioSlidesObjects";
import { useMemo, useState } from "react";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control.tsx";
import {
  ColourField,
  FormatRow,
  FormatSection,
  NumberField,
  PanelButton,
  TextField,
} from "./studio-slides-format-fields.tsx";
import { slideTextAligns } from "./studio-slides-text-actions.ts";

/**
 * The Format panel's sections for a shape, a line and a picture, as in the
 * design: each shows only what that object can change, and each change is
 * one edit command, so one undo step.
 */

type Apply = (commands: ReadonlyArray<StudioSlidesCommand>) => boolean;

/** A stroke's weight in points, as the panel shows it; the deck keeps slide units. */
const unitsToPt = (units: number) => Math.round(units * 0.75 * 10) / 10;
/** Slide units for a weight typed in points, within what the deck keeps. */
const ptToUnits = (pt: number) => Math.round(Math.min(40, Math.max(0, pt / 0.75)) * 100) / 100;

/** Opacity as a percentage; fully opaque is no opacity at all. */
const opacityChange = (percent: number) => {
  const opacity = Math.min(100, Math.max(0, percent)) / 100;
  return { opacity: opacity >= 1 ? undefined : opacity };
};

const update = (
  slideId: string,
  elementId: string,
  change: StudioSlideElementUpdate,
): StudioSlidesCommand => ({ type: "update_element", slideId, elementId, ...change });

function OpacityRow({
  opacity,
  disabled,
  onCommit,
}: {
  readonly opacity: number | undefined;
  readonly disabled: boolean;
  readonly onCommit: (percent: number) => void;
}) {
  return (
    <FormatRow label="Opacity">
      <NumberField
        name="Opacity"
        layout="row"
        unit="%"
        value={Math.round((opacity ?? 1) * 100)}
        disabled={disabled}
        onCommit={onCommit}
      />
    </FormatRow>
  );
}

const shapeKinds: ReadonlyArray<{
  readonly shape: Exclude<StudioSlideShapeKind, "line">;
  readonly label: string;
}> = [
  { shape: "rect", label: "Rect" },
  { shape: "roundRect", label: "Rounded" },
  { shape: "ellipse", label: "Ellipse" },
  { shape: "pill", label: "Pill" },
];

/** The panel's title for a shape, such as "Shape · Pill". */
export const shapeTitle = (shape: StudioSlideShapeElement): string =>
  shape.shape === "line"
    ? "Line"
    : `Shape · ${shapeKinds.find((kind) => kind.shape === shape.shape)?.label ?? "Rect"}`;

/** A shape: its kind, fill, border, opacity and the text inside, kept when its kind changes. */
export function ShapeFormat({
  slideId,
  shape,
  theme,
  canEdit,
  apply,
}: {
  readonly slideId: string;
  readonly shape: StudioSlideShapeElement;
  readonly theme: StudioSlideTheme;
  readonly canEdit: boolean;
  readonly apply: Apply;
}) {
  const disabled = !canEdit;
  const change = (changes: Extract<StudioSlideElementUpdate, { kind: "shape" }>["changes"]) =>
    apply([update(slideId, shape.id, { kind: "shape", changes })]);
  const label = shape.label;
  const changeLabel = (changes: Partial<NonNullable<StudioSlideShapeElement["label"]>>) =>
    change({ label: { text: "", ...label, ...changes } });
  return (
    <>
      <FormatSection label="Shape" heading="Shape">
        <SegmentedControl<Exclude<StudioSlideShapeKind, "line">>
          aria-label="Shape"
          value={shape.shape === "line" ? "rect" : shape.shape}
          disabled={disabled}
          onValueChange={(kind) => {
            if (kind !== null && kind !== shape.shape) {
              change({ shape: kind });
            }
          }}
          className="gap-0 overflow-hidden rounded-[5px] border border-border bg-transparent p-0"
        >
          {shapeKinds.map((kind) => (
            <SegmentedControlItem
              key={kind.shape}
              value={kind.shape}
              className="h-[26px] rounded-none text-[12px] font-normal data-checked:bg-accent data-checked:font-medium data-checked:shadow-none"
            >
              {kind.label}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
      </FormatSection>
      <FormatSection label="Fill and border">
        <FormatRow label="Fill">
          <ColourField
            name="Fill"
            color={shape.fill ?? theme.surface}
            theme={theme}
            disabled={disabled}
            onColor={(fill) => change({ fill })}
          />
        </FormatRow>
        <BorderRow
          stroke={shape.stroke}
          strokeWidth={shape.strokeWidth}
          theme={theme}
          disabled={disabled}
          onChange={change}
        />
        <OpacityRow
          opacity={shape.opacity}
          disabled={disabled}
          onCommit={(percent) => change(opacityChange(percent))}
        />
      </FormatSection>
      <FormatSection label="Text inside" heading="Text inside">
        <TextField
          name="Text inside"
          value={label?.text ?? ""}
          placeholder="No text"
          maxLength={studioMaxSlideCellLength}
          disabled={disabled}
          onCommit={(text) => changeLabel({ text })}
        />
        <div className="flex items-center gap-2">
          <NumberField
            label="Size"
            name="Text size"
            value={label?.fontSize ?? 16}
            disabled={disabled}
            onCommit={(size) => changeLabel({ fontSize: Math.min(160, Math.max(8, size)) })}
          />
          <SegmentedControl<StudioSlideTextAlign>
            aria-label="Text alignment"
            value={label?.align ?? "center"}
            disabled={disabled}
            onValueChange={(align) => {
              if (align !== null) {
                changeLabel({ align });
              }
            }}
            className="shrink-0 gap-0 rounded-[5px] border border-border bg-transparent p-0"
          >
            {slideTextAligns.map((choice) => (
              <SegmentedControlItem
                key={choice.align}
                value={choice.align}
                className="h-[26px] rounded-none px-2 text-[12px] font-normal data-checked:bg-accent data-checked:shadow-none"
              >
                {choice.label}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
        </div>
        <FormatRow label="Text colour">
          <ColourField
            name="Text colour"
            color={label?.color ?? theme.foreground}
            theme={theme}
            disabled={disabled}
            onColor={(color) => changeLabel({ color })}
          />
        </FormatRow>
      </FormatSection>
    </>
  );
}

/** A border: a colour or none, and its weight while it has one. */
function BorderRow({
  stroke,
  strokeWidth,
  theme,
  disabled,
  onChange,
}: {
  readonly stroke: string | undefined;
  readonly strokeWidth: number | undefined;
  readonly theme: StudioSlideTheme;
  readonly disabled: boolean;
  readonly onChange: (changes: {
    readonly stroke?: string | undefined;
    readonly strokeWidth?: number | undefined;
  }) => void;
}) {
  return (
    <FormatRow label="Border">
      <ColourField
        name="Border"
        color={stroke ?? null}
        theme={theme}
        disabled={disabled}
        onColor={(color) => onChange({ stroke: color, strokeWidth: strokeWidth ?? 2 })}
        onNone={() => onChange({ stroke: undefined, strokeWidth: undefined })}
      />
      {stroke !== undefined ? (
        <NumberField
          name="Border weight"
          layout="row"
          unit=" pt"
          value={unitsToPt(strokeWidth ?? 1)}
          disabled={disabled}
          onCommit={(pt) => onChange({ strokeWidth: ptToUnits(pt) })}
        />
      ) : null}
    </FormatRow>
  );
}

/** A line: its colour, weight and arrow ends, in place of fill. */
export function LineFormat({
  slideId,
  line,
  theme,
  canEdit,
  apply,
}: {
  readonly slideId: string;
  readonly line: StudioSlideShapeElement;
  readonly theme: StudioSlideTheme;
  readonly canEdit: boolean;
  readonly apply: Apply;
}) {
  const disabled = !canEdit;
  const change = (changes: Extract<StudioSlideElementUpdate, { kind: "shape" }>["changes"]) =>
    apply([update(slideId, line.id, { kind: "shape", changes })]);
  return (
    <FormatSection label="Line">
      <FormatRow label="Colour">
        <ColourField
          name="Line colour"
          color={line.stroke ?? theme.border}
          theme={theme}
          disabled={disabled}
          onColor={(stroke) => change({ stroke })}
        />
      </FormatRow>
      <FormatRow label="Weight">
        <NumberField
          name="Line weight"
          layout="row"
          unit=" pt"
          value={unitsToPt(studioSlideLineWeight(line))}
          disabled={disabled}
          onCommit={(pt) => change({ strokeWidth: Math.max(1, ptToUnits(pt)) })}
        />
      </FormatRow>
      <FormatRow label="Arrow ends">
        <PanelButton
          disabled={disabled}
          pressed={line.arrowStart === true}
          onClick={() => change({ arrowStart: line.arrowStart === true ? undefined : true })}
        >
          Start
        </PanelButton>
        <PanelButton
          disabled={disabled}
          pressed={line.arrowEnd === true}
          onClick={() => change({ arrowEnd: line.arrowEnd === true ? undefined : true })}
        >
          End
        </PanelButton>
      </FormatRow>
      <OpacityRow
        opacity={line.opacity}
        disabled={disabled}
        onCommit={(percent) => change(opacityChange(percent))}
      />
    </FormatSection>
  );
}

const cropSides = [
  { side: "left", label: "Left" },
  { side: "top", label: "Top" },
  { side: "right", label: "Right" },
  { side: "bottom", label: "Bottom" },
] as const;

/** A crop with one side set to a typed percentage, kept within what the deck allows. */
const cropWithSide = (
  crop: StudioSlideImageCrop,
  side: keyof StudioSlideImageCrop,
  percent: number,
): StudioSlideImageCrop => {
  const opposite = { left: "right", right: "left", top: "bottom", bottom: "top" } as const;
  const taken = crop[opposite[side]];
  let share = roundShare(Math.min(studioMaxSlideImageCrop - taken, Math.max(0, percent / 100)));
  // Rounding can carry the pair a hair past the limit, which the deck refuses.
  if (share + taken > studioMaxSlideImageCrop) {
    share = roundShare(share - 0.0001);
  }
  return { ...crop, [side]: Math.max(0, share) };
};

/**
 * A picture: crop, replace, reset to its own size, corner radius, border,
 * opacity and the description screen readers read and exports keep.
 */
export function ImageFormat({
  slideId,
  image,
  asset,
  theme,
  canEdit,
  apply,
  onReplace,
}: {
  readonly slideId: string;
  readonly image: StudioSlideImageElement;
  /** The picture's data; undefined while it is unavailable, so its size is unknown. */
  readonly asset: StudioSlideResolvedAsset | undefined;
  readonly theme: StudioSlideTheme;
  readonly canEdit: boolean;
  readonly apply: Apply;
  readonly onReplace: () => void;
}) {
  const [cropping, setCropping] = useState(false);
  const disabled = !canEdit;
  // Decoding a picture to read its size is costly, so it is done once per picture.
  const dataUrl = asset?.dataUrl;
  const size = useMemo(
    () => (dataUrl !== undefined ? probeDataUrlDimensions(dataUrl) : null),
    [dataUrl],
  );
  const change = (changes: Extract<StudioSlideElementUpdate, { kind: "image" }>["changes"]) =>
    apply([update(slideId, image.id, { kind: "image", changes })]);
  const crop = size !== null ? shownStudioSlideImageCrop(image, size) : null;
  return (
    <>
      <FormatSection label="Picture">
        <div className="flex flex-wrap gap-1.5">
          <PanelButton
            disabled={disabled || size === null}
            pressed={cropping}
            onClick={() => setCropping((on) => !on)}
          >
            Crop
          </PanelButton>
          <PanelButton disabled={disabled} onClick={onReplace}>
            Replace…
          </PanelButton>
          <PanelButton
            disabled={disabled || size === null}
            onClick={() => {
              if (size !== null) {
                const box = naturalStudioSlideImageBox(image, size);
                change({ x: box.x, y: box.y, width: box.width, height: box.height });
              }
            }}
          >
            Reset size
          </PanelButton>
        </div>
        {cropping && size !== null && crop !== null ? (
          <div role="group" aria-label="Crop" className="grid grid-cols-2 gap-2">
            {cropSides.map(({ side, label }) => (
              <NumberField
                key={side}
                label={label}
                name={`Crop ${label.toLowerCase()}`}
                unit="%"
                value={Math.round(crop[side] * 1000) / 10}
                disabled={disabled}
                onCommit={(percent) =>
                  change(cropStudioSlideImage(image, size, cropWithSide(crop, side, percent)))
                }
              />
            ))}
          </div>
        ) : null}
        <FormatRow label="Corner radius">
          <NumberField
            name="Corner radius"
            layout="row"
            value={image.borderRadius ?? 0}
            disabled={disabled}
            onCommit={(radius) => {
              const rounded = Math.round(Math.min(200, Math.max(0, radius)));
              change({ borderRadius: rounded > 0 ? rounded : undefined });
            }}
          />
        </FormatRow>
        <BorderRow
          stroke={image.stroke}
          strokeWidth={image.strokeWidth}
          theme={theme}
          disabled={disabled}
          onChange={change}
        />
        <OpacityRow
          opacity={image.opacity}
          disabled={disabled}
          onCommit={(percent) => change(opacityChange(percent))}
        />
      </FormatSection>
      <FormatSection label="Description" heading="Description">
        <TextField
          name="Description"
          value={image.alt ?? ""}
          placeholder="Describe the picture"
          maxLength={studioMaxSlideAltLength}
          disabled={disabled}
          onCommit={(alt) => change({ alt: alt.trim().length > 0 ? alt.trim() : undefined })}
        />
        <p className="text-muted-foreground">Read aloud by screen readers and kept in exports.</p>
      </FormatSection>
    </>
  );
}
