import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  boardCursorWithoutEdits,
  type DocBoardCursor,
  docMaxCursorBoardItems,
  docMaxCursorStrokePoints,
  isDocBoardCursor,
  decodeDocSyncFrame,
  docCursorHasPlace,
  docMaxCursorCellIndex,
  docMaxCursorEditingLength,
  docMaxCursorSlideObjects,
  docMaxCursorTextOffset,
  type DocSlidesCursor,
  type DocSyncFrame,
  isDocSlidesCursor,
  docSyncCloseCodes,
  encodeDocSyncFrame,
} from "../src/docSyncProtocol.ts";

const bytes = (...values: ReadonlyArray<number>) => new Uint8Array(values);

const json = (kind: number, value: unknown) =>
  new Uint8Array([kind, ...new TextEncoder().encode(JSON.stringify(value))]);

const roundTrip = (frame: DocSyncFrame) => decodeDocSyncFrame(encodeDocSyncFrame(frame));

/** The modules `name` in `src` imports. */
const importsOf = (name: string) => {
  const source = readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");
  return [...source.matchAll(/from "([^"]+)"/g)].map((match) => match[1]);
};

describe("doc sync frames", () => {
  it("round-trip every kind", () => {
    const frames: ReadonlyArray<DocSyncFrame> = [
      { kind: "SyncStep1", stateVector: bytes(0) },
      { kind: "SyncStep1", stateVector: bytes(1, 200, 3, 4) },
      { kind: "SyncStep2", update: bytes(0, 0) },
      { kind: "Update", clientSeq: 0, update: bytes(5, 6, 7) },
      { kind: "Update", clientSeq: 4_294_967_295, update: bytes(9) },
      { kind: "Hello", protocolVersion: 1, role: "edit", formatVersion: 1, maxDocBytes: 1_500_000 },
      { kind: "Hello", protocolVersion: 1, role: "view", formatVersion: 2, maxDocBytes: 10 },
      { kind: "Error", code: "read_only", message: "No." },
      { kind: "Error", code: "doc_too_large", message: "Too big.", clientSeq: 12 },
      { kind: "Error", code: "invalid_frame", message: "Huh." },
      { kind: "Ack", clientSeq: 1 },
      { kind: "Ack", clientSeq: 0 },
      { kind: "Presence", people: [], cursorConnections: [] },
      {
        kind: "Presence",
        people: [
          { userId: "u1", name: "Priya" },
          { userId: "u2", name: "" },
        ],
        cursorConnections: ["c1", "c2"],
      },
      { kind: "Cursor", anchor: "AQID", head: "AQIDBA==" },
      { kind: "Cursor", anchor: null, head: null },
      {
        kind: "RemoteCursor",
        connectionId: "c1",
        userId: "u1",
        name: "Priya",
        anchor: "AQID",
        head: "AQID",
      },
      {
        kind: "RemoteCursor",
        connectionId: "c1",
        userId: "u1",
        name: "",
        anchor: null,
        head: null,
      },
    ];
    for (const frame of frames) {
      expect(roundTrip(frame)).toEqual(frame);
    }
  });

  it("lay out the binary frames byte for byte", () => {
    expect(encodeDocSyncFrame({ kind: "SyncStep1", stateVector: bytes(7, 8) })).toEqual(
      bytes(0x01, 7, 8),
    );
    expect(encodeDocSyncFrame({ kind: "SyncStep2", update: bytes(0, 0) })).toEqual(
      bytes(0x02, 0, 0),
    );
    expect(encodeDocSyncFrame({ kind: "Update", clientSeq: 258, update: bytes(9) })).toEqual(
      bytes(0x03, 0, 0, 1, 2, 9),
    );
    expect(encodeDocSyncFrame({ kind: "Ack", clientSeq: 0x01020304 })).toEqual(
      bytes(0x06, 1, 2, 3, 4),
    );
  });

  it("copy payloads rather than viewing the received bytes", () => {
    const received = bytes(0x02, 1, 2, 3);
    const frame = decodeDocSyncFrame(received);
    received[1] = 99;
    expect(frame).toEqual({ kind: "SyncStep2", update: bytes(1, 2, 3) });
  });

  it("refuse a clientSeq out of range when encoding", () => {
    expect(() => encodeDocSyncFrame({ kind: "Ack", clientSeq: -1 })).toThrow(RangeError);
    expect(() =>
      encodeDocSyncFrame({ kind: "Update", clientSeq: 2 ** 32, update: bytes(1) }),
    ).toThrow(RangeError);
    expect(() => encodeDocSyncFrame({ kind: "Ack", clientSeq: 1.5 })).toThrow(RangeError);
  });

  it("read truncated, unknown and malformed frames as null", () => {
    const invalid: ReadonlyArray<Uint8Array> = [
      bytes(),
      bytes(0x00),
      bytes(0x0a, 1),
      bytes(0x07, 1),
      bytes(0xff, 1, 2),
      bytes(0x01),
      bytes(0x02),
      bytes(0x03, 0, 0, 0, 1),
      bytes(0x03, 0, 0),
      bytes(0x06, 0, 0, 1),
      bytes(0x06, 0, 0, 0, 1, 2),
      bytes(0x04),
      bytes(0x04, 0xff, 0xfe),
      json(0x04, []),
      json(0x04, null),
      json(0x04, { protocolVersion: 1, role: "owner", formatVersion: 1, maxDocBytes: 1 }),
      json(0x04, { protocolVersion: -1, role: "edit", formatVersion: 1, maxDocBytes: 1 }),
      json(0x04, { protocolVersion: 1, role: "edit", formatVersion: 1.5, maxDocBytes: 1 }),
      json(0x04, { protocolVersion: 1, role: "edit", formatVersion: 1 }),
      json(0x05, { code: "nope", message: "x" }),
      json(0x05, { code: "read_only" }),
      json(0x05, { code: "read_only", message: "x", clientSeq: -1 }),
      json(0x05, { code: "read_only", message: "x", clientSeq: "1" }),
      bytes(0x05, ...new TextEncoder().encode("{not json")),
      json(0x07, {}),
      json(0x07, { people: [] }),
      json(0x07, { people: "Priya", cursorConnections: [] }),
      json(0x07, { people: [{ userId: "", name: "Priya" }], cursorConnections: [] }),
      json(0x07, { people: [{ userId: "u1" }], cursorConnections: [] }),
      json(0x07, { people: [{ userId: "u1", name: 7 }], cursorConnections: [] }),
      json(0x07, { people: [null], cursorConnections: [] }),
      json(0x07, { people: [{ userId: "u1", name: "x".repeat(201) }], cursorConnections: [] }),
      json(0x07, {
        people: Array.from({ length: 201 }, (_, i) => ({ userId: `u${i}`, name: "" })),
        cursorConnections: [],
      }),
      json(0x07, { people: [], cursorConnections: "c1" }),
      json(0x07, { people: [], cursorConnections: [""] }),
      json(0x07, { people: [], cursorConnections: [7] }),
      json(0x07, { people: [], cursorConnections: ["x".repeat(201)] }),
      json(0x07, {
        people: [],
        cursorConnections: Array.from({ length: 201 }, (_, i) => `c${i}`),
      }),
      json(0x08, { anchor: "AQID" }),
      json(0x08, { anchor: "not base64!", head: null }),
      json(0x08, { anchor: 1, head: null }),
      json(0x08, { anchor: "A".repeat(1025), head: null }),
      json(0x09, { connectionId: "c1", userId: "u1", name: "P", anchor: null }),
      json(0x09, { connectionId: "", userId: "u1", name: "P", anchor: null, head: null }),
      json(0x09, { userId: "u1", name: "P", anchor: null, head: null }),
    ];
    for (const frame of invalid) {
      expect(decodeDocSyncFrame(frame)).toBeNull();
    }
  });

  it("never throw on random bytes", () => {
    let seed = 42;
    const next = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed;
    };
    for (let round = 0; round < 300; round += 1) {
      const frame = new Uint8Array(next() % 40);
      for (let index = 0; index < frame.length; index += 1) {
        frame[index] = next() % 256;
      }
      if (frame.length > 0 && round % 3 === 0) {
        frame[0] = (next() % 9) + 1;
      }
      expect(() => decodeDocSyncFrame(frame)).not.toThrow();
    }
  });

  it("never throw on random JSON presence bodies", () => {
    let seed = 7;
    const next = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed;
    };
    const values: ReadonlyArray<unknown> = [
      null,
      1,
      "",
      "AQID",
      "x y",
      [],
      {},
      true,
      "A".repeat(2000),
    ];
    const pick = () => values[next() % values.length];
    for (let round = 0; round < 200; round += 1) {
      const kind = 7 + (next() % 3);
      const body = {
        people: [{ userId: pick(), name: pick() }],
        cursorConnections: [pick()],
        anchor: pick(),
        head: pick(),
        connectionId: pick(),
        userId: pick(),
        name: pick(),
      };
      expect(() => decodeDocSyncFrame(json(kind, body))).not.toThrow();
    }
  });

  it("keep only the expected presence fields when encoding", () => {
    const person = { userId: "u1", name: "Priya", email: "secret" };
    const decoded = roundTrip({ kind: "Presence", people: [person], cursorConnections: ["c1"] });
    expect(decoded).toEqual({
      kind: "Presence",
      people: [{ userId: "u1", name: "Priya" }],
      cursorConnections: ["c1"],
    });
  });

  it("keep their close codes in the application range", () => {
    for (const code of Object.values(docSyncCloseCodes)) {
      expect(code).toBeGreaterThanOrEqual(4000);
      expect(code).toBeLessThanOrEqual(4999);
    }
  });

  it("are readable without Effect", () => {
    expect(importsOf("docSyncProtocol.ts")).toEqual(["./docRules.ts", "./whiteboard.ts"]);
    expect(importsOf("whiteboard.ts")).toEqual(["./uuids.ts"]);
    expect(importsOf("uuids.ts")).toEqual([]);
  });
});

