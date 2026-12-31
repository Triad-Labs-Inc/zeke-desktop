import { defaultStudioSlideTheme } from "@zeke/shared/studioSlides";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { contentMark } from "../src/contentMark.ts";
import { deckToYjsUpdate } from "../src/deckYjs.ts";
import {
  readSpaceDocPage,
  readSpaceSheetsPage,
  readSpaceSlidesPage,
  readSpaceWhiteboardPage,
} from "../src/spaceReading.ts";
import {
  maxSheetRangesRead,
  plainId,
  readSheetVersions,
  readVersionedOps,
  versionedId,
} from "../src/spaceVersions.ts";
import { applySpaceDeckOps } from "../src/spaceDeckAgents.ts";
import { applySpaceWorkbookOps } from "../src/spaceWorkbookAgents.ts";
import { applySpaceBoardOps } from "../src/studioBoardAgents.ts";
import { applyStudioDocOps, readDocBlockMarks } from "../src/studioDocAgents.ts";
import { emptyStudioBoardBody, studioBoardToYDoc } from "../src/whiteboardFile.ts";
import { workbookToYjsUpdate } from "../src/workbookYjs.ts";
import { docOf, markdownOf, picture, words } from "./studioDocFixtures.ts";

const idsIn = (data: unknown): ReadonlyArray<string> =>
  [...JSON.stringify(data).matchAll(/"id":"([^"]+)"/gu)].map(([, id = ""]) => id);

const box = (x: number, width: number) => [x, 0, width, width] as const;
const tidy = (frame: string) => ({ op: "tidy", frame, gap: 200 });
const docBlock = (id: string | undefined) => `zeke:${id}`;
const old = (id: string) => `${plainId(id)}~0`;
const change = (id: string) => ({ op: "replace_blocks", blocks: [id], markdown: "New" });
const asBlock = (row: unknown) => ({
  id: String(Reflect.get(Object(row), "id")),
  markdown: String(Reflect.get(Object(row), "markdown")),
});
const marksOf = (seen: ReadonlyArray<{ readonly id: string; readonly mark: string }>) =>
  new Map(seen.map(({ id, mark }) => [id, mark]));

