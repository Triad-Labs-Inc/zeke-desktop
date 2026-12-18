import {
  studioChartDefaultLightPalette,
  studioChartMaxSeries,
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
  studioSlideChartPickerKinds,
  type StudioSlideChartPickerKind,
  studioSlideChartShowsLegend,
} from "@zeke/shared/studioSlidesCharts";
import type { StudioSlidesCommand } from "@zeke/shared/studioSlidesCommands";
import { useId, useState } from "react";
import { Button } from "../ui/button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control.tsx";
import { Switch } from "../ui/switch.tsx";
import { FormatRow, FormatSection, TextField } from "./studio-slides-format-fields.tsx";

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

/** Each coloured part of a chart: its series, or a pie's first slices, with its colour now. */
const colouredParts = (chart: StudioChartSpec) => {
  const palette = studioSlideChartPalette(chart, studioChartDefaultLightPalette);
  if (isCircularStudioChartKind(chart.kind)) {
    return chart.categories.slice(0, studioChartMaxSeries).map((category, index) => ({
      key: `slice-${index}`,
      name: category.length > 0 ? category : `Slice ${index + 1}`,
      part: { kind: "slice", index } satisfies StudioSlideChartPart,
      color: palette[index % palette.length]!,
    }));
  }
  return chart.series.map((series, index) => ({
    key: series.id,
    name: series.name,
    part: { kind: "series", seriesId: series.id } satisfies StudioSlideChartPart,
    color: series.color ?? palette[index % palette.length]!,
  }));
};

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
}: {
  readonly slideId: string;
  readonly element: StudioSlideChartElement;
  readonly theme: StudioSlideTheme;
  readonly canEdit: boolean;
  readonly apply: Apply;
  /** Whether the chart data grid is open beside the panel. */
  readonly dataOpen: boolean;
  readonly onEditData: () => void;
}) {
  const labelsId = useId();
  const legendId = useId();
  const chart = element.chart;
  if (chart === undefined) {
    return (
      <FormatSection label="Chart" heading="Chart">
        <p className="text-muted-foreground">
          This chart shows another chart's data. Select that chart to change it.
        </p>
      </FormatSection>
    );
  }
  const target = { slideId, elementId: element.id } as const;
  const disabled = !canEdit;
  const format = (changes: StudioSlideChartFormat) =>
    apply([{ type: "format_chart", ...target, changes }]);
  const editable = studioSlideChartDataEditable(chart);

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
        <span className="text-[13px]/[18px] text-muted-foreground">{coloursLabel(chart)}</span>
        <div className="flex flex-wrap items-center gap-1.5">
          {colouredParts(chart).map(({ key, name, part, color }) => (
            <ChartColourChip
              key={key}
              name={name}
              color={color}
              theme={theme}
              disabled={disabled}
              onColor={(chosen) =>
                apply([{ type: "colour_chart", ...target, part, color: chosen }])
              }
            />
          ))}
        </div>
      </div>
    </FormatSection>
  );
}

/**
 * A series' or slice's colour as a chip with its name, which opens the
 * chart colours: Zeke's chart palette, the deck's accent, and the default.
 */
function ChartColourChip({
  name,
  color,
  theme,
  disabled,
  onColor,
}: {
  readonly name: string;
  readonly color: string;
  readonly theme: StudioSlideTheme;
  readonly disabled: boolean;
  /** Null returns the part to the palette's own colour. */
  readonly onColor: (color: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const choices = [
    ...studioChartDefaultLightPalette,
    ...(studioChartDefaultLightPalette.some((c) => c.toLowerCase() === theme.accent.toLowerCase())
      ? []
      : [theme.accent]),
  ];
  const choose = (chosen: string | null) => {
    onColor(chosen);
    setOpen(false);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="outline"
            size="md"
            aria-label={`${name} colour, ${color.toUpperCase()}`}
            aria-haspopup="dialog"
            disabled={disabled}
            className="h-auto max-w-[160px] gap-1.5 px-2 py-[3px] text-[12px]/[18px] font-normal"
          />
        }
      >
        <span
          aria-hidden="true"
          className="size-3 shrink-0 rounded-[3px] border border-border/60"
          style={{ backgroundColor: color }}
        />
        <span className="truncate">{name}</span>
      </PopoverTrigger>
      <PopoverContent
        aria-label={`${name} colour`}
        side="bottom"
        align="start"
        className="flex w-[212px] flex-col gap-2.5 rounded-[10px] p-3 text-[12px]/4"
      >
        <div className="flex flex-wrap gap-1.5">
          {choices.map((choice) => (
            <button
              key={choice}
              type="button"
              aria-label={choice.toUpperCase()}
              aria-pressed={choice.toLowerCase() === color.toLowerCase()}
              onClick={() => choose(choice)}
              className="size-[26px] shrink-0 rounded-[6px] border border-border outline-offset-2 outline-foreground aria-pressed:outline-2 focus-visible:outline-2 focus-visible:outline-ring"
              style={{ backgroundColor: choice }}
            />
          ))}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="md"
          onClick={() => choose(null)}
          className="h-7 justify-start px-1.5 text-[12px] font-normal"
        >
          Use the theme's colour
        </Button>
      </PopoverContent>
    </Popover>
  );
}
