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
import { plainId, readSheetVersions, readVersionedOps, versionedId } from "../src/spaceVersions.ts";
import { applySpaceDeckOps } from "../src/spaceDeckAgents.ts";
import { applySpaceWorkbookOps } from "../src/spaceWorkbookAgents.ts";
import { readDocBlockMarks } from "../src/studioDocAgents.ts";
import { emptyStudioBoardBody, studioBoardToYDoc } from "../src/whiteboardFile.ts";
import { workbookToYjsUpdate } from "../src/workbookYjs.ts";
import { docOf, words } from "./studioDocFixtures.ts";

const idsIn = (data: unknown): ReadonlyArray<string> =>
  [...JSON.stringify(data).matchAll(/"id":"([^"]+)"/gu)].map(([, id = ""]) => id);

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

  it("counts as nothing read when an ID has none", () => {
    const state = docOf([words("One")]);
    const [id = ""] = idsIn(readSpaceDocPage(state, {}).data);
    expect(id).not.toContain("~");
    const asked = [{ op: "delete_blocks", blocks: [id] }];
    expect(readVersionedOps("doc", state, asked)).toEqual({ ops: asked, seen: [] });
  });

  it("is on the line that stands for a picture too", () => {
    const state = docOf([words("One")]);
    const [one = ""] = idsIn(readSpaceDocPage(state, { isVersioned: true }).data);
    const { ops, seen } = readVersionedOps("doc", state, [
      {
        op: "insert_blocks",
        after: null,
        markdown: `Before\n\n![Picture: a](zeke:${one})\n\nSee [it](zeke:${one}) there`,
      },
    ]);
    expect(ops).toMatchObject([
      {
        markdown: `Before\n\n![Picture: a](zeke:${plainId(one)})\n\nSee [it](zeke:${one}) there`,
      },
    ]);
    expect(seen.map(({ id }) => id)).toEqual([plainId(one)]);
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

const workbookOf = (cells: Readonly<Record<string, string>>) => ({
  title: "Costs",
  update: workbookToYjsUpdate({
    schemaVersion: 1,
    sheets: ["one", "two"].map((sheetId, index) => ({
      sheetId,
      name: sheetId,
      index,
      cells: Object.fromEntries(Object.entries(cells).map(([cell, input]) => [cell, { input }])),
    })),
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
const set = (cell: string, sheetId = "one") => ({ op: "set_cell", sheetId, cell, input: "New" });

/** What becomes of `ops` on `now`, by the versions of what was read `before`. */
const tried = (
  now: ReturnType<typeof workbookOf>,
  ops: ReadonlyArray<Readonly<Record<string, unknown>>>,
  versions: ReadonlyArray<string>,
) => {
  const parts = readSheetVersions(now.update, ops, versions);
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

  it("holds for a page of a sheet whose sizes and cells take several", () => {
    const bigOf = (height: number, last = "x") => ({
      title: "Costs",
      update: workbookToYjsUpdate({
        schemaVersion: 1,
        sheets: [
          {
            sheetId: "one",
            name: "one",
            index: 0,
            rowHeights: Object.fromEntries(
              Array.from({ length: 6_000 }, (_, at) => [at + 1, at === 0 ? height : 20 + (at % 9)]),
            ),
            cells: Object.fromEntries(
              Array.from({ length: 1_000 }, (_, at) => [
                `A${at + 1}`,
                { input: at === 999 ? last : "x".repeat(60) },
              ]),
            ),
          },
        ],
        charts: [],
      }),
    });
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

  it("is no more than a hint: what is not one is passed over", () => {
    const now = workbookOf({ A1: "1" });
    for (const made of ["", "1~~a~b", "x~y", "1~~a~b~nowhere", "1~A1:B2~a~b~one", "9~~a~b~one"]) {
      expect(tried(now, [set("A1")], [made])).toBe("version_conflict");
    }
  });
});
