import {
  studioChartDefaultLightPalette,
  studioChartMaxTitleLength,
  type StudioChartSpec,
} from "@zeke/shared/studioCharts";
import type { StudioSlideChartElement, StudioSlideTheme } from "@zeke/shared/studioSlides";
import {
  isCircularStudioChartKind,
  type StudioSlideChartFormat,
  type StudioSlideChartPart,
  studioSlideChartDataEditable,
  studioSlideChartPalette,
  studioSlideChartSliceDrawsDefault,
  studioSlideChartSliceSlots,
  studioSlideChartPickerKinds,
  type StudioSlideChartPickerKind,
  studioSlideChartShowsLegend,
} from "@zeke/shared/studioSlidesCharts";
import type { StudioSlidesCommand } from "@zeke/shared/studioSlidesCommands";
import { useId } from "react";
import { Button } from "../ui/button.tsx";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control.tsx";
import { Switch } from "../ui/switch.tsx";
import type { SlideColourChoiceList } from "./studio-slides-colour-picker.tsx";
import {
  ColourField,
  FormatRow,
  FormatSection,
  TextField,
} from "./studio-slides-format-fields.tsx";

type Apply = (commands: ReadonlyArray<StudioSlidesCommand>) => boolean;

const pickerKinds: ReadonlySet<string> = new Set(studioSlideChartPickerKinds.map((k) => k.kind));

const isPickerKind = (kind: string): kind is StudioSlideChartPickerKind => pickerKinds.has(kind);

const coloursLabel = (chart: StudioChartSpec): string => {
  if (isCircularStudioChartKind(chart.kind)) {
    return "Slice colours";
  }
  switch (chart.kind) {
    case "line":
    case "scatter":
      return "Line colours";
    case "area":
      return "Area colours";
    default:
      return "Bar colours";
  }
};

/**
 * Each coloured part of a chart: its series, or a pie's colour slots, with
 * its colour now and whether that colour was chosen or is the default. A
 * slot is named by the first slice that draws it. `repeatsAfter` is the
 * number of slots when later slices repeat them, or null.
 */
const colouredParts = (chart: StudioChartSpec) => {
  const palette = studioSlideChartPalette(chart, studioChartDefaultLightPalette);
  if (isCircularStudioChartKind(chart.kind)) {
    const slots = studioSlideChartSliceSlots(chart, studioChartDefaultLightPalette);
    const parts = chart.categories.slice(0, slots).map((category, index) => ({
      key: `slice-${index}`,
      name: category.length > 0 ? category : `Slice ${index + 1}`,
      part: { kind: "slice", index } satisfies StudioSlideChartPart,
      color: palette[index % palette.length]!,
      chosen: !studioSlideChartSliceDrawsDefault(palette, index, studioChartDefaultLightPalette),
    }));
    return { parts, repeatsAfter: slots < chart.categories.length ? slots : null };
  }
  const parts = chart.series.map((series, index) => ({
    key: series.id,
    name: series.name,
    part: { kind: "series", seriesId: series.id } satisfies StudioSlideChartPart,
    color: series.color ?? palette[index % palette.length]!,
    chosen: series.color !== undefined,
  }));
  return { parts, repeatsAfter: null };
};

/** The colours a chart part may take: the chart palette, then the deck's accent when it is not one of them. */
const chartColourChoices = (theme: StudioSlideTheme): SlideColourChoiceList => ({
  heading: "Chart colours",
  colours: [
    ...studioChartDefaultLightPalette.map((color, i) => ({ name: `Chart colour ${i + 1}`, color })),
    ...(studioChartDefaultLightPalette.some((c) => c.toLowerCase() === theme.accent.toLowerCase())
      ? []
      : [{ name: "Accent", color: theme.accent }]),
  ],
});

/**
 * A chart, as the design's Chart section: its type, Edit data, title, value
 * labels, legend and colours. Each change is one edit command, so one undo
 * step. A chart that shows another chart's data changes through that chart.
 */
