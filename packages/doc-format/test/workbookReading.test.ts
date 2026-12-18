import { docKindFormatVersions, docStartFormatVersion } from "@zeke/shared/docRules";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  extractWorkbookBlocks,
  inspectWorkbookUpdateFormat,
  workbookFormatVersionKey,
  workbookRootNames,
  workbookSearchTextMaxLength,
  workbookToYjsUpdate,
} from "../src/workbook.ts";
import { salesWorkbook, salesWorkbookCells } from "./workbookCapacityFixture.ts";

/**
 * What the server reads out of a workbook's Yjs state (`workbookReading.ts`):
 * its cell text for search, bounded, and the stored format an update needs.
 */

describe("a workbook's readable copy", () => {
  it("is one table block per sheet: its name, then typed text row by row, no formulas", () => {
    const blocks = extractWorkbookBlocks({
      schemaVersion: 1,
      sheets: [
        {
          sheetId: "sheet-1",
          name: "Sales",
          index: 0,
          cells: {
            B2: { input: "Ada" },
            A1: { input: "Region" },
            B1: { input: "Rep" },
            A2: { input: "North" },
            C2: { input: "=Sheet2!A1" },
            D10: { input: "", numberFormat: "0%" },
            A11: { input: "  Total  " },
          },
        },
        { sheetId: "sheet-2", name: "Empty", index: 1, cells: {} },
      ],
      charts: [],
    });
    expect(blocks).toEqual([
      {
        blockId: "sheet-1",
        kind: "table",
        position: 0,
        text: "Sales\nRegion\tRep\nNorth\tAda\nTotal",
      },
      { blockId: "sheet-2", kind: "table", position: 1, text: "Empty" },
    ]);
  });

  it("keeps at most workbookSearchTextMaxLength characters over all sheets, names included", () => {
    const blocks = extractWorkbookBlocks({
      ...salesWorkbook(4_000),
      sheets: [
        ...salesWorkbook(4_000).sheets,
        { sheetId: "sheet-2", name: "Later", index: 1, cells: { A1: { input: "far" } } },
      ],
    });
    expect(blocks[0]?.text.length).toBe(workbookSearchTextMaxLength);
    expect(blocks[0]?.text.startsWith("Sales\nDate\tRegion\tRep")).toBe(true);
    expect(blocks[1]).toEqual({ blockId: "sheet-2", kind: "table", position: 1, text: "" });
  });

  it("never cuts the text between the two halves of a character", () => {
    const cells = Object.fromEntries(
      Array.from({ length: 60 }, (_, index) => [`A${index + 1}`, { input: "😀".repeat(1_000) }]),
    );
    const lengths = ["S", "Sa"].map((name) => {
      const [block] = extractWorkbookBlocks({
        schemaVersion: 1,
        sheets: [{ sheetId: "sheet-1", name, index: 0, cells }],
        charts: [],
      });
      expect(block?.text.isWellFormed()).toBe(true);
      return block?.text.length;
    });
    // After "S\n" the cut falls inside a character; after "Sa\n" between two.
    expect(lengths).toEqual([workbookSearchTextMaxLength - 1, workbookSearchTextMaxLength]);
  });

  it("counts sheet names toward the limit, so many named sheets cannot pass it", () => {
    const name = "N".repeat(31);
    const blocks = extractWorkbookBlocks({
      schemaVersion: 1,
      sheets: Array.from({ length: 5_000 }, (_, index) => ({
        sheetId: `s-${index}`,
        name: `${name.slice(0, 31 - String(index).length)}${index}`,
        index,
        cells: {},
      })),
      charts: [],
    });
    const total = blocks.reduce((sum, block) => sum + block.text.length, 0);
    expect(total).toBe(workbookSearchTextMaxLength);
  });
});

/** A workbook update that sets the meta entry `key` to `value`. */
const announcing = (key: string, value: unknown = true) => {
  const ydoc = new Y.Doc();
  ydoc.getMap(workbookRootNames.meta).set(key, value);
  return Y.encodeStateAsUpdate(ydoc);
};