describe("a workbook's cells in a cursor", () => {
  const cells = {
    sheetId: "s-model",
    startRow: 2,
    startCol: 2,
    endRow: 4,
    endCol: 3,
    editing: null,
  } as const;

  it("round-trip beside a prose cursor, and stay out of one without them", () => {
    const frames: ReadonlyArray<DocSyncFrame> = [
      { kind: "Cursor", anchor: null, head: null, cells },
      { kind: "Cursor", anchor: null, head: null, cells: { ...cells, editing: "1.65" } },
      {
        kind: "RemoteCursor",
        connectionId: "c1",
        userId: "u1",
        name: "Jonah",
        anchor: null,
        head: null,
        cells: { ...cells, editing: "=SUM(B2:B4)" },
      },
    ];
    for (const each of frames) {
      expect(roundTrip(each)).toEqual(each);
    }
    const prose = roundTrip({ kind: "Cursor", anchor: "AQID", head: "AQID" });
    expect(prose).not.toHaveProperty("cells");
  });

  it("refuse cells that are not exactly a range on a sheet", () => {
    const bad: ReadonlyArray<unknown> = [
      { ...cells, startRow: 5 },
      { ...cells, startCol: 0 },
      { ...cells, endCol: 1.5 },
      { ...cells, endRow: docMaxCursorCellIndex + 1 },
      { ...cells, sheetId: "" },
      { ...cells, editing: "x".repeat(docMaxCursorEditingLength + 1) },
      { ...cells, editing: 3 },
      { ...cells, editing: undefined },
      "B2",
      null,
    ];
    for (const value of bad) {
      expect(decodeDocSyncFrame(json(0x08, { anchor: null, head: null, cells: value }))).toBeNull();
    }
  });

  it("say whether a cursor shows anywhere", () => {
    expect(docCursorHasPlace({ anchor: null, head: null })).toBe(false);
    expect(docCursorHasPlace({ anchor: "AQID", head: "AQID" })).toBe(true);
    expect(docCursorHasPlace({ anchor: null, head: null, cells })).toBe(true);
  });
});

