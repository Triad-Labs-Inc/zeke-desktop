import { describe, expect, it } from "vitest";
import {
  isNativeStudioDocumentPath,
  nativeStudioDocumentKindOf,
  studioDisplayTitle,
  studioHumanizeActivityTitle,
} from "../src/studioDisplayNames.ts";

describe("isNativeStudioDocumentPath", () => {
  it("matches Studio's own document suffixes in any case", () => {
    expect(isNativeStudioDocumentPath("q3-board-deck.slides.json")).toBe(true);
    expect(isNativeStudioDocumentPath("Model.SHEETS.JSON")).toBe(true);
    expect(isNativeStudioDocumentPath("notes/brief.doc.json")).toBe(true);
    expect(isNativeStudioDocumentPath("notes/week-one.board.json")).toBe(true);
    expect(nativeStudioDocumentKindOf("deck.Slides.Json")).toBe("slides");
    expect(nativeStudioDocumentKindOf("model.sheets.json")).toBe("sheets");
    expect(nativeStudioDocumentKindOf("brief.doc.json")).toBe("doc");
    expect(nativeStudioDocumentKindOf("week-one.board.json")).toBe("whiteboard");
  });

  it("leaves every other file alone, plain JSON included", () => {
    for (const name of ["config.json", "slides.json", "report.pdf", "data.csv", "deck.pptx"]) {
      expect(isNativeStudioDocumentPath(name)).toBe(false);
      expect(nativeStudioDocumentKindOf(name)).toBeNull();
    }
  });
});

describe("studioDisplayTitle", () => {
  it("turns slug names of Studio documents into titles", () => {
    expect(studioDisplayTitle("q3-board-deck.slides.json")).toBe("Q3 Board Deck");
    expect(studioDisplayTitle("enterprise_variance_model.sheets.json")).toBe(
      "Enterprise Variance Model",
    );
    expect(studioDisplayTitle("arr-and-kpi-review.doc.json")).toBe("ARR and KPI Review");
    expect(studioDisplayTitle("fy27-faq.doc.json")).toBe("FY27 FAQ");
    expect(studioDisplayTitle("Q3-Board-Deck.slides.json")).toBe("Q3 Board Deck");
    expect(studioDisplayTitle("untitled.doc.json")).toBe("Untitled");
    expect(studioDisplayTitle(".slides.json")).toBe("Untitled");
  });

  it("keeps a Studio document's title that is already a title", () => {
    expect(studioDisplayTitle("Q3 Board Deck.slides.json")).toBe("Q3 Board Deck");
    expect(
      studioDisplayTitle({
        displayName: "Launch plan — draft",
        relativePath: "launch-plan.doc.json",
      }),
    ).toBe("Launch plan — draft");
  });

  it("reads the relative path when the display name is empty", () => {
    expect(
      studioDisplayTitle({ displayName: "", relativePath: "decks/q4-review.slides.json" }),
    ).toBe("Q4 Review");
    expect(studioDisplayTitle({ displayName: null, relativePath: "src/index.ts" })).toBe(
      "index.ts",
    );
    expect(studioDisplayTitle({})).toBe("Untitled");
  });

  it("keeps every other file's own name", () => {
    for (const name of [
      "report.pdf",
      "budget.csv",
      "Revenue model.xlsx",
      "brief.docx",
      "chart-1.png",
      "index.ts",
      "config.json",
      "q3-board-deck.pptx",
    ]) {
      expect(studioDisplayTitle(name)).toBe(name);
      expect(studioDisplayTitle({ displayName: name, relativePath: `out/${name}` })).toBe(name);
    }
  });
});

describe("studioHumanizeActivityTitle", () => {
  it("names Studio documents by title inside a step's words", () => {
    expect(studioHumanizeActivityTitle("Updating q3-board-deck.slides.json")).toBe(
      "Updating Q3 Board Deck",
    );
    expect(
      studioHumanizeActivityTitle("Read `models/enterprise_variance_model.sheets.json` (v3)"),
    ).toBe("Read `Enterprise Variance Model` (v3)");
    expect(studioHumanizeActivityTitle("Reading week-one.board.json")).toBe("Reading Week One");
    expect(studioHumanizeActivityTitle('Create "launch-brief.doc.json"')).toBe(
      'Create "Launch Brief"',
    );
  });

  it("leaves other file names and plain words alone", () => {
    expect(studioHumanizeActivityTitle("Edit src/index.ts and config.json")).toBe(
      "Edit src/index.ts and config.json",
    );
    expect(studioHumanizeActivityTitle("Thinking…")).toBe("Thinking…");
  });
});
