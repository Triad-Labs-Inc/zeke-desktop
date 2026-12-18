// @vitest-environment jsdom
import { type StudioChartSpec, studioChartDefaultLightPalette } from "@zeke/shared/studioCharts";
import {
  defaultStudioSlideTheme,
  type StudioSlideElement,
  studioSlideHeight,
  type StudioSlidesDeck,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { newStudioSlideChart } from "@zeke/shared/studioSlidesCharts";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  pastedCutOff,
  pastedNonNumbers,
} from "../src/renderer/components/studio/studio-slides-chart-data.tsx";
import { StudioSlidesEditor } from "../src/renderer/components/studio/studio-slides-editor.tsx";
import {
  createStudioSlidesSession,
  type StudioSlidesImportImage,
  type StudioSlidesSave,
  type StudioSlidesSession,
  studioSlidesChartEditsNotReapplied,
} from "../src/renderer/lib/studioSlidesSession.ts";
import { installDialogShims } from "./fakeZeke.tsx";
import { savedAnswer } from "./studioSlidesFixtures.ts";

installDialogShims();

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  Reflect.deleteProperty(navigator, "clipboard");
});

const deckWith = (elements: ReadonlyArray<StudioSlideElement>): StudioSlidesDeck => ({
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [{ id: "slide-1", elements }],
});

const makeSession = (deck: StudioSlidesDeck): StudioSlidesSession =>
  createStudioSlidesSession({
    assets: [],
    deck,
    versionId: "ver-1",
    versionNumber: 1,
    canEdit: true,
    save: vi.fn<StudioSlidesSave>(async () => savedAnswer(2, [], "ver-2")),
    requestLatest: () => undefined,
    importImage: vi.fn<StudioSlidesImportImage>(),
    saveDelayMs: 60_000,
  });

const onClose = vi.fn<() => void>();

const renderEditor = (session: StudioSlidesSession) =>
  render(
    <StudioSlidesEditor
      session={session}
      title="Q4 Review"
      subtitle="Studio · Only you"
      charts={[]}
      resolvedAssets={{}}
      exporting={false}
      onExportPdf={async () => undefined}
      onExportPptx={async () => undefined}
      onClose={onClose}
    />,
  );

const chartOf = (session: StudioSlidesSession): StudioChartSpec => {
  const el = session.getSnapshot().deck.slides[0]!.elements.find((e) => e.kind === "chart");
  if (el?.kind !== "chart" || el.chart === undefined) {
    throw new Error("The slide has no chart.");
  }
  return el.chart;
};
/** Puts copied cells where "Replace from clipboard" reads them. */
const copy = (data: { readonly text?: string; readonly html?: string }) => {
  const types = [
    ...(data.text !== undefined ? ["text/plain"] : []),
    ...(data.html !== undefined ? ["text/html"] : []),
  ];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      read: async () => [
        {
          types,
          getType: async (format: string) => ({
            text: async () => (format === "text/plain" ? data.text : data.html) ?? "",
          }),
        },
      ],
    },
  });
};

const stage = () => screen.getByTestId("slides-stage");
const panel = () => screen.getByRole("complementary", { name: "Format" });
const grid = () => screen.getByRole("region", { name: "Chart data" });
const cell = (name: string) => within(grid()).getByRole("textbox", { name });
const cellValue = (name: string) => cell(name).getAttribute("value");
const type = (name: string, text: string) =>
  fireEvent.change(cell(name), { target: { value: text } });
const undo = () =>
  fireEvent.keyDown(document.activeElement ?? stage(), { key: "z", metaKey: true });
const chip = () => within(panel()).getByRole("button", { name: /^Series 1 colour, / });
const shownKind = () =>
  stage().querySelector("[data-chart-kind]")?.getAttribute("data-chart-kind") ?? null;

/** Selects the slide's only object from the keyboard and opens its data grid. */
const openData = () => {
  stage().focus();
  fireEvent.keyDown(stage(), { key: "Tab" });
  fireEvent.click(within(panel()).getByRole("button", { name: "Edit data" }));
};

const paste = (target: Element, data: { readonly text?: string; readonly html?: string }) =>
  fireEvent.paste(target, {
    clipboardData: {
      getData: (format: string) =>
        format === "text/plain"
          ? (data.text ?? "")
          : format === "text/html"
            ? (data.html ?? "")
            : "",
    },
  });

