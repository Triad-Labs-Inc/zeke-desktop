import { docPresenceColorOf } from "@zeke/shared/docPresence";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocCellsCursor, DocRemoteCursor } from "../src/docsIpc.ts";
import {
  cellPresenceOf,
  cellsCursorSendMs,
  columnPresenceOf,
  createCellsCursorStore,
  makeCellsCursorSender,
  peopleBySheet,
  sheetPlaceOf,
} from "../src/renderer/lib/sheetsPresence.ts";
import { shiftDecimalPlaces } from "../src/renderer/lib/sheetsQuickFormats.ts";

/**
 * Who else is where in a workbook (board D23), without React: the others'
 * cells as the room relays them, this window's place sent at most ten
 * times a second, and how a frame covers each cell. And the toolbar's
 * quick decimal places.
 */

afterEach(() => {
  vi.useRealTimers();
});

const cells = (sheetId: string, extra: Partial<DocCellsCursor> = {}): DocCellsCursor => ({
  sheetId,
  startRow: 2,
  startCol: 2,
  endRow: 4,
  endCol: 3,
  editing: null,
  ...extra,
});

const remote = (
  connectionId: string,
  userId: string,
  name: string,
  place?: DocCellsCursor,
): DocRemoteCursor => ({
  connectionId,
  userId,
  name,
  anchor: null,
  head: null,
  ...(place === undefined ? {} : { cells: place }),
});

describe("the others' cells", () => {
  it("keeps each connection's cells with its person's colour, and forgets them", () => {
    const store = createCellsCursorStore();
    const heard = vi.fn<() => void>();
    store.subscribe(heard);
    store.set(remote("c-priya", "priya", "Priya Raman", cells("s-model")));
    store.set(remote("c-jonah", "jonah", " ", cells("s-hiring")));
    expect(store.get().map((each) => [each.name, each.color])).toEqual([
      ["Priya Raman", docPresenceColorOf("priya")],
      ["Someone", docPresenceColorOf("jonah")],
    ]);
    // A cursor that left (no cells) is forgotten; a prose cursor never kept.
    store.set(remote("c-jonah", "jonah", "Jonah"));
    store.set({ ...remote("c-text", "alex", "Alex"), anchor: "AQID", head: "AQID" });
    expect(store.get().map((each) => each.connectionId)).toEqual(["c-priya"]);
    store.prune([]);
    expect(store.get()).toEqual([]);
    expect(heard).toHaveBeenCalledTimes(4);
    store.clear();
    expect(heard).toHaveBeenCalledTimes(4);
  });

  it("names who is on each sheet once, and frames the cells a selection covers", () => {
    const store = createCellsCursorStore();
    store.set(remote("c1", "priya", "Priya", cells("s-model")));
    store.set(remote("c2", "priya", "Priya", cells("s-model", { startRow: 9, endRow: 9 })));
    store.set(
      remote(
        "c3",
        "jonah",
        "Jonah",
        cells("s-model", { startRow: 9, startCol: 3, endRow: 9, endCol: 3, editing: "1.65" }),
      ),
    );
    const all = store.get();
    expect(
      [...peopleBySheet(all).entries()].map(([id, people]) => [id, people.map((p) => p.name)]),
    ).toEqual([["s-model", ["Priya", "Jonah"]]]);

    const [priya] = all;
    const topRight = cellPresenceOf([priya!], 2, 3)[0];
    expect(topRight).toMatchObject({ top: true, right: true, bottom: false, left: false });
    expect(topRight?.tag).toBe(true);
    expect(cellPresenceOf([priya!], 3, 2)[0]).toMatchObject({ left: true, tag: false });
    expect(cellPresenceOf([priya!], 5, 2)).toEqual([]);
    const typing = cellPresenceOf(all, 9, 3).find((mark) => mark.typing !== null);
    expect(typing).toMatchObject({ typing: "1.65", tag: true });
    expect(columnPresenceOf(all, 3)?.userId).toBe("priya");
    expect(columnPresenceOf(all, 7)).toBeUndefined();
  });
});

describe("this window's place", () => {
  const selection = { startRow: 2, startCol: 2, endRow: 4, endCol: 3 };

  it("is the cell typed in with what was typed, or else the selection", () => {
    expect(sheetPlaceOf({ sheetId: "s", selection, editing: null })).toEqual(cells("s"));
    const long = "x".repeat(800);
    expect(
      sheetPlaceOf({ sheetId: "s", selection, editing: { row: 9, col: 3, draft: long } }),
    ).toEqual({
      sheetId: "s",
      startRow: 9,
      startCol: 3,
      endRow: 9,
      endCol: 3,
      editing: "x".repeat(500),
    });
  });

  it("goes at most once a tick: the first and the last of a burst, never twice the same", () => {
    vi.useFakeTimers();
    const sent: Array<DocCellsCursor | null> = [];
    const sender = makeCellsCursorSender((place) => sent.push(place));
    sender.place(cells("s", { editing: "1" }));
    sender.place(cells("s", { editing: "1." }));
    sender.place(cells("s", { editing: "1.6" }));
    expect(sent.map((place) => place?.editing)).toEqual(["1"]);
    vi.advanceTimersByTime(cellsCursorSendMs);
    expect(sent.map((place) => place?.editing)).toEqual(["1", "1.6"]);
    sender.place(cells("s", { editing: "1.6" }));
    vi.advanceTimersByTime(cellsCursorSendMs);
    expect(sent).toHaveLength(2);
    sender.place(null);
    sender.dispose();
    expect(sent.at(-1)).toBeNull();
  });
});

describe("the toolbar's decimal places", () => {
  it("takes one place off or adds one, in every section, from two for a plain cell", () => {
    expect(shiftDecimalPlaces(undefined, 1)).toBe("0.000");
    expect(shiftDecimalPlaces(null, -1)).toBe("0.0");
    expect(shiftDecimalPlaces("$#,##0.00", -1)).toBe("$#,##0.0");
    expect(shiftDecimalPlaces("$#,##0.0", -1)).toBe("$#,##0");
    expect(shiftDecimalPlaces("$#,##0", -1)).toBe("$#,##0");
    expect(shiftDecimalPlaces("#,##0", 1)).toBe("#,##0.0");
    expect(shiftDecimalPlaces("0.0%", 1)).toBe("0.00%");
    expect(shiftDecimalPlaces("#,##0.00;(#,##0.00)", 1)).toBe("#,##0.000;(#,##0.000)");
    expect(shiftDecimalPlaces("0.00E+00", 1)).toBe("0.00E+00");
    expect(shiftDecimalPlaces("@", 1)).toBe("@");
    expect(shiftDecimalPlaces("0.0000000000", 1)).toBe("0.0000000000");
  });
});