describe("The version an ID says", () => {
  it("is of what the part holds, and is taken off again", () => {
    const id = versionedId("b1", contentMark("One"));
    expect(id).toMatch(/^b1~[0-9a-z]{1,7}$/u);
    expect(versionedId("b1", contentMark("Two"))).not.toBe(id);
    expect(versionedId("b1", null)).toBe("b1");
    expect([plainId(id), plainId(` ${id} `), plainId("b1"), plainId("not~an~id")]).toEqual([
      "b1",
      "b1",
      "b1",
      "not~an~id",
    ]);
  });

  it("stands for the part's mark now, and for none once it changed", () => {
    const state = docOf([words("One"), words("Two")]);
    const ids = idsIn(readSpaceDocPage(state, { isVersioned: true }).data);
    const [one = "", two = ""] = ids;
    const plain = ids.map(plainId);
    expect(readSpaceDocPage(state, { blocks: ids }).data).toMatchObject({
      blocks: plain.map((id) => ({ id })),
    });
    const marks = readDocBlockMarks(state, plain);
    const { ops, seen } = readVersionedOps(
      "doc",
      state,
      [
        { op: "replace_blocks", blocks: [one], markdown: `Text ${two}` },
        { op: "insert_blocks", after: plain[1], markdown: "More" },
      ],
      [`${plain[1]}~0`, "gone~1"],
    );
    expect(ops).toEqual([
      // Words that look like an ID stay as they are.
      { op: "replace_blocks", blocks: [plain[0]], markdown: `Text ${two}` },
      { op: "insert_blocks", after: plain[1], markdown: "More" },
    ]);
    expect(seen).toEqual([
      { id: plain[0], mark: marks.get(plain[0] ?? "") },
      { id: plain[1], mark: "changed" },
      { id: "gone", mark: "changed" },
    ]);
  });

  it("goes by the IDs operations name, and not by what their Markdown says of them", () => {
    const state = docOf([words("One"), picture("map"), words("Two")]);
    const [one = "", map = ""] = idsIn(readSpaceDocPage(state, { isVersioned: true }).data);
    const code = (id: string) => ({
      op: "insert_blocks",
      after: null,
      markdown: `\`\`\`\n(${docBlock(id)})\n\`\`\``,
    });
    const isRead = (...ops: ReadonlyArray<Readonly<Record<string, unknown>>>) =>
      readVersionedOps("doc", state, ops).seen.map(({ mark }) => mark !== "changed");
    expect(isRead(change(one), code(old(one)))).toEqual([true]);
    expect(isRead(change(old(one)), code(one))).toEqual([false]);
    // A line that moves a picture, and the same picture as it was once in code.
    const move = {
      op: "insert_blocks",
      after: null,
      markdown: `![Picture: map](${docBlock(map)})`,
    };
    expect(isRead(move, code(old(map)))).toEqual([true]);
    expect(isRead(code(old(map)))).toEqual([false]);
  });

  it("counts as nothing read when an ID has none", () => {
    const state = docOf([words("One")]);
    const [id = ""] = idsIn(readSpaceDocPage(state, {}).data);
    expect(id).not.toContain("~");
    const asked = [{ op: "delete_blocks", blocks: [id] }];
    expect(readVersionedOps("doc", state, asked)).toEqual({ ops: asked, seen: [] });
  });

  it("is in the line that stands for a picture too, which moves the picture when copied", () => {
    const state = docOf([words("One"), picture("map"), words("Two")]);
    const blocks = readSpaceDocPage(state, { isVersioned: true }).data["blocks"];
    const [one, map] = Array.isArray(blocks) ? blocks.map(asBlock) : [];
    const line = map?.markdown ?? "";
    expect(line).toBe(`![Picture: map](zeke:${map?.id})`);
    expect(map?.id).toContain("~");
    const move = (markdown: string, on = state) => {
      const { ops, seen } = readVersionedOps("doc", on, [
        { op: "insert_blocks", after: null, markdown },
      ]);
      const read = { title: null, blocks: new Map(seen.map(({ id, mark }) => [id, mark])) };
      return applyStudioDocOps(on, ops, read, { isInSpace: true, isVersioned: true });
    };
    const moved = move(line);
    const now = moved.ok ? markdownOf(moved.doc) : [];
    expect(now).toEqual([
      expect.stringMatching(/^!\[Picture: map\]\(zeke:[^~]+\)$/u),
      "One",
      "Two",
    ]);
    // Without its version, or with one it does not have now.
    for (const bare of [line.replace(/~\w+/u, ""), line.replace(/~\w+/u, "~0")]) {
      expect(move(bare)).toMatchObject({ ok: false, problems: [{ code: "version_conflict" }] });
    }
    // The same words in code or in a link are only words.
    const code = `\`\`\`\n${line}\n\`\`\`\n\nSee \`](${docBlock(map?.id)})\``;
    const written = move(code);
    expect(written.ok && markdownOf(written.doc).slice(0, 2).join("\n\n")).toBe(code);
    expect(move(`See [it](${docBlock(one?.id)})`)).toMatchObject({
      ok: false,
      problems: [{ code: "invalid_payload" }],
    });
  });

  it("is on slides and what is on them, and on a whiteboard's items", () => {
    const element = {
      id: "s-text",
      kind: "text" as const,
      x: 0,
      y: 0,
      width: 400,
      height: 80,
      paragraphs: [{ runs: [{ text: "Words" }] }],
    };
    const update = deckToYjsUpdate({
      schemaVersion: 2,
      width: 1280,
      height: 720,
      theme: defaultStudioSlideTheme,
      slides: [{ id: "s", title: "One", elements: [element] }],
    });
    const [slide = "", text = ""] = idsIn(readSpaceSlidesPage(update, { isVersioned: true }).data);
    expect([plainId(slide), plainId(text)]).toEqual(["s", "s-text"]);
    const deck = { title: "Deck", update };
    const deleting = readVersionedOps("slides", deck, [{ op: "delete_slide", slide }], [text]);
    expect(deleting.ops).toEqual([{ op: "delete_slide", slide: "s" }]);
    expect(deleting.seen.map(({ id, mark }) => [id, mark === "changed"])).toEqual([
      ["s", false],
      ["s-text", false],
    ]);
    // A slide goes only with all that is on it read.
    const problemOf = (alsoRead: ReadonlyArray<string>) => {
      const read = readVersionedOps(
        "slides",
        deck,
        [
          { op: "add_slide", id: "last" },
          { op: "delete_slide", slide },
        ],
        alsoRead,
      );
      const parts = new Map(read.seen.map(({ id, mark }) => [id, mark]));
      const answer = applySpaceDeckOps(deck, { slideOps: read.ops }, { title: null, parts });
      return answer.ok ? null : answer.problems[0]?.code;
    };
    expect([problemOf([text]), problemOf([]), problemOf(["s-text~0"])]).toEqual([
      null,
      "version_conflict",
      "version_conflict",
    ]);
    // An ID the agent makes up is its own, and what it writes is no ID.
    const adding = [{ op: "add_slide", id: "mine~1", title: slide }];
    expect(readVersionedOps("slides", deck, adding).ops).toEqual(adding);

    const board = Y.encodeStateAsUpdate(
      studioBoardToYDoc({
        ...emptyStudioBoardBody,
        items: [
          {
            id: "note",
            type: "sticky" as const,
            order: "a1",
            box: [0, 0, 148, 148] as const,
            color: "yellow" as const,
            text: "Words",
          },
        ],
      }),
    );
    const state = { title: "Board", update: board };
    const { text: lines } = readSpaceWhiteboardPage(state, { isVersioned: true }).data;
    const [note = ""] = /note~\w+/u.exec(String(lines)) ?? [];
    const moving = readVersionedOps("whiteboard", state, [
      { op: "move", items: [note], to: [10, 10] },
      { op: "add_arrow", from: note, to: [5, 5] },
    ]);
    expect(moving.ops).toEqual([
      { op: "move", items: ["note"], to: [10, 10] },
      { op: "add_arrow", from: "note", to: [5, 5] },
    ]);
    expect(moving.seen).toHaveLength(1);
    expect(moving.seen[0]?.mark).not.toBe("changed");
  });

  it("is asked for of the slide that moves and of the one it goes after", () => {
    const slides = ["one", "two", "three"].map((id) => ({ id, title: id, elements: [] }));
    const update = deckToYjsUpdate({
      schemaVersion: 2,
      width: 1280,
      height: 720,
      theme: defaultStudioSlideTheme,
      slides,
    });
    const deck = { title: "Deck", update };
    const [one = "", two = "", three = ""] = idsIn(
      readSpaceSlidesPage(update, { isVersioned: true }).data,
    );
    const move = (slide: string, after: string | null, isVersioned = true) => {
      const { ops, seen } = readVersionedOps("slides", deck, [{ op: "move_slide", slide, after }]);
      const read = { title: null, parts: marksOf(seen), isVersioned };
      const answer = applySpaceDeckOps(deck, { slideOps: ops }, read);
      return answer.ok ? "done" : answer.problems[0]?.code;
    };
    expect([move(three, null), move(one, two)]).toEqual(["done", "done"]);
    for (const [slide, after] of [
      ["three", null],
      ["three~0", null],
      [one, "two"],
      [one, "two~0"],
    ] as const) {
      expect(move(slide, after)).toBe("version_conflict");
    }
    // Studio's agents move a slide they only know of.
    expect(move("three", null, false)).toBe("done");
    // One the same call adds has no version.
    const adding = readVersionedOps("slides", deck, [
      { op: "add_slide", id: "new" },
      { op: "move_slide", slide: "new", after: one },
    ]);
    expect(
      applySpaceDeckOps(
        deck,
        { slideOps: adding.ops },
        { title: null, parts: marksOf(adding.seen), isVersioned: true },
      ).ok,
    ).toBe(true);
  });

  it("is asked for of a frame that takes something in or grows for it", () => {
    const sticky = (id: string, x: number) => ({
      id,
      type: "sticky" as const,
      order: `b${id}`,
      box: box(x, 148),
      color: "yellow" as const,
      text: id,
    });
    const update = Y.encodeStateAsUpdate(
      studioBoardToYDoc({
        ...emptyStudioBoardBody,
        items: [
          { id: "big", type: "frame", order: "a1", box: box(0, 900), color: "white", text: "" },
          sticky("in", 700),
          sticky("near", 760),
          {
            id: "small",
            type: "frame",
            order: "a2",
            box: box(2_000, 160),
            color: "white",
            text: "",
          },
          sticky("out", 5_000),
          {
            id: "wide",
            type: "frame",
            order: "a3",
            box: box(9_000, 3_000),
            color: "white",
            text: "",
          },
          { ...sticky("left", 9_100), box: [9_100, 100, 148, 148] },
          { ...sticky("right", 9_150), box: [9_150, 100, 148, 148] },
        ],
      }),
    );
    const board = { title: "Board", update };
    const text = String(readSpaceWhiteboardPage(board, { isVersioned: true }).data["text"]);
    const named = (id: string) => new RegExp(`\\b${id}~\\w+`, "u").exec(text)?.[0] ?? "";
    const attempt = (op: Readonly<Record<string, unknown>>, isVersioned = true) => {
      const { ops, seen } = readVersionedOps(
        "whiteboard",
        board,
        [op],
        [named("near"), named("right")],
      );
      const read = { title: null, items: marksOf(seen), isVersioned };
      const answer = applySpaceBoardOps(board, { boardOps: ops }, read);
      return answer.ok ? "done" : answer.problems[0]?.code;
    };
    // The first has room for it and the second grows.
    for (const id of ["big", "small"]) {
      const put = (frame: string) => ({ op: "put_in_frame", frame, items: [named("out")] });
      expect(attempt(put(named(id)))).toBe("done");
      expect(attempt(put(`${id}~0`))).toBe("version_conflict");
      expect(attempt(put(id))).toBe("version_conflict");
      // Studio keeps what its agents read: a frame someone changed since may still grow.
      expect(attempt(put(`${id}~0`), false)).toBe("done");
    }
    expect(attempt(tidy(named("big")))).toBe("done");
    expect(attempt(tidy("big~0"))).toBe("version_conflict");
    expect(attempt(tidy("big~0"), false)).toBe("done");
    // One that need not grow still says what lies in it.
    expect(attempt(tidy(named("wide")))).toBe("done");
    expect(attempt(tidy("wide~0"))).toBe("version_conflict");
    expect(attempt(tidy("wide"))).toBe("version_conflict");
    expect(attempt(tidy("wide~0"), false)).toBe("done");
  });

  it("changes nothing of how a whiteboard is paged, and fits on every page", () => {
    const update = Y.encodeStateAsUpdate(
      studioBoardToYDoc({
        ...emptyStudioBoardBody,
        items: Array.from({ length: 1_500 }, (_, at) => ({
          id: `note${at}`,
          type: "sticky" as const,
          order: "a1",
          box: [0, at * 200, 148, 148] as const,
          color: "yellow" as const,
          text: `Words ${at}`,
        })),
      }),
    );
    const state = { title: "Board", update };
    const read = (page: number, isVersioned: boolean) =>
      readSpaceWhiteboardPage(state, { page, marks: false, isVersioned }).data;
    const last = read(2, true);
    expect(last["pages"]).toBeGreaterThan(1);
    expect(String(last["text"]).replace(/(note\d+)~\w+/gu, "$1")).toBe(read(2, false)["text"]);
    const items = String(last["text"]).match(/note\d+~\w+/gu) ?? [];
    expect(items.length).toBeGreaterThan(10);
    const { seen } = readVersionedOps("whiteboard", state, [{ op: "move", items, to: [0, 0] }]);
    expect(seen).toHaveLength(items.length);
    expect(seen.filter(({ mark }) => mark === "changed")).toEqual([]);
  });
});