describe("inserting a chart", () => {
  it("inserts each type from Insert › Chart in the middle of the slide, selected", () => {
    for (const [label, kind] of [
      ["Bar", "column"],
      ["Line", "line"],
      ["Pie", "pie"],
      ["Area", "area"],
    ] as const) {
      const session = makeSession(deckWith([]));
      renderEditor(session);
      fireEvent.click(screen.getByRole("button", { name: "Insert" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Chart" }));
      fireEvent.click(screen.getByRole("menuitem", { name: label }));
      expect(chartOf(session).kind).toBe(kind);
      expect(shownKind()).toBe(kind);
      // The slide and its thumbnail draw every value.
      for (const surface of [stage(), screen.getByRole("navigation", { name: "Slides" })]) {
        const drawn = [...surface.querySelectorAll("[data-value]")].map((el) =>
          el.getAttribute("data-value"),
        );
        expect(drawn).toEqual(expect.arrayContaining(["4", "6", "5", "8"]));
      }
      expect(within(panel()).getByRole("radio", { name: label }).getAttribute("aria-checked")).toBe(
        "true",
      );
      cleanup();
    }
  });

  it("switches type in the Format panel, and offers a pie only for one series", () => {
    const session = makeSession(deckWith([newStudioSlideChart("c1", "column")]));
    renderEditor(session);
    stage().focus();
    fireEvent.keyDown(stage(), { key: "Tab" });
    for (const [label, kind] of [
      ["Line", "line"],
      ["Area", "area"],
      ["Pie", "pie"],
      ["Bar", "column"],
    ] as const) {
      fireEvent.click(within(panel()).getByRole("radio", { name: label }));
      expect(chartOf(session).kind).toBe(kind);
      expect(shownKind()).toBe(kind);
    }
    act(() => {
      session.apply([{ type: "insert_chart_series", slideId: "slide-1", elementId: "c1", at: 1 }]);
    });
    expect(within(panel()).getByRole("radio", { name: "Pie" }).hasAttribute("data-disabled")).toBe(
      true,
    );
  });

  it("sets the title, value labels and legend", () => {
    const session = makeSession(deckWith([newStudioSlideChart("c1", "column")]));
    renderEditor(session);
    stage().focus();
    fireEvent.keyDown(stage(), { key: "Tab" });
    const title = within(panel()).getByRole("textbox", { name: "Chart title" });
    fireEvent.change(title, { target: { value: "Revenue by quarter, $M" } });
    fireEvent.keyDown(title, { key: "Enter" });
    fireEvent.click(within(panel()).getByRole("switch", { name: "Value labels" }));
    fireEvent.click(within(panel()).getByRole("switch", { name: "Legend" }));
    expect(chartOf(session)).toMatchObject({
      title: "Revenue by quarter, $M",
      showDataLabels: true,
      legendPosition: "bottom",
    });
    expect(stage().textContent).toContain("Revenue by quarter, $M");
  });
});

/** A chart object that shows the chart `chartId`, at the slide's corner. */
const pointer = (chartId: string): StudioSlideElement => {
  const { chart: _inline, ...box } = newStudioSlideChart("p", "line");
  return { ...box, x: 0, y: 0, chartId };
};
/** Selects the chart that shows another's data: the only object on the first slide. */
const selectPointer = () => {
  stage().focus();
  fireEvent.keyDown(stage(), { key: "Tab" });
};

describe("a chart that shows another chart's data", () => {
  it("points to the chart on a slide that changes it", () => {
    const deck = deckWith([pointer("c1-chart")]);
    renderEditor(
      makeSession({
        ...deck,
        slides: [
          ...deck.slides,
          { id: "slide-2", elements: [newStudioSlideChart("c1", "column")] },
        ],
      }),
    );
    selectPointer();
    expect(within(panel()).getByText(/Select that chart to change it/)).toBeTruthy();
  });

  it("says a chart saved outside the slides can't be edited here", () => {
    const outside = newStudioSlideChart("doc", "line").chart!;
    render(
      <StudioSlidesEditor
        session={makeSession(deckWith([pointer(outside.id)]))}
        title="Q4 Review"
        subtitle="Studio · Only you"
        charts={[outside]}
        resolvedAssets={{}}
        exporting={false}
        onExportPdf={async () => undefined}
        onExportPptx={async () => undefined}
        onClose={onClose}
      />,
    );
    selectPointer();
    expect(within(panel()).getByText(/saved with the document, outside the slides/)).toBeTruthy();
    expect(within(panel()).queryByText(/Select that chart/)).toBeNull();
  });
});

describe("a chart's colours", () => {
  it("gives a series a colour, and returns it to the chart's default colour", () => {
    const session = makeSession(deckWith([newStudioSlideChart("c1", "column")]));
    renderEditor(session);
    stage().focus();
    fireEvent.keyDown(stage(), { key: "Tab" });
    fireEvent.click(chip());
    const second = studioChartDefaultLightPalette[1]!;
    fireEvent.click(screen.getByRole("button", { name: `Chart colour 2, ${second}` }));
    expect(chartOf(session).series[0]!.color).toBe(second);
    fireEvent.click(chip());
    const reset = screen.getByRole("button", { name: "Default colour" });
    expect(reset.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(reset);
    expect(chartOf(session).series[0]).not.toHaveProperty("color");
  });

  it("offers one colour per palette slot on a pie with more slices than a palette holds", () => {
    const base = newStudioSlideChart("c1", "pie");
    const labels = Array.from({ length: 26 }, (_, i) => `S${i + 1}`);
    const session = makeSession(
      deckWith([
        {
          ...base,
          chart: {
            ...base.chart!,
            categories: labels,
            series: [{ ...base.chart!.series[0]!, values: labels.map((_, i) => i + 1) }],
          },
        },
      ]),
    );
    renderEditor(session);
    stage().focus();
    fireEvent.keyDown(stage(), { key: "Tab" });
    const slots = within(panel()).getAllByRole("button", { name: / colour, / });
    expect(slots.map((b) => b.textContent)).toEqual(
      labels.slice(0, studioChartDefaultLightPalette.length),
    );
    const note = within(panel()).getByText("Slices after 8 repeat these colours.");
    expect(
      within(panel())
        .getByRole("group", { name: "Slice colours" })
        .getAttribute("aria-describedby"),
    ).toBe(note.id);
    fireEvent.click(within(panel()).getByRole("button", { name: /^S2 colour, / }));
    fireEvent.click(screen.getByRole("button", { name: /^Chart colour 1, / }));
    expect(chartOf(session).palette?.[1]).toBe(studioChartDefaultLightPalette[0]);
  });
});

describe("editing a chart's data", () => {
  it("updates the chart as a value is typed, one undo step per cell", () => {
    const session = makeSession(deckWith([newStudioSlideChart("c1", "column")]));
    renderEditor(session);
    openData();
    expect(document.activeElement).toBe(cell("Q1, Series 1"));

    type("Q4, Series 1", "3");
    type("Q4, Series 1", "3.");
    expect(chartOf(session).series[0]!.values[3]).toBe(3);
    expect(cellValue("Q4, Series 1")).toBe("3.");
    type("Q4, Series 1", "3.1");
    expect(chartOf(session).series[0]!.values[3]).toBe(3.1);

    // Text that is not a number stays in its cell, marked, and changes nothing.
    type("Q1, Series 1", "abc");
    expect(cell("Q1, Series 1").getAttribute("aria-invalid")).toBe("true");
    expect(chartOf(session).series[0]!.values[0]).toBe(4);

    type("Row 2 label", "Second");
    type("Series 1 name", "Revenue");
    expect(chartOf(session).categories[1]).toBe("Second");
    expect(chartOf(session).series[0]!.name).toBe("Revenue");

    undo();
    expect(chartOf(session).series[0]!.name).toBe("Series 1");
    undo();
    expect(chartOf(session).categories[1]).toBe("Q2");
    undo();
    expect(chartOf(session).series[0]!.values[3]).toBe(8);
    expect(cellValue("Q4, Series 1")).toBe("8");
  });

  it("adds a row and a series, and an undo takes each away", () => {
    const session = makeSession(deckWith([newStudioSlideChart("c1", "column")]));
    renderEditor(session);
    openData();
    fireEvent.click(within(grid()).getByRole("button", { name: "+ Row" }));
    expect(chartOf(session).categories).toHaveLength(5);
    fireEvent.click(within(grid()).getByRole("button", { name: "+ Series" }));
    expect(chartOf(session).series.map((s) => s.name)).toEqual(["Series 1", "Series 2"]);
    type("Row 2, Series 2", "7");
    expect(chartOf(session).series[1]!.values[1]).toBe(7);
    expect(stage().querySelectorAll("[data-chart-kind] rect").length).toBeGreaterThan(5);

    undo();
    undo();
    expect(chartOf(session).series).toHaveLength(1);
    undo();
    expect(chartOf(session).categories).toHaveLength(4);
  });

  it("pastes cells copied from a sheet at the chosen cell, as one undo step", () => {
    const session = makeSession(deckWith([newStudioSlideChart("c1", "column")]));
    renderEditor(session);
    openData();
    const corner = cell("Row 1 label");
    act(() => corner.focus());
    paste(corner, { text: "Q1\t$2.1\nQ2\t2.4\nQ3\t2.6\nQ4\t3.1\nQ5\t3.3\n" });
    expect(chartOf(session).categories).toEqual(["Q1", "Q2", "Q3", "Q4", "Q5"]);
    expect(chartOf(session).series[0]!.values).toEqual([2.1, 2.4, 2.6, 3.1, 3.3]);
    undo();
    expect(chartOf(session).categories).toHaveLength(4);
    expect(chartOf(session).series[0]!.values).toEqual([4, 6, 5, 8]);
  });

  it("leaves pasted values that are not numbers empty, and says so", () => {
    const session = makeSession(deckWith([newStudioSlideChart("c1", "column")]));
    renderEditor(session);
    openData();
    const first = cell("Q1, Series 1");
    act(() => first.focus());
    paste(first, { text: "1,234\n1,5\n(2,000)\n" });
    expect(chartOf(session).series[0]!.values).toEqual([1234, null, -2000, 8]);
    expect(screen.getByText(pastedNonNumbers)).toBeTruthy();
  });

  it("says when the copied cells were cut off before they reached the chart", () => {
    const session = makeSession(deckWith([newStudioSlideChart("c1", "column")]));
    renderEditor(session);
    openData();
    const first = cell("Q1, Series 1");
    act(() => first.focus());
    // A cell longer than a paste reads is cut short.
    paste(first, { text: `1\n2\n${"9".repeat(9_000)}\n` });
    expect(chartOf(session).series[0]!.values.slice(0, 2)).toEqual([1, 2]);
    expect(screen.getByText(pastedCutOff, { exact: false })).toBeTruthy();
  });

  it("pastes an HTML table when the clipboard has no plain text", () => {
    const session = makeSession(deckWith([newStudioSlideChart("c1", "column")]));
    renderEditor(session);
    openData();
    const name = cell("Series 1 name");
    act(() => name.focus());
    paste(name, {
      html: "<table><tr><td>Revenue</td><td>Cost</td></tr><tr><td>1</td><td>2</td></tr></table>",
    });
    expect(chartOf(session).series.map((s) => [s.name, s.values[0]])).toEqual([
      ["Revenue", 1],
      ["Cost", 2],
    ]);
  });

  it("keeps one undo step for a cell however long the person pauses, and starts another on the next visit", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const session = makeSession(deckWith([newStudioSlideChart("c1", "column")]));
    renderEditor(session);
    openData();
    act(() => cell("Q2, Series 1").focus());
    type("Q2, Series 1", "1");
    vi.setSystemTime(Date.now() + 5_000);
    type("Q2, Series 1", "12");
    expect(chartOf(session).series[0]!.values[1]).toBe(12);

    act(() => cell("Q3, Series 1").focus());
    act(() => cell("Q2, Series 1").focus());
    type("Q2, Series 1", "123");

    undo();
    expect(chartOf(session).series[0]!.values[1]).toBe(12);
    undo();
    expect(chartOf(session).series[0]!.values[1]).toBe(6);
    expect(session.getSnapshot().canUndo).toBe(false);
  });

  it("starts a new undo step when the grid is closed and opened again", () => {
    const session = makeSession(deckWith([newStudioSlideChart("c1", "column")]));
    renderEditor(session);
    openData();
    type("Q1, Series 1", "7");
    fireEvent.keyDown(cell("Q1, Series 1"), { key: "Escape" });
    fireEvent.click(within(panel()).getByRole("button", { name: "Edit data" }));
    type("Q1, Series 1", "8");

    undo();
    expect(chartOf(session).series[0]!.values[0]).toBe(7);
  });

  it("pastes one cell of an HTML table when the clipboard has no plain text", () => {
    const session = makeSession(deckWith([newStudioSlideChart("c1", "column")]));
    renderEditor(session);
    openData();
    const value = cell("Q2, Series 1");
    act(() => value.focus());
    expect(paste(value, { html: "<table><tr><td>42</td></tr></table>" })).toBe(false);
    expect(chartOf(session).series[0]!.values[1]).toBe(42);
    undo();
    expect(chartOf(session).series[0]!.values[1]).toBe(6);
  });

  it("replaces all the data with the copied table, its first row the series names, as one undo step", async () => {
    const session = makeSession(deckWith([newStudioSlideChart("c1", "column")]));
    renderEditor(session);
    openData();
    // Opening the grid chose its first value; the button still replaces everything.
    expect(document.activeElement).toBe(cell("Q1, Series 1"));
    copy({ text: "Month\tRevenue\tCost\nJan\t1\t2\nFeb\t3\t4\n" });
    fireEvent.click(within(grid()).getByRole("button", { name: "Replace from clipboard" }));
    await waitFor(() => expect(chartOf(session).categories).toEqual(["Jan", "Feb"]));
    expect(chartOf(session).series.map((s) => [s.name, s.values])).toEqual([
      ["Revenue", [1, 3]],
      ["Cost", [2, 4]],
    ]);
    undo();
    expect(chartOf(session).categories).toEqual(["Q1", "Q2", "Q3", "Q4"]);
    expect(chartOf(session).series.map((s) => s.name)).toEqual(["Series 1"]);
  });

  it("says what did not fit when replacing the data from the clipboard", async () => {
    const session = makeSession(deckWith([newStudioSlideChart("c1", "pie")]));
    renderEditor(session);
    openData();
    copy({ text: "Fruit\tA\tB\nApple\t1\t2\n" });
    fireEvent.click(within(grid()).getByRole("button", { name: "Replace from clipboard" }));
    await waitFor(() => expect(chartOf(session).categories).toEqual(["Apple"]));
    expect(chartOf(session).series.map((s) => s.name)).toEqual(["A"]);
    expect(screen.getByText(/a pie chart shows one series/)).toBeTruthy();
  });

  it("asks for copied cells when the clipboard holds none", async () => {
    const session = makeSession(deckWith([newStudioSlideChart("c1", "column")]));
    renderEditor(session);
    openData();
    copy({ text: "" });
    fireEvent.click(within(grid()).getByRole("button", { name: "Replace from clipboard" }));
    expect(await screen.findByText(/Copy cells from a sheet first/)).toBeTruthy();
    expect(chartOf(session).categories).toHaveLength(4);
  });

  it("types one copied value into a cell as text", () => {
    const session = makeSession(deckWith([newStudioSlideChart("c1", "column")]));
    renderEditor(session);
    openData();
    const value = cell("Q1, Series 1");
    act(() => value.focus());
    expect(paste(value, { text: "9" })).toBe(true);
    expect(chartOf(session).series[0]!.values[0]).toBe(4);
  });

  it("closes with Escape and leaves the deck open", () => {
    const session = makeSession(deckWith([newStudioSlideChart("c1", "column")]));
    renderEditor(session);
    openData();
    fireEvent.keyDown(cell("Q1, Series 1"), { key: "Escape" });
    expect(screen.queryByRole("region", { name: "Chart data" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(
      within(panel()).getByRole("button", { name: "Edit data" }).getAttribute("aria-expanded"),
    ).toBe("false");
  });

  it("tells the person when another writer's change left their chart edit out", () => {
    const session = makeSession(deckWith([newStudioSlideChart("c1", "column")]));
    renderEditor(session);
    openData();
    type("Q2, Series 1", "7");
    const theirs = deckWith([
      {
        ...newStudioSlideChart("c1", "column"),
        chart: { ...newStudioSlideChart("c1", "column").chart!, categories: ["A", "B", "C", "D"] },
      },
    ]);
    act(() => {
      session.receiveVersion({ deck: theirs, assets: [], versionId: "ver-3", versionNumber: 3 });
    });
    fireEvent.click(screen.getByRole("button", { name: /reapply/i }));
    expect(screen.getByText(studioSlidesChartEditsNotReapplied)).toBeTruthy();
    expect(chartOf(session).categories).toEqual(["A", "B", "C", "D"]);
  });
});
