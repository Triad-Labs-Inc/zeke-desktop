// @vitest-environment jsdom
import {
  computeStudioChartLayout,
  renderStudioChartSvg,
  type StudioChartSpec,
} from "@zeke/shared/studioCharts";
import { render } from "@testing-library/react";
import { assert, describe, it } from "vitest";
import { StudioChartSvg } from "../src/renderer/components/studio/studio-chart-svg.tsx";

const revenueSpec: StudioChartSpec = {
  id: "q-revenue-ui",
  kind: "column",
  title: "Quarterly Revenue",
  subtitle: "FY 2026",
  categories: ["Q1", "Q2", "Q3", "Q4"],
  series: [
    { id: "actual", name: "Actual", values: [120, 185, 210, 260] },
    { id: "plan", name: "Plan", values: [110, 170, 195, 245] },
  ],
  valueAxis: { format: "currency", unit: "$" },
  legendPosition: "bottom",
  showDataLabels: true,
};

describe("<StudioChartSvg>", () => {
  it("renders consistent numeric values matching computeStudioChartLayout and renderStudioChartSvg", () => {
    const layout = computeStudioChartLayout(revenueSpec, { width: 640, height: 360 });
    const exportedSvg = renderStudioChartSvg(revenueSpec, { width: 640, height: 360 });

    const { container } = render(<StudioChartSvg spec={revenueSpec} width={640} height={360} />);
    const svgEl = container.querySelector("svg");
    assert.isNotNull(svgEl);
    assert.strictEqual(svgEl?.getAttribute("data-chart-id"), revenueSpec.id);
    assert.strictEqual(svgEl?.getAttribute("data-chart-kind"), revenueSpec.kind);

    const reactValues = Array.from(container.querySelectorAll("[data-value]"))
      .map((node) => node.getAttribute("data-value") ?? "")
      .toSorted((a, b) => a.localeCompare(b));
    const svgValues = Array.from(
      exportedSvg.matchAll(/data-value="([^"]+)"/g),
      (m) => m[1]!,
    ).toSorted((a, b) => a.localeCompare(b));
    const expectedValues = layout.normalizedValues
      .filter((d) => d.value !== null)
      .map((d) => String(d.value))
      .toSorted((a, b) => a.localeCompare(b));

    assert.deepStrictEqual(reactValues, expectedValues);
    assert.deepStrictEqual(svgValues, expectedValues);
    assert.include(container.textContent ?? "", "Quarterly Revenue");
  });

  it("renders a calm fallback message without crashing on invalid chart specs", () => {
    const invalidSpec: StudioChartSpec = {
      ...revenueSpec,
      series: [{ id: "bad", name: "Bad", values: [Number.NaN, 1, 2, 3] }],
    };

    const { container } = render(<StudioChartSvg spec={invalidSpec} />);
    assert.isNull(container.querySelector("svg"));
    assert.include(container.textContent ?? "", "Chart data could not be displayed.");
  });
});