export function ChartFormat({
  slideId,
  element,
  theme,
  canEdit,
  apply,
  dataOpen,
  onEditData,
  sourceOnSlide,
}: {
  readonly slideId: string;
  readonly element: StudioSlideChartElement;
  readonly theme: StudioSlideTheme;
  readonly canEdit: boolean;
  readonly apply: Apply;
  /** Whether the chart data grid is open beside the panel. */
  readonly dataOpen: boolean;
  readonly onEditData: () => void;
  /** For a chart that shows another's data: whether that chart is on one of the deck's slides. */
  readonly sourceOnSlide: boolean;
}) {
  const labelsId = useId();
  const legendId = useId();
  const coloursId = useId();
  const repeatNoteId = useId();
  const chart = element.chart;
  if (chart === undefined) {
    return (
      <FormatSection label="Chart" heading="Chart">
        <p className="text-muted-foreground">
          {sourceOnSlide
            ? "This chart shows another chart's data. Select that chart to change it."
            : "This chart shows a chart saved with the document, outside the slides. Its data can't be edited here."}
        </p>
      </FormatSection>
    );
  }
  const target = { slideId, elementId: element.id } as const;
  const disabled = !canEdit;
  const format = (changes: StudioSlideChartFormat) =>
    apply([{ type: "format_chart", ...target, changes }]);
  const editable = studioSlideChartDataEditable(chart);
  const colourChoices = chartColourChoices(theme);
  const { parts, repeatsAfter } = colouredParts(chart);

  return (
    <FormatSection label="Chart" heading="Chart">
      <SegmentedControl<StudioSlideChartPickerKind>
        aria-label="Chart type"
        value={isPickerKind(chart.kind) ? chart.kind : null}
        disabled={disabled || !editable}
        onValueChange={(kind) => {
          if (kind !== null) {
            format({ kind });
          }
        }}
        className="gap-0 rounded-[5px] border border-border bg-transparent p-0"
      >
        {studioSlideChartPickerKinds.map((choice) => {
          // A pie shows one series, so it waits until the others are gone.
          const blocked = isCircularStudioChartKind(choice.kind) && chart.series.length > 1;
          return (
            <SegmentedControlItem
              key={choice.kind}
              value={choice.kind}
              disabled={blocked}
              title={blocked ? "A pie chart shows one series." : undefined}
              className="h-[26px] rounded-none px-0 text-[12px] font-normal data-checked:bg-accent data-checked:font-medium data-checked:shadow-none"
            >
              {choice.label}
            </SegmentedControlItem>
          );
        })}
      </SegmentedControl>
      <Button
        type="button"
        variant="outline"
        size="md"
        aria-expanded={dataOpen}
        disabled={!editable}
        onClick={onEditData}
        className="h-[30px] rounded-[6px] border-[1.5px] border-foreground text-[13px]/[18px] font-semibold"
      >
        Edit data
      </Button>
      {editable ? null : (
        <p className="text-muted-foreground">A scatter chart's data can't be edited here.</p>
      )}
      <FormatRow label="Title">
        <TextField
          name="Chart title"
          value={chart.title ?? ""}
          placeholder="None"
          maxLength={studioChartMaxTitleLength}
          disabled={disabled}
          layout="row"
          onCommit={(title) => format({ title: title.trim().length > 0 ? title : null })}
        />
      </FormatRow>
      <FormatRow label="Value labels" labelId={labelsId}>
        <Switch
          aria-labelledby={labelsId}
          checked={chart.showDataLabels === true}
          disabled={disabled}
          onCheckedChange={(on) => format({ showDataLabels: on })}
        />
      </FormatRow>
      <FormatRow label="Legend" labelId={legendId}>
        <Switch
          aria-labelledby={legendId}
          checked={studioSlideChartShowsLegend(chart)}
          disabled={disabled}
          onCheckedChange={(on) => format({ legend: on })}
        />
      </FormatRow>
      <div className="flex flex-col gap-1.5">
        <span id={coloursId} className="text-[13px]/[18px] text-muted-foreground">
          {coloursLabel(chart)}
        </span>
        <div
          role="group"
          aria-labelledby={coloursId}
          aria-describedby={repeatsAfter === null ? undefined : repeatNoteId}
          className="flex flex-wrap items-center gap-1.5"
        >
          {parts.map(({ key, name, part, color, chosen }) => (
            <ColourField
              key={key}
              name={`${name} colour`}
              label={name}
              color={color}
              theme={theme}
              disabled={disabled}
              choices={colourChoices}
              onColor={(picked) =>
                apply([{ type: "colour_chart", ...target, part, color: picked }])
              }
              reset={{
                label: "Default colour",
                pressed: !chosen,
                onReset: () => apply([{ type: "colour_chart", ...target, part, color: null }]),
              }}
            />
          ))}
        </div>
        {repeatsAfter === null ? null : (
          <p id={repeatNoteId} className="text-[13px]/[18px] text-muted-foreground">
            Slices after {repeatsAfter} repeat these colours.
          </p>
        )}
      </div>
    </FormatSection>
  );
}