const workbookOf = (
  cells: Readonly<Record<string, string>>,
  more: { readonly width?: number; readonly charts?: ReadonlyArray<string> } = {},
) => ({
  title: "Costs",
  update: workbookToYjsUpdate({
    schemaVersion: 1,
    sheets: ["one", "two"].map((sheetId, index) => ({
      sheetId,
      name: sheetId,
      index,
      ...(more.width === undefined ? {} : { columnWidths: { "1": more.width } }),
      cells: Object.fromEntries(Object.entries(cells).map(([cell, input]) => [cell, { input }])),
    })),
    charts: (more.charts ?? []).map((id) => ({
      id,
      sheetId: "one",
      title: id,
      kind: "bar" as const,
      categoriesRange: "A1:A2",
      seriesRanges: [{ id: "s", name: "Costs", range: "B1:B2" }],
    })),
  }),
});
/** A sheet with more sizes, and more cells, than a page holds. */
const bigOf = (height: number, last = "x", cellCount = 1_000, heights = 6_000) => ({
  title: "Costs",
  update: workbookToYjsUpdate({
    schemaVersion: 1,
    sheets: [
      {
        sheetId: "one",
        name: "one",
        index: 0,
        rowHeights: Object.fromEntries(
          Array.from({ length: heights }, (_, at) => [at + 1, at === 0 ? height : 20 + (at % 9)]),
        ),
        cells: Object.fromEntries(
          Array.from({ length: cellCount }, (_, at) => [
            `A${at + 1}`,
            { input: at === 999 ? last : "x".repeat(60) },
          ]),
        ),
      },
    ],
    charts: [],
  }),
});
const versionOf = (
  update: Uint8Array,
  asked: { readonly range?: string; readonly sheet?: string; readonly page?: number },
) =>
  String(
    readSpaceSheetsPage(update, { ...asked, pagesAll: true, isVersioned: true })?.data["version"],
  );