describe("a deck's slide in a cursor", () => {
  const onSlide = { slideId: "slide-revenue", objectIds: [], text: null } as const;
  const selecting = { ...onSlide, objectIds: ["el-chart", "el-title"] } as const;
  const typing = {
    slideId: "slide-revenue",
    objectIds: ["el-side"],
    text: { objectId: "el-side", anchor: 24, head: 31 },
  } as const;

  it("round-trip a slide alone, with selected objects, and with a caret or range", () => {
    const frames: ReadonlyArray<DocSyncFrame> = [
      { kind: "Cursor", anchor: null, head: null, slides: onSlide },
      { kind: "Cursor", anchor: null, head: null, slides: selecting },
      { kind: "Cursor", anchor: null, head: null, slides: typing },
      {
        kind: "Cursor",
        anchor: null,
        head: null,
        slides: { ...typing, text: { objectId: "el-side", anchor: 7, head: 7 } },
      },
      {
        kind: "RemoteCursor",
        connectionId: "c1",
        userId: "u1",
        name: "Jonah",
        anchor: null,
        head: null,
        slides: typing,
      },
    ];
    for (const each of frames) {
      expect(roundTrip(each)).toEqual(each);
    }
    const prose = roundTrip({ kind: "Cursor", anchor: "AQID", head: "AQID" });
    expect(prose).not.toHaveProperty("slides");
  });

  it("refuse a slide place that is not exactly one, or past its bounds", () => {
    const tooMany = Array.from({ length: docMaxCursorSlideObjects + 1 }, (_, i) => `el-${i}`);
    const bad: ReadonlyArray<unknown> = [
      { ...onSlide, slideId: "" },
      { ...onSlide, slideId: "s".repeat(201) },
      { ...onSlide, objectIds: tooMany },
      { ...onSlide, objectIds: ["el-a", ""] },
      { ...onSlide, objectIds: "el-a" },
      { ...onSlide, text: undefined },
      { ...typing, text: { ...typing.text, anchor: -1 } },
      { ...typing, text: { ...typing.text, head: 2.5 } },
      { ...typing, text: { ...typing.text, head: docMaxCursorTextOffset + 1 } },
      { ...typing, text: { ...typing.text, objectId: "" } },
      { ...typing, text: "el-side" },
      { slideId: "slide-revenue" },
      "slide-revenue",
      null,
    ];
    for (const value of bad) {
      expect(isDocSlidesCursor(value)).toBe(false);
      expect(
        decodeDocSyncFrame(json(0x08, { anchor: null, head: null, slides: value })),
      ).toBeNull();
      expect(
        decodeDocSyncFrame(
          json(0x09, {
            connectionId: "c1",
            userId: "u1",
            name: "Jonah",
            anchor: null,
            head: null,
            slides: value,
          }),
        ),
      ).toBeNull();
    }
    const most = { ...onSlide, objectIds: tooMany.slice(1) };
    expect(isDocSlidesCursor(most)).toBe(true);
  });

  it("keep only the known fields of a slide place when encoding", () => {
    const extraText: DocSlidesCursor["text"] & { readonly note: string } = {
      ...typing.text,
      note: "secret",
    };
    const extra: DocSlidesCursor & { readonly note: string } = {
      ...typing,
      note: "secret",
      text: extraText,
    };
    const encoded = new TextDecoder().decode(
      encodeDocSyncFrame({ kind: "Cursor", anchor: null, head: null, slides: extra }).slice(1),
    );
    expect(encoded).not.toContain("secret");
  });

  it("are ignored by a reader that does not know them, as an older app's", () => {
    // An older reader picks the fields it knows; this one ignores a place it does not know.
    const later = decodeDocSyncFrame(
      json(0x09, {
        connectionId: "c1",
        userId: "u1",
        name: "Jonah",
        anchor: null,
        head: null,
        canvas: { frameId: "f-1" },
      }),
    );
    expect(later).toEqual({
      kind: "RemoteCursor",
      connectionId: "c1",
      userId: "u1",
      name: "Jonah",
      anchor: null,
      head: null,
    });
    expect(later !== null && later.kind === "RemoteCursor" && docCursorHasPlace(later)).toBe(false);
  });

  it("say a slide is a place a cursor shows", () => {
    expect(docCursorHasPlace({ anchor: null, head: null, slides: onSlide })).toBe(true);
  });
});

