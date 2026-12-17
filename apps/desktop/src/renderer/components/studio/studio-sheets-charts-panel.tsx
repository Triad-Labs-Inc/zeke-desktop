import {
  studioChartMaxCategories,
  studioChartMaxSeries,
  studioChartMaxTitleLength,
  type StudioChartKind,
  type StudioChartSpec,
} from "@zeke/shared/studioCharts";
import {
  parseA1Range,
  resolveStudioSheetChartSpec,
  type StudioSheetChartBinding,
  type StudioSheetChartSeriesBinding,
  type StudioSheetDefinition,
  type StudioSheetsWorkbook,
} from "@zeke/shared/studioSheets";
import { PencilIcon, PlusIcon, Trash2Icon, XIcon } from "lucide-react";
import { type KeyboardEvent, memo, useMemo, useState } from "react";
import {
  inferChartBindingFromSelection,
  type SheetSelectionRange,
} from "../../lib/studioSheetsGridModel.ts";
import { Button } from "../ui/button.tsx";
import { Input } from "../ui/input.tsx";
import { StudioChartSvg } from "./studio-chart-svg.tsx";

const editableChartKinds: ReadonlyArray<{
  readonly kind: StudioChartKind;
  readonly label: string;
}> = [
  { kind: "column", label: "Column" },
  { kind: "bar", label: "Bar" },
  { kind: "line", label: "Line" },
  { kind: "area", label: "Area" },
  { kind: "pie", label: "Pie" },
  { kind: "doughnut", label: "Doughnut" },
];

interface DraftSeries {
  readonly id: string;
  readonly name: string;
  readonly range: string;
  readonly color?: string;
}

interface ChartDraft {
  readonly id: string;
  readonly sheetId: string;
  readonly kind: StudioChartKind;
  readonly title: string;
  readonly categoriesRange: string;
  readonly series: ReadonlyArray<DraftSeries>;
  readonly preserved: Omit<
    StudioSheetChartBinding,
    "id" | "sheetId" | "kind" | "title" | "categoriesRange" | "seriesRanges" | "spec"
  >;
}

export interface StudioSheetsChartsPanelProps {
  readonly workbook: StudioSheetsWorkbook;
  readonly activeSheet: StudioSheetDefinition;
  readonly selection: SheetSelectionRange;
  readonly envelopeCharts: ReadonlyArray<StudioChartSpec>;
  readonly readOnly: boolean;
  readonly onUpsertChart: (binding: StudioSheetChartBinding) => Promise<boolean>;
  readonly onRemoveChart: (chartId: string) => void;
  readonly onClose: () => void;
}

const nextUnusedSeriesId = (series: ReadonlyArray<DraftSeries>): string => {
  const used = new Set(series.map((s) => s.id));
  for (let i = 1; i <= 1000; i += 1) {
    const candidate = `series-${i}`;
    if (!used.has(candidate)) {
      return candidate;
    }
  }
  return `series-${Date.now()}`;
};

const bindingToDraft = (binding: StudioSheetChartBinding): ChartDraft => {
  const {
    id,
    sheetId,
    kind,
    title,
    categoriesRange,
    seriesRanges,
    spec: _spec,
    ...preserved
  } = binding;
  return {
    id,
    sheetId,
    kind,
    title: title ?? "",
    categoriesRange,
    series: seriesRanges.map((s) => ({
      id: s.id,
      name: s.name,
      range: s.range,
      ...(s.color !== undefined ? { color: s.color } : {}),
    })),
    preserved,
  };
};