/** Every page of the first sheet. */
const readAll = (update: Uint8Array) => {
  const read = (page: number) =>
    readSpaceSheetsPage(update, { page, pagesAll: true, isVersioned: true })!.data;
  return Array.from({ length: Number(read(1)["pages"]) }, (_, at) => read(at + 1));
};
const cellsOf = (data: unknown) =>
  [...JSON.stringify(data).matchAll(/"cell":"(A\d+)"/gu)].map(([, cell = ""]) => cell);
/** A long column of words, but for the cells `gone`; one says the same as long. */
const rowsOf = (gone: ReadonlyArray<string> = [], other = "") =>
  workbookOf(
    Object.fromEntries(
      Array.from({ length: 1_500 }, (_, at) => `A${at + 1}`)
        .filter((cell) => !gone.includes(cell))
        .map((cell) => [cell, (cell === other ? "y" : "x").repeat(60)]),
    ),
  );
const set = (cell: string, sheetId = "one") => ({ op: "set_cell", sheetId, cell, input: "New" });

/** What becomes of `ops` on `now`, by the versions of what was read `before`. */
const tried = (
  now: ReturnType<typeof workbookOf>,
  ops: ReadonlyArray<Readonly<Record<string, unknown>>>,
  versions: ReadonlyArray<string>,
) => {
  const parts = readSheetVersions(now.update, ops, versions);
  if (parts === null) return "too many ranges";
  const answer = applySpaceWorkbookOps(
    now,
    { sheetOps: ops },
    { title: null, parts: new Map(parts.map(({ id, mark }) => [id, mark])) },
  );
  return answer.ok ? "done" : answer.problems[0]?.code;
};

