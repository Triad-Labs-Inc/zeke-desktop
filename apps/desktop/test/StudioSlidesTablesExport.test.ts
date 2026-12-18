import { assert, describe, it } from "@effect/vitest";
import {
  applyStudioSlidesCommands,
  type StudioSlidesCommand,
} from "@zeke/shared/studioSlidesCommands";
import {
  defaultStudioSlideTheme,
  renderStudioSlideSvg,
  studioMaxTableRows,
  type StudioSlidesDeck,
  type StudioSlideTableElement,
} from "@zeke/shared/studioSlides";
import { newStudioSlideTable, studioSlideTableLayout } from "@zeke/shared/studioSlidesTables";
import { Effect } from "effect";
import { exportSlidesToPptxEffect } from "../src/main/studio/studioSlidesPptxExport.ts";
import { openSafeZip } from "../src/office/ooxmlZip.ts";

const target = { slideId: "s1", elementId: "t1" } as const;

/** A table made in the editor: typed cells, a row added, a cell filled, lines between rows only. */
const editedDeck = (more: ReadonlyArray<StudioSlidesCommand> = []): StudioSlidesDeck => {
  const deck: StudioSlidesDeck = {
    schemaVersion: 2,
    width: 1280,
    height: 720,
    theme: defaultStudioSlideTheme,
    slides: [{ id: "s1", elements: [newStudioSlideTable("t1", 2, 3)] }],
  };
  const cell = (row: number, column: number, text: string): StudioSlidesCommand => ({
    type: "edit_table_cell",
    from: 0,
    to: Number.MAX_SAFE_INTEGER,
    ...target,
    row,
    column,
    text,
  });
  const result = applyStudioSlidesCommands(deck, [
    cell(0, 0, "Plan"),
    cell(0, 1, "Seats"),
    cell(0, 2, "MRR"),
    cell(1, 0, "Team"),
    cell(1, 1, "4,120"),
    cell(1, 2, "$74k"),
    { type: "insert_table_row", ...target, at: 2 },
    cell(2, 0, "Business"),
    { type: "fill_table_cells", ...target, cells: [{ row: 2, column: 0 }], fill: "#F6E6DF" },
    { type: "update_element", ...target, kind: "table", changes: { borders: "rows" } },
    ...more,
  ]);
  if (!result.ok) {
    throw new Error(result.message);
  }
  return result.deck;
};

const tableIn = (deck: StudioSlidesDeck): StudioSlideTableElement => {
  const el = deck.slides[0]!.elements[0]!;
  if (el.kind !== "table") {
    throw new Error("The slide's object is not a table.");
  }
  return el;
};

const slideSvg = (deck: StudioSlidesDeck) =>
  renderStudioSlideSvg({
    slide: deck.slides[0]!,
    theme: deck.theme,
    charts: [],
    resolvedAssets: {},
    slideIndex: 0,
  });

const slideXml = (deck: StudioSlidesDeck) =>
  Effect.gen(function* () {
    const exported = yield* exportSlidesToPptxEffect({
      title: "Table",
      deck,
      charts: [],
      resolvedAssets: {},
    });
    const zip = openSafeZip(exported.bytes);
    return yield* Effect.promise(() => zip.readEntryText("ppt/slides/slide1.xml"));
  });

/** Each `<a:tc>` of the slide's table, in reading order. */
const cellsXml = (xml: string): ReadonlyArray<string> =>
  [...xml.matchAll(/<a:tc>[\s\S]*?<\/a:tc>/g)].map((match) => match[0]);

