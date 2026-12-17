import { assert, describe, it } from "@effect/vitest";
import {
  computeStudioChartLayout,
  escapeSvgText,
  formatStudioChartValue,
  renderStudioChartSvg,
  type StudioChartKind,
  studioChartKinds,
  studioChartMaxCategories,
  studioChartMaxSeries,
  type StudioChartSpec,
  validateStudioChartSpec,
} from "../src/studioCharts.ts";

const assertNoNaNInSvg = (svg: string, label: string) => {
  assert.notInclude(svg, "NaN", `${label}: SVG must not contain NaN`);
  assert.notInclude(svg, "Infinity", `${label}: SVG must not contain Infinity`);
};

const sampleChart = (overrides: Partial<StudioChartSpec> = {}): StudioChartSpec => ({
  id: "rev-q1-q4",
  kind: "column",
  title: "Quarterly Revenue",
  subtitle: "FY 2026",
  categories: ["Q1", "Q2", "Q3", "Q4"],
  series: [
    { id: "actual", name: "Actual", values: [120, 185, 210, 260] },
    { id: "target", name: "Target", values: [100, 175, 200, 240] },
  ],
  valueAxis: { format: "currency", unit: "$" },
  legendPosition: "bottom",
  showDataLabels: true,
  showGridlines: true,
  ...overrides,
});