describe("the stored format a workbook update needs", () => {
  it("is the first for the workbook layout and for any plain Yjs", () => {
    expect(inspectWorkbookUpdateFormat(workbookToYjsUpdate(salesWorkbook(3)))).toEqual({
      empty: false,
      requiredFormatVersion: docStartFormatVersion,
    });
    expect(inspectWorkbookUpdateFormat(Y.encodeStateAsUpdate(new Y.Doc()))).toEqual({
      empty: true,
      requiredFormatVersion: docStartFormatVersion,
    });
    expect(inspectWorkbookUpdateFormat(Uint8Array.from([255, 1, 2]))).toBeNull();
  });

  it("is the version an update announces when this code knows it", () => {
    expect(
      inspectWorkbookUpdateFormat(
        announcing(workbookFormatVersionKey(docKindFormatVersions.sheets)),
      ),
    ).toEqual({
      empty: false,
      requiredFormatVersion: docKindFormatVersions.sheets,
    });
  });

  it("refuses an update announcing a version this code does not know, or not a version", () => {
    for (const version of [docKindFormatVersions.sheets + 1, 2 ** 53 - 1, Number.MAX_VALUE]) {
      expect(inspectWorkbookUpdateFormat(announcing(workbookFormatVersionKey(version)))).toBeNull();
    }
    for (const key of [
      "formatVersion",
      "formatVersion.",
      "formatVersion.0",
      "formatVersion.01",
      "formatVersion.-1",
      "formatVersion.1.5",
      "formatVersion.Infinity",
      "formatVersion.x",
      "formatVersions.1",
    ]) {
      expect(inspectWorkbookUpdateFormat(announcing(key))).toBeNull();
    }
    const known = workbookFormatVersionKey(docKindFormatVersions.sheets);
    for (const value of [false, 1, "true", null, [true], Uint8Array.of(1)]) {
      expect(inspectWorkbookUpdateFormat(announcing(known, value))).toBeNull();
    }
  });

  it("refuses a later update announcing an unknown version after a known one", () => {
    const ydoc = new Y.Doc();
    const meta = ydoc.getMap(workbookRootNames.meta);
    meta.set(workbookFormatVersionKey(docKindFormatVersions.sheets), true);
    const first = Y.encodeStateAsUpdate(ydoc);
    expect(inspectWorkbookUpdateFormat(first)?.requiredFormatVersion).toBe(
      docKindFormatVersions.sheets,
    );
    const known = Y.encodeStateVector(ydoc);
    meta.set(workbookFormatVersionKey(docKindFormatVersions.sheets + 1), true);
    expect(inspectWorkbookUpdateFormat(Y.encodeStateAsUpdate(ydoc, known))).toBeNull();
  });
});

/** Whether {@link salesWorkbook} of `rows` rows fits in `share` of the size limit. */
const fits = (rows: number, share: number) =>
  workbookToYjsUpdate(salesWorkbook(rows)).byteLength <= Math.floor(docMaxEncodedBytes * share);

describe("how many cells fit", () => {
  /*
   * A realistic ten-column sales workbook (`workbookCapacityFixture.ts`),
   * written fresh in one transaction. An edited workbook keeps a small
   * record of each overwritten entry, so it fits somewhat fewer.
   *
   * - 80% of docMaxEncodedBytes: 1,748 rows + header = 17,490 cells (1,199,797 bytes).
   * - 100% of docMaxEncodedBytes: 2,177 rows + header = 21,780 cells (1,499,669 bytes).
   */
  it("is 17,490 populated cells at 80% of the size limit", () => {
    expect(fits(1_748, 0.8)).toBe(true);
    expect(fits(1_749, 0.8)).toBe(false);
    expect(salesWorkbookCells(1_748)).toBe(17_490);
  });

  it("is 21,780 populated cells at 100% of the size limit", () => {
    expect(fits(2_177, 1)).toBe(true);
    expect(fits(2_178, 1)).toBe(false);
    expect(salesWorkbookCells(2_177)).toBe(21_780);
  });
});