describe("exporting a table edited on a slide", () => {
  it("draws the PDF's slide as the editor does: the cells, the fill and only the lines between rows", () => {
    const deck = editedDeck();
    const svg = slideSvg(deck);
    for (const text of ["Plan", "Seats", "MRR", "Team", "4,120", "$74k", "Business"]) {
      assert.include(svg, `>${text}</text>`);
    }
    assert.include(svg, 'fill="#F6E6DF"');
    // The header's text is bold.
    assert.match(svg, /font-weight="600">Plan</);
    // Rows only: two lines between three rows, none between columns and no frame.
    const lines = [
      ...svg.matchAll(/<line x1="([\d.]+)" y1="([\d.]+)" x2="([\d.]+)" y2="([\d.]+)"/g),
    ];
    assert.strictEqual(lines.length, 2);
    assert.isTrue(lines.every((line) => line[2] === line[4]));
    assert.notInclude(svg, 'fill="none" stroke="#e9e9e7" stroke-width="1.25"');
  });

  it.effect("writes PowerPoint cells with the same text, fill, header and lines", () =>
    Effect.gen(function* () {
      const deck = editedDeck();
      const cells = cellsXml(yield* slideXml(deck));
      assert.strictEqual(cells.length, tableIn(deck).rows.flat().length);
      const texts = cells.map((cell) => /<a:t>([^<]*)<\/a:t>/.exec(cell)?.[1] ?? "");
      assert.deepStrictEqual(texts, [
        "Plan",
        "Seats",
        "MRR",
        "Team",
        "4,120",
        "$74k",
        "Business",
        "",
        "",
      ]);
      assert.include(cells[0]!, 'b="1"');
      assert.notInclude(cells[3]!, 'b="1"');
      assert.include(cells[6]!, '<a:srgbClr val="F6E6DF"/></a:solidFill>  </a:tcPr>');
      // Rows only: no line at either side of a cell, none above the first row.
      for (const cell of cells) {
        assert.match(cell, /<a:lnL w="0"[^>]*><a:noFill\/><\/a:lnL>/);
        assert.match(cell, /<a:lnR w="0"[^>]*><a:noFill\/><\/a:lnR>/);
      }
      assert.match(cells[0]!, /<a:lnT w="0"[^>]*><a:noFill\/>/);
      assert.match(cells[3]!, /<a:lnT w="9525"/);
    }),
  );

  it.effect("drops the header in both exports when the header row is off", () =>
    Effect.gen(function* () {
      const deck = editedDeck([
        { type: "update_element", ...target, kind: "table", changes: { headerRow: false } },
      ]);
      assert.notMatch(slideSvg(deck), /font-weight="600"/);
      const cells = cellsXml(yield* slideXml(deck));
      assert.isTrue(cells.every((cell) => !cell.includes('b="1"')));
    }),
  );

  it.effect("lines up a right-aligned column in the PDF's slide and in PowerPoint", () =>
    Effect.gen(function* () {
      const deck = editedDeck([
        { type: "align_table_column", ...target, column: 1, align: "right" },
      ]);
      const svg = slideSvg(deck);
      assert.match(svg, /text-anchor="end"[^>]*>Seats</);
      assert.match(svg, /text-anchor="end"[^>]*>4,120</);
      assert.notMatch(svg, /text-anchor="[a-z]+"[^>]*>Plan</);
      const cells = cellsXml(yield* slideXml(deck));
      assert.include(cells[1]!, 'algn="r"');
      assert.include(cells[4]!, 'algn="r"');
      assert.notInclude(cells[0]!, 'algn="r"');
    }),
  );

  it.effect("writes to PowerPoint only the rows the slide shows inside the table's box", () =>
    Effect.gen(function* () {
      // Forty rows of three lines each are taller than an object may be (the edited deck has three), so the slide cuts them.
      const tall = "one\ntwo\nthree";
      const commands: Array<StudioSlidesCommand> = [];
      for (let row = 3; row < studioMaxTableRows; row += 1) {
        commands.push({ type: "insert_table_row", ...target, at: row });
      }
      for (let row = 0; row < studioMaxTableRows; row += 1) {
        commands.push({
          type: "edit_table_cell",
          from: 0,
          to: Number.MAX_SAFE_INTEGER,
          ...target,
          row,
          column: 0,
          text: tall,
        });
      }
      const deck = editedDeck(commands);
      const el = tableIn(deck);
      const layout = studioSlideTableLayout(el);
      assert.isAbove(layout.contentHeight, el.height);
      const shown = layout.rows.filter((row) => row.y < el.y + el.height).length;
      assert.isBelow(shown, studioMaxTableRows);
      const cells = cellsXml(yield* slideXml(deck));
      assert.strictEqual(cells.length, shown * 3);
    }),
  );
});
