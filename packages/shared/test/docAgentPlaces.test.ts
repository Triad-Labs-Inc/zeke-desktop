import { describe, expect, it } from "vitest";
import {
  docAgentChangedSheets,
  docAgentChangedSlides,
  docAgentSheetPlaceToShow,
  docAgentSlideToShow,
} from "../src/docAgentPlaces.ts";

type Marks = Parameters<typeof docAgentChangedSlides>[0];

describe("the slides an agent changed", () => {
  const marks: Marks = [
    { kind: "removed", blockId: "gone", before: { title: "Old", text: "Words" } },
    { kind: "added", blockId: "new", before: null },
    { kind: "changed", blockId: "plan", before: { title: "Plan" } },
    { kind: "changed", blockId: "plan", elementId: "head", before: { text: "On Monday" } },
    { kind: "moved", blockId: "plan", elementId: "box", before: null },
    { kind: "removed", blockId: "end", elementId: "old", before: { text: "Thanks" } },
  ];
  const slides = docAgentChangedSlides(marks);

  it("has each that is still there, with the objects still on it and what they said", () => {
    expect([...slides.keys()]).toEqual(["new", "plan", "end"]);
    expect(slides.get("new")).toEqual({ kind: "added", objects: [] });
    expect(slides.get("plan")).toEqual({
      kind: "changed",
      objects: [
        { id: "head", kind: "changed", was: "On Monday" },
        { id: "box", kind: "moved", was: null },
      ],
    });
    // The object went, and its slide changed by that.
    expect(slides.get("end")).toEqual({ kind: "changed", objects: [] });
  });

  it("goes to the first of them in the deck, unless one shows", () => {
    const order = ["start", "end", "plan", "new"];
    expect(docAgentSlideToShow(slides, order, "start")).toBe("end");
    expect(docAgentSlideToShow(slides, order, undefined)).toBe("end");
    expect(docAgentSlideToShow(slides, order, "plan")).toBeNull();
    expect(docAgentSlideToShow(slides, ["start"], "start")).toBeNull();
  });
});

describe("the sheets an agent changed", () => {
  const marks: Marks = [
    { kind: "removed", blockId: "gone", before: { name: "Old" } },
    { kind: "changed", blockId: "costs", cell: "B4", before: { input: "To do" } },
    { kind: "changed", blockId: "costs", cell: "A1", before: null },
    { kind: "added", blockId: "costs", chartId: "c1", before: null },
    { kind: "removed", blockId: "costs", chartId: "c2", before: null },
    { kind: "changed", blockId: "names", before: { name: "Was" } },
    { kind: "added", blockId: "charts", chartId: "c3", before: null },
    { kind: "removed", blockId: "bare", chartId: "c4", before: null },
  ];
  const sheets = docAgentChangedSheets(marks);

  it("has each that is still there, with its cells and charts", () => {
    expect([...sheets.keys()]).toEqual(["costs", "names", "charts", "bare"]);
    expect(sheets.get("costs")).toEqual({
      kind: null,
      cells: new Map([
        ["B4", "To do"],
        ["A1", null],
      ]),
      chartIds: new Set(["c1"]),
    });
    expect(sheets.get("names")?.kind).toBe("changed");
    // Its chart went, and the sheet changed by that.
    expect(sheets.get("bare")).toEqual({ kind: null, cells: new Map(), chartIds: new Set() });
  });

  it("goes to a cell of the sheet that shows, else of the first in the workbook", () => {
    const order = ["names", "costs", "charts"];
    const costs = { sheetId: "costs", cell: "B4", isChart: false };
    expect(docAgentSheetPlaceToShow(sheets, order, "costs")).toEqual(costs);
    expect(docAgentSheetPlaceToShow(sheets, ["other", ...order.slice(1)], "other")).toEqual(costs);
    expect(docAgentSheetPlaceToShow(sheets, order, undefined)).toEqual({
      sheetId: "names",
      cell: null,
      isChart: false,
    });
    expect(docAgentSheetPlaceToShow(sheets, order, "charts")).toEqual({
      sheetId: "charts",
      cell: null,
      isChart: true,
    });
    expect(docAgentSheetPlaceToShow(sheets, ["other", "bare"], "other")).toEqual({
      sheetId: "bare",
      cell: null,
      isChart: false,
    });
    expect(docAgentSheetPlaceToShow(new Map(), order, "costs")).toBeNull();
  });
});