describe("studioCharts", () => {
  it("validates, lays out, and renders every supported chart kind deterministically", () => {
    for (const kind of studioChartKinds) {
      const spec: StudioChartSpec =
        kind === "scatter"
          ? sampleChart({
              kind,
              xValues: [10, 20, 30, 40],
              categories: ["P1", "P2", "P3", "P4"],
            })
          : kind === "pie" || kind === "doughnut"
            ? sampleChart({
                kind,
                series: [{ id: "share", name: "Market Share", values: [40, 30, 20, 10] }],
                valueAxis: { format: "percent" },
              })
            : sampleChart({ kind });

      const validated = validateStudioChartSpec(spec);
      assert.isTrue(validated.ok, `expected valid spec for kind "${kind}"`);

      const layout = computeStudioChartLayout(spec, { width: 640, height: 360 });
      assert.strictEqual(layout.kind, kind);
      assert.strictEqual(layout.chartId, spec.id);
      assert.isTrue(layout.normalizedValues.length > 0);

      if (kind === "bar" || kind === "column") {
        assert.strictEqual(layout.bars.length, 8);
      } else if (kind === "line" || kind === "area") {
        assert.strictEqual(layout.lines.length, 2);
        if (kind === "area") {
          assert.isNotNull(layout.lines[0]?.areaPath);
        }
      } else if (kind === "pie" || kind === "doughnut") {
        assert.strictEqual(layout.slices.length, 4);
        assert.strictEqual(
          layout.slices.reduce((sum, s) => sum + s.value, 0),
          100,
        );
      } else if (kind === "scatter") {
        assert.strictEqual(layout.scatterPoints.length, 8);
        assert.isNotNull(layout.xDomain);
      }

      const svg1 = renderStudioChartSvg(spec, { width: 640, height: 360 });
      const svg2 = renderStudioChartSvg(spec, { width: 640, height: 360 });
      assert.strictEqual(svg1, svg2, `SVG output for "${kind}" must be deterministic`);
      assert.include(svg1, `data-chart-id="${spec.id}"`);
      assert.include(svg1, `data-chart-kind="${kind}"`);

      // Every non-null value in the spec appears consistently as `data-value` in the SVG.
      for (const datum of layout.normalizedValues) {
        if (datum.value !== null) {
          assert.include(svg1, `data-series-id="${datum.seriesId}"`);
          assert.include(svg1, `data-value="${datum.value}"`);
        }
      }
    }
  });

  it("supports clustered and stacked modes for bar and column with distinct value domains", () => {
    for (const kind of ["bar", "column"] as ReadonlyArray<StudioChartKind>) {
      const clusteredSpec = sampleChart({ kind, stacked: false });
      const stackedSpec = sampleChart({ kind, stacked: true });

      const clustered = computeStudioChartLayout(clusteredSpec, { width: 600, height: 340 });
      const stacked = computeStudioChartLayout(stackedSpec, { width: 600, height: 340 });

      // Max individual value is 260; max stacked category sum is 260 + 240 = 500.
      assert.isAtLeast(clustered.valueDomain.max, 260);
      assert.isBelow(clustered.valueDomain.max, 500);
      assert.isAtLeast(stacked.valueDomain.max, 500);

      // Both preserve exact series values in normalizedValues and rendered bars.
      const clusteredValues = clustered.bars.map((b) => b.value);
      const stackedValues = stacked.bars.map((b) => b.value);
      assert.deepStrictEqual(clusteredValues, stackedValues);
    }
  });

  it("respects explicit axis scaling, value formats, units, legend positions, and dark theme", () => {
    assert.strictEqual(formatStudioChartValue(1250.5, "currency", "$"), "$1,250.5");
    assert.strictEqual(formatStudioChartValue(42.25, "percent"), "42.25%");
    assert.strictEqual(formatStudioChartValue(2_500_000, "compact"), "2.5M");
    assert.strictEqual(formatStudioChartValue(85, "number", "ms"), "85 ms");

    const spec = sampleChart({
      valueAxis: { min: 0, max: 400, step: 100, format: "compact", unit: "USD" },
      legendPosition: "right",
    });
    const layout = computeStudioChartLayout(spec, { width: 720, height: 400, theme: "dark" });
    assert.strictEqual(layout.valueDomain.min, 0);
    assert.strictEqual(layout.valueDomain.max, 400);
    assert.strictEqual(layout.valueDomain.step, 100);
    assert.deepStrictEqual(
      layout.yTicks.map((t) => t.value),
      [0, 100, 200, 300, 400],
    );
    assert.strictEqual(layout.legend.length, 2);
    assert.isTrue(layout.legend[0]!.x > layout.plotArea.x + layout.plotArea.width);

    const noLegend = computeStudioChartLayout(sampleChart({ legendPosition: "none" }));
    assert.strictEqual(noLegend.legend.length, 0);
  });

  it("escapes all untrusted text and attributes in SVG output to prevent XSS", () => {
    const xssSpec = sampleChart({
      id: "chart-xss-1",
      title: `<script>alert("xss")</script> & 'quotes'`,
      subtitle: `<img src=x onerror="alert(1)">`,
      categories: [`<svg onload="alert(2)">`, "Q2", "Q3", "Q4"],
      series: [
        {
          id: "series-xss",
          name: `Series "A" & <B>`,
          values: [10, 20, 30, 40],
        },
      ],
    });
    const svg = renderStudioChartSvg(xssSpec);
    assert.notInclude(svg, "<script");
    assert.notInclude(svg, "<img");
    assert.notInclude(svg, "<svg onload");
    assert.include(svg, "&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;");
    assert.include(svg, "&amp; &#39;quotes&#39;");
    assert.include(svg, "Series &quot;A&quot; &amp; &lt;B&gt;");
  });

  it("rejects NaN, Infinity, malformed hex colors, duplicate IDs, mismatched lengths, and oversized inputs", () => {
    const badCases: ReadonlyArray<{ readonly label: string; readonly spec: unknown }> = [
      { label: "non-object", spec: "not-a-chart" },
      { label: "empty id", spec: sampleChart({ id: "" }) },
      { label: "unsafe id", spec: sampleChart({ id: "../evil" }) },
      { label: "unknown kind", spec: { ...sampleChart(), kind: "radar" } },
      {
        label: "NaN value",
        spec: sampleChart({
          series: [{ id: "s1", name: "S1", values: [1, Number.NaN, 3, 4] }],
        }),
      },
      {
        label: "Infinity value",
        spec: sampleChart({
          series: [{ id: "s1", name: "S1", values: [1, Number.POSITIVE_INFINITY, 3, 4] }],
        }),
      },
      {
        label: "-Infinity value",
        spec: sampleChart({
          series: [{ id: "s1", name: "S1", values: [1, Number.NEGATIVE_INFINITY, 3, 4] }],
        }),
      },
      {
        label: "negative pie value",
        spec: sampleChart({
          kind: "pie",
          series: [{ id: "s1", name: "S1", values: [10, -5, 20, 30] }],
        }),
      },
      {
        label: "malformed series color",
        spec: sampleChart({
          series: [{ id: "s1", name: "S1", values: [1, 2, 3, 4], color: "javascript:alert(1)" }],
        }),
      },
      {
        label: "malformed palette color",
        spec: sampleChart({ palette: ["#12345"] }),
      },
      {
        label: "duplicate series id",
        spec: sampleChart({
          series: [
            { id: "dup", name: "A", values: [1, 2, 3, 4] },
            { id: "dup", name: "B", values: [5, 6, 7, 8] },
          ],
        }),
      },
      {
        label: "mismatched values length",
        spec: sampleChart({
          series: [{ id: "s1", name: "A", values: [1, 2] }],
        }),
      },
      {
        label: "axis max <= min",
        spec: sampleChart({ valueAxis: { min: 100, max: 50 } }),
      },
      {
        label: "non-positive axis step",
        spec: sampleChart({ valueAxis: { step: 0 } }),
      },
      {
        label: "too many series",
        spec: sampleChart({
          series: Array.from({ length: studioChartMaxSeries + 1 }, (_, i) => ({
            id: `s-${i}`,
            name: `Series ${i}`,
            values: [1, 2, 3, 4],
          })),
        }),
      },
      {
        label: "too many categories",
        spec: sampleChart({
          categories: Array.from({ length: studioChartMaxCategories + 1 }, (_, i) => `C${i}`),
          series: [
            {
              id: "s1",
              name: "S1",
              values: Array.from({ length: studioChartMaxCategories + 1 }, (_, i) => i),
            },
          ],
        }),
      },
      {
        label: "oversized title",
        spec: sampleChart({ title: "x".repeat(201) }),
      },
      {
        label: "magnitude overflow value (1e308)",
        spec: sampleChart({
          series: [{ id: "s1", name: "S1", values: [1, 1e308, 3, 4] }],
        }),
      },
      {
        label: "sub-epsilon axis step",
        spec: sampleChart({ valueAxis: { step: 1e-12 } }),
      },
      {
        label: "multi-series pie",
        spec: sampleChart({
          kind: "pie",
          series: [
            { id: "s1", name: "A", values: [10, 20, 30, 40] },
            { id: "s2", name: "B", values: [5, 10, 15, 20] },
          ],
        }),
      },
      {
        label: "multi-series doughnut",
        spec: sampleChart({
          kind: "doughnut",
          series: [
            { id: "s1", name: "A", values: [10, 20, 30, 40] },
            { id: "s2", name: "B", values: [5, 10, 15, 20] },
          ],
        }),
      },
      {
        label: "XML-forbidden control char in title",
        spec: sampleChart({ title: "Bad\u0001Title" }),
      },
      {
        label: "XML-forbidden control char in category",
        spec: sampleChart({ categories: ["Q1\u0000", "Q2", "Q3", "Q4"] }),
      },
    ];

    for (const testCase of badCases) {
      const result = validateStudioChartSpec(testCase.spec);
      assert.isFalse(result.ok, `expected "${testCase.label}" to fail validation`);
    }
  });

  it("handles formatting boundary rounding and edge-case geometry without NaN or plotArea overflow", () => {
    // Rounding boundary promotion
    assert.strictEqual(formatStudioChartValue(999.999, "number"), "1,000");
    assert.strictEqual(formatStudioChartValue(999.999, "compact"), "1K");
    assert.strictEqual(formatStudioChartValue(999_999.999, "compact"), "1M");
    assert.strictEqual(formatStudioChartValue(999_999_999.999, "compact"), "1B");

    // Negative values and mixed-sign stacked bar/column
    for (const kind of ["bar", "column"] as const) {
      const mixedSpec = sampleChart({
        kind,
        stacked: true,
        series: [
          { id: "pos", name: "Gain", values: [40, -15, 25, 0] },
          { id: "neg", name: "Loss", values: [-20, -10, 15, -30] },
        ],
      });
      const layout = computeStudioChartLayout(mixedSpec);
      assert.isBelow(layout.valueDomain.min, 0);
      assert.isAbove(layout.valueDomain.max, 0);
      assertNoNaNInSvg(renderStudioChartSvg(mixedSpec), `mixed-sign stacked ${kind}`);
    }

    // All-zero series
    const allZero = sampleChart({
      kind: "column",
      series: [{ id: "z", name: "Zero", values: [0, 0, 0, 0] }],
    });
    const zeroLayout = computeStudioChartLayout(allZero);
    assert.isAbove(zeroLayout.valueDomain.max, zeroLayout.valueDomain.min);
    assertNoNaNInSvg(renderStudioChartSvg(allZero), "all-zero column");

    // Null gaps in line/area
    const nullGaps = sampleChart({
      kind: "area",
      series: [{ id: "s1", name: "S1", values: [10, null, 30, 40] }],
    });
    assertNoNaNInSvg(renderStudioChartSvg(nullGaps), "area with null gap");

    // Single-point line + single-slice 360-degree pie and doughnut + zero-sum pie
    const singleLine = sampleChart({
      kind: "line",
      categories: ["Only"],
      series: [{ id: "s1", name: "Only", values: [42] }],
    });
    assertNoNaNInSvg(renderStudioChartSvg(singleLine), "single-point line");

    for (const kind of ["pie", "doughnut"] as const) {
      const fullCircle = sampleChart({
        kind,
        categories: ["All"],
        series: [{ id: "s1", name: "All", values: [100] }],
      });
      const fullLayout = computeStudioChartLayout(fullCircle);
      assert.strictEqual(fullLayout.slices.length, 1);
      assert.strictEqual(fullLayout.slices[0]!.percentage, 100);
      assertNoNaNInSvg(renderStudioChartSvg(fullCircle), `360-deg ${kind}`);

      const zeroPie = sampleChart({
        kind,
        categories: ["A", "B"],
        series: [{ id: "s1", name: "Zero", values: [0, 0] }],
      });
      const zeroPieLayout = computeStudioChartLayout(zeroPie);
      assert.strictEqual(zeroPieLayout.slices.length, 0);
      assertNoNaNInSvg(renderStudioChartSvg(zeroPie), `zero-sum ${kind}`);
    }

    // Positive valueAxis.min and one-sided valueAxis bounds crossing data clamp bars inside plotArea
    for (const kind of ["bar", "column"] as const) {
      const clippedSpec = sampleChart({
        kind,
        stacked: false,
        series: [{ id: "s1", name: "S1", values: [50, 120, 200, 350] }],
        valueAxis: { min: 100, max: 300 },
      });
      const layout = computeStudioChartLayout(clippedSpec);
      for (const bar of layout.bars) {
        assert.isAtLeast(bar.x, layout.plotArea.x - 0.5);
        assert.isAtMost(bar.x + bar.width, layout.plotArea.x + layout.plotArea.width + 1.5);
        assert.isAtLeast(bar.y, layout.plotArea.y - 0.5);
        assert.isAtMost(bar.y + bar.height, layout.plotArea.y + layout.plotArea.height + 1.5);
      }
      assertNoNaNInSvg(renderStudioChartSvg(clippedSpec), `clipped ${kind}`);

      const oneSidedMin = sampleChart({
        kind,
        series: [{ id: "s1", name: "S1", values: [10, 20, 30, 40] }],
        valueAxis: { min: 500 },
      });
      const oneSidedLayout = computeStudioChartLayout(oneSidedMin);
      assert.isAbove(oneSidedLayout.valueDomain.max, oneSidedLayout.valueDomain.min);
      assertNoNaNInSvg(renderStudioChartSvg(oneSidedMin), `one-sided min ${kind}`);
    }

    // Scatter with empty categories and constant xValues
    const constScatter = sampleChart({
      kind: "scatter",
      categories: [],
      xValues: [5, 5, 5, 5],
      series: [{ id: "s1", name: "Pts", values: [10, 20, 30, 40] }],
    });
    const scatterLayout = computeStudioChartLayout(constScatter);
    assert.strictEqual(scatterLayout.scatterPoints.length, 4);
    assert.isAbove(scatterLayout.xDomain!.max, scatterLayout.xDomain!.min);
    assertNoNaNInSvg(renderStudioChartSvg(constScatter), "scatter constant xValues");

    // XML-forbidden control chars are stripped defensively by escapeSvgText
    assert.strictEqual(escapeSvgText("A\u0001B\u0000C\u001fD"), "ABCD");

    // Tiny positive values (1e-10 .. 2e-10) scale properly without flattening to 0
    const tinyLine = sampleChart({
      kind: "line",
      categories: ["T1", "T2"],
      series: [{ id: "s1", name: "Trace", values: [1e-10, 2e-10] }],
      valueAxis: { format: "number" },
    });
    const tinyLayout = computeStudioChartLayout(tinyLine, { width: 640, height: 360 });
    assert.isBelow(tinyLayout.valueDomain.max, 1e-6);
    const pt0 = tinyLayout.lines[0]!.points[0]!;
    const pt1 = tinyLayout.lines[0]!.points[1]!;
    assert.isAbove(Math.abs(pt0.cy - pt1.cy), 40, "tiny values must span visible plot height");
    assert.notStrictEqual(tinyLayout.yTicks[tinyLayout.yTicks.length - 1]!.label, "0");

    // Large closely-spaced values (1e12 .. 1e12 + 1, step 0.2) preserve distinct ticks and labels
    const largeCloseLine = sampleChart({
      kind: "line",
      categories: ["A", "B"],
      series: [{ id: "s1", name: "Big", values: [1_000_000_000_000, 1_000_000_000_001] }],
      valueAxis: { min: 1_000_000_000_000, max: 1_000_000_000_001, step: 0.2, format: "number" },
    });
    const largeCloseLayout = computeStudioChartLayout(largeCloseLine, { width: 640, height: 360 });
    assert.deepStrictEqual(
      largeCloseLayout.yTicks.map((t) => t.value),
      [
        1_000_000_000_000, 1_000_000_000_000.2, 1_000_000_000_000.4, 1_000_000_000_000.6,
        1_000_000_000_000.8, 1_000_000_000_001,
      ],
    );
    assert.strictEqual(new Set(largeCloseLayout.yTicks.map((t) => t.y)).size, 6);
    assert.strictEqual(new Set(largeCloseLayout.yTicks.map((t) => t.label)).size, 6);

    // 16-series chart and 40-slice pie chart wrap/cap legends strictly within SVG viewport
    const wideLegend = sampleChart({
      kind: "line",
      series: Array.from({ length: 16 }, (_, i) => ({
        id: `s-${i}`,
        name: `Series Name ${i + 1}`,
        values: [10 + i, 20 + i, 30 + i, 40 + i],
      })),
      legendPosition: "bottom",
    });
    for (const pos of ["top", "bottom", "right"] as const) {
      const lay = computeStudioChartLayout(
        { ...wideLegend, legendPosition: pos },
        { width: 640, height: 360 },
      );
      assert.isAtLeast(lay.plotArea.height, 40);
      for (const item of lay.legend) {
        assert.isAtLeast(item.x, 0);
        assert.isBelow(item.x, 640);
        assert.isAtLeast(item.y, 0);
        assert.isBelow(item.y, 360);
      }
    }
    const bigPie = sampleChart({
      kind: "pie",
      categories: Array.from({ length: 40 }, (_, i) => `Slice ${i + 1}`),
      series: [{ id: "p", name: "Share", values: Array.from({ length: 40 }, () => 1) }],
      legendPosition: "bottom",
    });
    const bigPieLayout = computeStudioChartLayout(bigPie, { width: 640, height: 360 });
    assert.isAtLeast(bigPieLayout.plotArea.height, 40);
    for (const item of bigPieLayout.legend) {
      assert.isBelow(item.x, 640);
      assert.isBelow(item.y, 360);
    }
    assert.isTrue(bigPieLayout.legend.some((item) => item.label.includes("more")));
  });
});