describe("The version of a page of a workbook", () => {
  it("lets the cells it showed be written while they are as they were", () => {
    const before = workbookOf({ A1: "1", B5: "2" });
    const whole = versionOf(before.update, {});
    const some = versionOf(before.update, { range: "A1:A3" });
    expect(tried(before, [set("A1")], [whole])).toBe("done");
    expect(tried(before, [set("A2")], [some])).toBe("done");
    expect(tried(before, [set("A1")], [])).toBe("version_conflict");
    // Another sheet, and cells it did not show.
    expect(tried(before, [set("A1", "two")], [whole])).toBe("version_conflict");
    expect(tried(before, [set("B5")], [some])).toBe("version_conflict");

    const after = workbookOf({ A1: "1", B5: "someone's" });
    expect(tried(after, [set("A1")], [whole])).toBe("version_conflict");
    expect(tried(after, [set("A1")], [some])).toBe("done");
    // A cell someone emptied, and one that was blank and is not now.
    const emptied = workbookOf({ B5: "2" });
    expect(tried(emptied, [set("A1")], [some])).toBe("version_conflict");
    expect(tried(workbookOf({ A1: "1", A2: "x" }), [set("A2")], [some])).toBe("version_conflict");
  });

  it("of the cells is another only when a cell is", () => {
    const cells = { A1: "1", B5: "2" };
    const before = workbookOf(cells, { width: 90, charts: ["pie"] });
    const versions = [versionOf(before.update, {})];
    const after = workbookOf(cells, { width: 200, charts: [] });
    expect(tried(after, [set("A1")], versions)).toBe("done");
    expect(tried(after, [set("C9")], versions)).toBe("done");
    const width = [{ op: "set_column_width", sheetId: "one", column: "A", width: 50 }];
    expect(tried(before, width, versions)).toBe("done");
    expect(tried(after, width, versions)).toBe("version_conflict");
    expect(tried(after, [{ op: "delete_sheet", sheetId: "one" }], versions)).toBe(
      "version_conflict",
    );
    // A chart someone deleted is not made again by an agent that still knows it.
    const chart = [
      {
        op: "upsert_sheet_chart",
        chart: {
          id: "pie",
          sheetId: "one",
          kind: "bar",
          categoriesRange: "A1:A2",
          seriesRanges: [{ id: "s", name: "Costs", range: "B1:B2" }],
        },
      },
    ];
    expect(tried(before, chart, versions)).toBe("done");
    expect(tried(after, chart, versions)).toBe("version_conflict");
  });

  it("does not let a cell be written that someone emptied between two pages, or on the last", () => {
    const before = rowsOf();
    const read = (page: number) =>
      readSpaceSheetsPage(before.update, { page, pagesAll: true, isVersioned: true })!.data;
    const pages = Number(read(1)["pages"]);
    expect(pages).toBeGreaterThan(3);
    const all = Array.from({ length: pages }, (_, at) => read(at + 1));
    const versions = all.map(({ version }) => String(version));
    const cellsOn = all.map((data) =>
      [...JSON.stringify(data["cells"]).matchAll(/"cell":"(A\d+)"/gu)].map(([, cell = ""]) => cell),
    );
    const edges = cellsOn.flatMap((cells) => [cells[0] ?? "", cells.at(-1) ?? ""]);
    for (const edge of edges) {
      expect(tried(rowsOf([edge]), [set(edge)], versions)).toBe("version_conflict");
    }
    // The page it was on may be there no more.
    const last = cellsOn.at(-1) ?? [];
    const [some = ""] = last;
    expect(tried(rowsOf(last), [set(some)], versions)).toBe("version_conflict");
    expect(tried(rowsOf(last), [set(some)], versions.slice(-1))).toBe("version_conflict");
    // What was blank before still is: beside the pages' edges, and below the last cell.
    for (const blank of [...edges.map((edge) => edge.replace("A", "B")), "A1501", "C9000"]) {
      expect(tried(before, [set(blank)], versions)).toBe("done");
    }
    expect(tried(rowsOf([], "A2"), [set("A1501")], versions)).toBe("done");
  });

  it("does not let the only cell be written once someone emptied it, whatever else fills the pages", () => {
    const [before, now] = [bigOf(30, "x", 1), bigOf(30, "x", 0)];
    for (const range of [undefined, "A1:C6000"]) {
      const asked = range === undefined ? {} : { range };
      const pages = Number(
        readSpaceSheetsPage(before.update, { ...asked, pagesAll: true })?.data["pages"],
      );
      expect(pages).toBeGreaterThan(2);
      const versionsOf = ({ update }: ReturnType<typeof bigOf>) =>
        Array.from({ length: pages }, (_, at) => versionOf(update, { ...asked, page: at + 1 }));
      const versions = versionsOf(before);
      expect(tried(before, [set("A1")], versions)).toBe("done");
      expect(tried(now, [set("A1")], versions)).toBe("version_conflict");
      expect(tried(now, [set("A1")], versions.slice(-1))).toBe("version_conflict");
      // Blank when it was read, and still.
      expect(tried(now, [set("A1")], versionsOf(now))).toBe("done");
    }
  });

  it("is read only for what the operations write, and of so many ranges at once", () => {
    const now = workbookOf({ A1: "1", B5: "2" });
    const unreadable = new Uint8Array([9, 9, 9]);
    const versions = [versionOf(now.update, {})];
    expect(readSheetVersions(unreadable, [], versions)).toEqual([]);
    expect(readSheetVersions(unreadable, [{ op: "add_sheet", name: "New" }], versions)).toEqual([]);
    expect(readSheetVersions(unreadable, [set("A1", "two")], versions)).toEqual([]);
    const ranges = (count: number, sheet: string) =>
      Array.from({ length: count }, (_, at) =>
        versionOf(now.update, { sheet, range: `A1:B${at + 1}` }),
      );
    expect(tried(now, [set("A1")], ranges(maxSheetRangesRead, "one"))).toBe("done");
    expect(tried(now, [set("A1")], ranges(maxSheetRangesRead + 1, "one"))).toBe("too many ranges");
    // The same one again, or those of another sheet, take nothing.
    const twice = [...ranges(maxSheetRangesRead, "one"), ...ranges(maxSheetRangesRead, "one")];
    expect(tried(now, [set("A1")], [...twice, ...ranges(9, "two")])).toBe("done");
  });

  it("lets a sheet go only when all of it was read", () => {
    const before = workbookOf({ A1: "1", B5: "2" });
    const gone = [{ op: "delete_sheet", sheetId: "one" }];
    expect(tried(before, gone, [versionOf(before.update, {})])).toBe("done");
    expect(tried(before, gone, [versionOf(before.update, { range: "A1:A3" })])).toBe(
      "version_conflict",
    );
    const after = workbookOf({ A1: "1", B5: "3" });
    expect(tried(after, gone, [versionOf(before.update, {})])).toBe("version_conflict");
  });

  it("lets no sheet go that someone changed, whatever the other pages still prove", () => {
    const before = rowsOf();
    const pages = readAll(before.update);
    const versions = pages.map(({ version }) => String(version));
    const gone = [{ op: "delete_sheet", sheetId: "one" }];
    expect(tried(before, gone, versions)).toBe("done");
    // Emptied, the last page is there no more, and the others are as they were read.
    const now = rowsOf(cellsOf(pages.at(-1)));
    const versionsNow = readAll(now.update).map(({ version }) => String(version));
    expect(versionsNow).toEqual(versions.slice(0, -1));
    expect(tried(now, gone, versions)).toBe("version_conflict");
    expect(tried(now, gone, versionsNow)).toBe("done");
  });

  it("does not take sizes, or a chart, for read when they went with their page", () => {
    const [before, now] = [bigOf(30), bigOf(30, "x", 1_000, 4_000)];
    const versionsOf = ({ update }: ReturnType<typeof bigOf>) =>
      readAll(update).map(({ version }) => String(version));
    const [versions, versionsNow] = [versionsOf(before), versionsOf(now)];
    const without = bigOf(30, "x", 1_000, 0);
    const height = [{ op: "set_row_height", sheetId: "one", row: 1, height: 50 }];
    const gone = [
      { op: "add_sheet", sheetId: "two", name: "two" },
      { op: "delete_sheet", sheetId: "one" },
    ];
    for (const ops of [height, gone]) {
      expect(tried(before, ops, versions)).toBe("done");
      expect(tried(now, ops, versions)).toBe("version_conflict");
      expect(tried(now, ops, versionsNow)).toBe("done");
      // All of them went.
      expect(tried(without, ops, versions)).toBe("version_conflict");
    }
    const withChart = workbookOf({ A1: "1" }, { charts: ["pie"] });
    const chartless = workbookOf({ A1: "1" });
    const one = [{ op: "delete_sheet", sheetId: "one" }];
    expect(tried(chartless, one, [versionOf(withChart.update, {})])).toBe("version_conflict");
    expect(tried(chartless, one, [versionOf(chartless.update, {})])).toBe("done");
  });

  it("holds for a page of a sheet whose sizes and cells take several", () => {
    const before = bigOf(30);
    const pages = Number(
      readSpaceSheetsPage(before.update, { pagesAll: true, isVersioned: true })?.data["pages"],
    );
    const versions = Array.from({ length: pages }, (_, at) =>
      versionOf(before.update, { page: at + 1 }),
    );
    const height = [{ op: "set_row_height", sheetId: "one", row: 1, height: 50 }];
    const gone = [
      { op: "add_sheet", sheetId: "two", name: "two" },
      { op: "delete_sheet", sheetId: "one" },
    ];
    expect(pages).toBeGreaterThan(4);
    expect(tried(before, [set("A1000")], versions.slice(-1))).toBe("done");
    expect(tried(before, [set("A1")], versions.slice(-1))).toBe("version_conflict");
    expect(tried(before, height, versions)).toBe("done");
    expect(tried(before, height, versions.slice(1))).toBe("version_conflict");
    expect(tried(before, gone, versions)).toBe("done");
    expect(tried(before, gone, versions.slice(0, -1))).toBe("version_conflict");

    // Someone sized a row, or typed in the last cell, since.
    expect(tried(bigOf(31), height, versions)).toBe("version_conflict");
    expect(tried(bigOf(31), [set("A1000")], versions)).toBe("done");
    expect(tried(bigOf(30, "y"), [set("A1000")], versions)).toBe("version_conflict");
    expect(tried(bigOf(30, "y"), height, versions)).toBe("done");
  });

  it("takes no longer for pages that are made up", () => {
    const now = bigOf(30, "x", 1, 30_000);
    const madeUp = Array.from({ length: 1_000 }, (_, at) => `${at + 1_000}~~a~b~one`);
    const start = performance.now();
    expect(tried(now, [set("B1")], madeUp)).toBe("version_conflict");
    // Going over all the heights for each of them took a great many seconds.
    expect(performance.now() - start).toBeLessThan(4_000);
  });

  it("is no more than a hint: what is not one is passed over", () => {
    const now = workbookOf({ A1: "1" });
    for (const made of ["", "1~~a~b", "x~y", "1~~a~b~nowhere", "1~A1:B2~a~b~one", "9~~a~b~one"]) {
      expect(tried(now, [set("A1")], [made])).toBe("version_conflict");
    }
  });
});