describe("places on a whiteboard", () => {
  const idle: DocBoardCursor = { pointer: null, itemIds: [], drag: null, stroke: null };
  const dragging: DocBoardCursor = {
    pointer: { x: 12.25, y: -40 },
    itemIds: ["a1", "b2"],
    drag: { dx: -3.5, dy: 0 },
    stroke: null,
  };
  const drawing: DocBoardCursor = {
    ...idle,
    stroke: { points: [0, 0, 10.5, 4], color: "ink", width: 5 },
  };
  const whole = { anchor: null, head: null } as const;
  const from = { connectionId: "c1", userId: "u1", name: "Jonah" } as const;

  it("round-trip a pointer, a drag and a stroke, both ways", () => {
    for (const board of [idle, dragging, drawing]) {
      for (const each of [
        { kind: "Cursor", ...whole, board },
        { kind: "RemoteCursor", ...from, ...whole, board },
      ] satisfies ReadonlyArray<DocSyncFrame>) {
        expect(roundTrip(each)).toEqual(each);
      }
      expect(docCursorHasPlace({ ...whole, board })).toBe(true);
    }
    expect(roundTrip({ kind: "Cursor", anchor: "AQID", head: "AQID" })).not.toHaveProperty("board");
  });

  it("refuse one that is not exactly one, or past its bounds", () => {
    const ids = Array.from({ length: docMaxCursorBoardItems + 1 }, (_, index) => `i${index}`);
    const stroke = { points: [0, 0], color: "ink", width: 5 };
    const points = Array.from({ length: docMaxCursorStrokePoints * 2 + 2 }, () => 0);
    const bad: ReadonlyArray<unknown> = [
      null,
      "board",
      {},
      { ...idle, pointer: undefined },
      { ...idle, pointer: { x: 1 } },
      { ...idle, pointer: { x: "1", y: 2 } },
      { ...idle, pointer: { x: 1e7, y: 0 } },
      { ...idle, itemIds: ids },
      { ...idle, itemIds: ["a/b"] },
      { ...idle, itemIds: ["__proto__"] },
      { ...idle, itemIds: "a1" },
      { ...idle, drag: { dx: 1 } },
      { ...idle, drag: { dx: 1e9, dy: 0 } },
      { ...idle, stroke: { ...stroke, points: [] } },
      { ...idle, stroke: { ...stroke, points: [0] } },
      { ...idle, stroke: { ...stroke, points } },
      { ...idle, stroke: { ...stroke, points: [0, null] } },
      { ...idle, stroke: { ...stroke, color: "url(https://a.example)" } },
      { ...idle, stroke: { ...stroke, width: 0 } },
      { ...idle, stroke: { ...stroke, width: 1e4 } },
    ];
    for (const board of bad) {
      expect(isDocBoardCursor(board)).toBe(false);
      expect(decodeDocSyncFrame(json(0x08, { ...whole, board }))).toBeNull();
      expect(decodeDocSyncFrame(json(0x09, { ...from, ...whole, board }))).toBeNull();
    }
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(isDocBoardCursor({ ...idle, pointer: { x: value, y: 0 } })).toBe(false);
      expect(isDocBoardCursor({ ...idle, drag: { dx: value, dy: 0 } })).toBe(false);
      expect(isDocBoardCursor({ ...idle, stroke: { ...stroke, points: [value, 0] } })).toBe(false);
    }
    expect(isDocBoardCursor({ ...idle, itemIds: ids.slice(1) })).toBe(true);
    expect(isDocBoardCursor({ ...idle, stroke: { ...stroke, points: points.slice(2) } })).toBe(
      true,
    );
  });

  it("carry quarter units, and only the known fields", () => {
    const extra = { ...drawing, note: "secret" };
    const encoded = encodeDocSyncFrame({
      kind: "Cursor",
      ...whole,
      board: { ...extra, pointer: { x: 1 / 3, y: 2.9 } },
    });
    expect(new TextDecoder().decode(encoded)).not.toContain("secret");
    expect(decodeDocSyncFrame(encoded)).toMatchObject({ board: { pointer: { x: 0.25, y: 3 } } });
  });

  it("lose the drag and the stroke for someone who may not edit", () => {
    expect(boardCursorWithoutEdits(dragging)).toEqual({ ...dragging, drag: null });
    expect(boardCursorWithoutEdits(drawing)).toEqual(idle);
    expect(boardCursorWithoutEdits(idle)).toBe(idle);
  });
});