export const StudioSheetsChartsPanel = memo(function StudioSheetsChartsPanel({
  workbook,
  activeSheet,
  selection,
  envelopeCharts,
  readOnly,
  onUpsertChart,
  onRemoveChart,
  onClose,
}: StudioSheetsChartsPanelProps) {
  const [draft, setDraft] = useState<ChartDraft | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const resolvedCharts = useMemo(() => {
    const byId = new Map<string, StudioChartSpec>();
    for (const spec of envelopeCharts) {
      byId.set(spec.id, spec);
    }
    return workbook.charts.map((binding) => {
      const liveSpec =
        resolveStudioSheetChartSpec(workbook, binding) ??
        binding.spec ??
        byId.get(binding.id) ??
        null;
      const sheetName =
        workbook.sheets.find((s) => s.sheetId === binding.sheetId)?.name ?? binding.sheetId;
      return { binding, spec: liveSpec, sheetName };
    });
  }, [workbook, envelopeCharts]);

  const startNewChart = () => {
    const inferred = inferChartBindingFromSelection(activeSheet, selection, workbook.charts);
    setDraft(bindingToDraft(inferred));
    setFormError(null);
  };

  const handleSaveDraft = async () => {
    if (draft === null) {
      return;
    }
    const trimmedTitle = draft.title.trim();
    if (trimmedTitle.length > studioChartMaxTitleLength) {
      setFormError(`Chart title must be ${studioChartMaxTitleLength} characters or fewer.`);
      return;
    }
    const parsedCat = parseA1Range(draft.categoriesRange);
    if (parsedCat === null) {
      setFormError("Enter a valid A1 categories range (for example, A2:A5).");
      return;
    }
    const catCount =
      (parsedCat.endRow - parsedCat.startRow + 1) * (parsedCat.endCol - parsedCat.startCol + 1);
    if (catCount > studioChartMaxCategories) {
      setFormError(`Categories range cannot exceed ${studioChartMaxCategories} cells.`);
      return;
    }
    const cleanedSeries: Array<StudioSheetChartSeriesBinding> = [];
    const seenSeriesIds = new Set<string>();
    const maxSeries =
      draft.kind === "pie" || draft.kind === "doughnut"
        ? 1
        : Math.min(studioChartMaxSeries, draft.series.length);
    for (let i = 0; i < maxSeries; i += 1) {
      const entry = draft.series[i];
      if (entry === undefined) continue;
      const parsedRange = parseA1Range(entry.range);
      if (parsedRange === null) {
        setFormError(`Series ${i + 1} needs a valid A1 range (for example, B2:B5).`);
        return;
      }
      const rangeCount =
        (parsedRange.endRow - parsedRange.startRow + 1) *
        (parsedRange.endCol - parsedRange.startCol + 1);
      if (rangeCount > studioChartMaxCategories) {
        setFormError(`Series ${i + 1} range cannot exceed ${studioChartMaxCategories} points.`);
        return;
      }
      const trimmedName = entry.name.trim() || `Series ${i + 1}`;
      let seriesId = entry.id;
      if (seriesId.length === 0 || seenSeriesIds.has(seriesId)) {
        seriesId = nextUnusedSeriesId(
          Array.from(seenSeriesIds).map((id) => ({ id, name: "", range: "" })),
        );
      }
      seenSeriesIds.add(seriesId);
      cleanedSeries.push({
        id: seriesId,
        name: trimmedName,
        range: parsedRange.canonical,
        ...(entry.color !== undefined ? { color: entry.color } : {}),
      });
    }
    if (cleanedSeries.length === 0) {
      setFormError("Add at least one data series range.");
      return;
    }

    const binding: StudioSheetChartBinding = {
      ...draft.preserved,
      id: draft.id,
      sheetId: draft.sheetId,
      kind: draft.kind,
      ...(trimmedTitle.length > 0 ? { title: trimmedTitle } : {}),
      categoriesRange: parsedCat.canonical,
      seriesRanges: cleanedSeries,
      legendPosition: draft.preserved.legendPosition ?? "bottom",
    };

    const ok = await onUpsertChart(binding);
    if (ok) {
      setDraft(null);
      setFormError(null);
    } else {
      setFormError("Could not save chart. Check the ranges and try again.");
    }
  };

  const handleEditorKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setDraft(null);
      setFormError(null);
    }
  };

  return (
    <section
      data-testid="sheets-charts-panel"
      aria-label="Workbook charts"
      className="flex shrink-0 flex-col gap-2 border-b border-border bg-muted/20 px-3 py-2.5"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11.5px]/4 font-medium text-foreground">
          Bound charts ({resolvedCharts.length})
        </span>
        <div className="flex items-center gap-1">
          {!readOnly ? (
            <Button
              type="button"
              variant="outline"
              size="md"
              onClick={startNewChart}
              className="h-6 gap-1 px-2 text-[11px] [&_svg]:size-3"
            >
              <PlusIcon aria-hidden="true" />
              Add chart
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="md"
            aria-label="Close charts panel"
            onClick={onClose}
            className="size-6 p-0 [&_svg]:size-3.5"
          >
            <XIcon aria-hidden="true" />
          </Button>
        </div>
      </div>

      {draft !== null ? (
        <div
          data-testid="sheets-chart-editor"
          onKeyDown={handleEditorKeyDown}
          className="flex flex-col gap-2 rounded-md border border-border bg-card p-2.5 text-[12px]"
        >
          <div className="grid grid-cols-2 gap-2">
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-muted-foreground">Title</span>
              <Input
                aria-label="Chart title"
                value={draft.title}
                onChange={(e) => setDraft({ ...draft, title: e.target.value })}
                className="h-7 text-[12px]"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-muted-foreground">Type</span>
              <select
                aria-label="Chart type"
                value={draft.kind}
                onChange={(e) => {
                  const matched = editableChartKinds.find((opt) => opt.kind === e.target.value);
                  if (matched === undefined) return;
                  const nextKind = matched.kind;
                  const nextSeries =
                    (nextKind === "pie" || nextKind === "doughnut") && draft.series.length > 1
                      ? draft.series.slice(0, 1)
                      : draft.series;
                  setDraft({ ...draft, kind: nextKind, series: nextSeries });
                }}
                className="h-7 rounded-sm border border-input bg-background px-2 text-[12px] text-foreground outline-none focus-visible:border-ring"
              >
                {editableChartKinds.map((opt) => (
                  <option key={opt.kind} value={opt.kind}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <label className="flex flex-col gap-1">
            <span className="text-[11px] text-muted-foreground">Categories range (A1)</span>
            <Input
              aria-label="Chart categories range"
              value={draft.categoriesRange}
              onChange={(e) => setDraft({ ...draft, categoriesRange: e.target.value })}
              className="h-7 font-mono text-[12px]"
            />
          </label>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <span className="text-[11px] text-muted-foreground">Series ranges</span>
              {draft.kind !== "pie" &&
              draft.kind !== "doughnut" &&
              draft.series.length < studioChartMaxSeries ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="md"
                  onClick={() =>
                    setDraft({
                      ...draft,
                      series: [
                        ...draft.series,
                        {
                          id: nextUnusedSeriesId(draft.series),
                          name: `Series ${draft.series.length + 1}`,
                          range: "C2:C5",
                        },
                      ],
                    })
                  }
                  className="h-5 px-1.5 text-[11px]"
                >
                  + Add series
                </Button>
              ) : null}
            </div>
            {draft.series.map((s, idx) => (
              <div key={s.id} className="flex items-center gap-1.5">
                <Input
                  aria-label={`Series ${idx + 1} name`}
                  value={s.name}
                  onChange={(e) => {
                    const next = draft.series.map((item, i) =>
                      i === idx ? { ...item, name: e.target.value } : item,
                    );
                    setDraft({ ...draft, series: next });
                  }}
                  placeholder="Series name"
                  className="h-7 flex-1 text-[12px]"
                />
                <Input
                  aria-label={`Series ${idx + 1} range`}
                  value={s.range}
                  onChange={(e) => {
                    const next = draft.series.map((item, i) =>
                      i === idx ? { ...item, range: e.target.value } : item,
                    );
                    setDraft({ ...draft, series: next });
                  }}
                  placeholder="B2:B5"
                  className="h-7 w-28 font-mono text-[12px]"
                />
                {draft.series.length > 1 ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="md"
                    aria-label={`Remove series ${idx + 1}`}
                    onClick={() =>
                      setDraft({ ...draft, series: draft.series.filter((_, i) => i !== idx) })
                    }
                    className="size-6 p-0 [&_svg]:size-3"
                  >
                    <XIcon aria-hidden="true" />
                  </Button>
                ) : null}
              </div>
            ))}
          </div>

          {formError !== null ? (
            <p role="alert" className="text-[11px] text-destructive">
              {formError}
            </p>
          ) : null}

          <div className="flex items-center justify-end gap-1.5 pt-1">
            <Button
              type="button"
              variant="ghost"
              size="md"
              onClick={() => {
                setDraft(null);
                setFormError(null);
              }}
              className="h-6 px-2 text-[11px]"
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="default"
              size="md"
              onClick={() => {
                void handleSaveDraft();
              }}
              className="h-6 px-2.5 text-[11px]"
            >
              Save chart
            </Button>
          </div>
        </div>
      ) : null}

      {resolvedCharts.length === 0 ? (
        <p className="py-2 text-[12px]/4 text-muted-foreground">
          No charts bound to this workbook yet.
          {!readOnly ? " Select a range and click Add chart to bind a live chart." : ""}
        </p>
      ) : (
        <div className="flex gap-3 overflow-x-auto pb-1">
          {resolvedCharts.map(({ binding, spec, sheetName }) => (
            <div
              key={binding.id}
              data-testid={`sheet-chart-card-${binding.id}`}
              className="flex shrink-0 flex-col gap-1.5 rounded-md border border-border bg-card p-2"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="truncate text-[11.5px] font-medium text-foreground">
                    {binding.title ?? binding.id}
                  </div>
                  <div className="truncate font-mono text-[10.5px] text-muted-foreground">
                    {sheetName} · {binding.categoriesRange} ·{" "}
                    {binding.seriesRanges.map((s) => s.range).join(", ")}
                  </div>
                </div>
                {!readOnly ? (
                  <div className="flex shrink-0 items-center gap-0.5">
                    <Button
                      type="button"
                      variant="ghost"
                      size="md"
                      aria-label={`Edit chart ${binding.title ?? binding.id}`}
                      onClick={() => {
                        setDraft(bindingToDraft(binding));
                        setFormError(null);
                      }}
                      className="size-6 p-0 [&_svg]:size-3"
                    >
                      <PencilIcon aria-hidden="true" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="md"
                      aria-label={`Remove chart ${binding.title ?? binding.id}`}
                      onClick={() => onRemoveChart(binding.id)}
                      className="size-6 p-0 [&_svg]:size-3"
                    >
                      <Trash2Icon aria-hidden="true" />
                    </Button>
                  </div>
                ) : null}
              </div>

              {spec !== null ? (
                <StudioChartSvg
                  spec={spec}
                  width={360}
                  height={200}
                  className="rounded-sm border border-border/60"
                />
              ) : (
                <div className="flex h-[200px] w-[360px] items-center justify-center rounded-sm border border-border/60 bg-muted/20 px-4 text-center text-[11.5px] text-muted-foreground">
                  Chart ranges do not contain numeric data yet.
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
});
