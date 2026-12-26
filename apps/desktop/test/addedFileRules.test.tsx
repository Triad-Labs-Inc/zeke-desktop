import { describe, expect, it } from "vitest";
import {
  filesOnTheWay,
  fromFileWords,
  notAddedWords,
  withFilesOnTheWay,
} from "../src/renderer/lib/addedFiles.ts";
import { dropOn, type DropRow, landingOnRow } from "../src/renderer/lib/dropRules.ts";
import { addFilesTitle, seenByWords } from "../src/renderer/lib/fileDrops.ts";
import { fakeAddedFile } from "./fakeAddedFiles.ts";
import { fakeFolder } from "./fakeDocs.ts";
import { fakeSpaceSummary } from "./fakeSpaces.ts";

const file = (id: string, extra = {}) => fakeAddedFile(id, `${id}.md`, "w", extra);

const pdf = (name: string) =>
  file(name, { status: "not-added", isUnsupported: true, fileName: name });

const other = (why: string) => file(why, { status: "not-added", why });

/** Where files of the computer may be dropped, and the words for it, apart from the window. */

const files = { kind: "files", count: 2 } as const;
const space = (id: string, folderId: string | null = null) =>
  ({ kind: "space", spaceId: id, folderId }) as const;
const personal = { kind: "personal", folderId: null } as const;
const lists = {
  docs: [],
  folders: [fakeFolder("f-1", "Hiring", "a0")],
  spaces: [
    fakeSpaceSummary("s-edit", "Q1 planning", { memberCount: 6 }),
    fakeSpaceSummary("s-view", "Board materials", { role: "view" }),
    fakeSpaceSummary("s-comment", "Design crit", { role: "comment" }),
  ],
};
const verdict = (place: Parameters<typeof addFilesTitle>[1], blocked: string | null = null) =>
  dropOn({ lists, blocked }, files, { kind: "into", place });

describe("Where files may be dropped", () => {
  it("is wherever the person may make a document, offline too", () => {
    expect(verdict(personal)).toEqual({ kind: "goes" });
    expect(verdict({ kind: "personal", folderId: "f-1" })).toEqual({ kind: "goes" });
    expect(verdict(space("s-edit"))).toEqual({ kind: "goes" });
    expect(verdict(space("s-edit"), "You are offline.")).toEqual({ kind: "goes" });
    expect(verdict(space("s-view"))).toEqual({
      kind: "refused",
      reason: "You can only view Board materials.",
    });
    expect(verdict(space("s-comment")).kind).toBe("refused");
    expect(verdict(space("s-gone")).kind).toBe("refused");
    expect(dropOn({ lists, blocked: null }, files, { kind: "after-space", after: null })).toEqual({
      kind: "stays",
    });
  });

  it("is in a folder on its row, and beside a row at its edges", () => {
    const folder: DropRow = {
      place: personal,
      item: { kind: "folder", id: "f-1" },
      previous: null,
      open: false,
    };
    const doc: DropRow = { ...folder, item: { kind: "doc", id: "d-1" } };
    expect(landingOnRow(folder, files, 0.5)).toEqual({
      spot: { kind: "into", place: { kind: "personal", folderId: "f-1" } },
      zone: "on",
    });
    expect(landingOnRow(doc, files, 0.8)?.spot).toEqual({
      kind: "after",
      place: personal,
      after: doc.item,
    });
  });
});

describe("What a drop says", () => {
  it("names the place and who will see them", () => {
    expect(addFilesTitle(lists, { kind: "personal", folderId: "f-1" }, 2)).toBe(
      "Add 2 files to Hiring",
    );
    expect(addFilesTitle(lists, personal, 1)).toBe("Add 1 file to Personal");
    expect(addFilesTitle(lists, space("s-edit"), 0)).toBe("Add files to Q1 planning");
    const said = (count: number, seenBy: Parameters<typeof seenByWords>[3]) =>
      seenByWords(lists, space("s-edit"), count, seenBy);
    expect(said(3, { members: 6 })).toBe("All 6 members will see them");
    expect(said(1, { members: 2 })).toBe("Both members will see it");
    expect(said(1, "only-you")).toBe("Only you will see it");
    expect(said(3, null)).toBe("Everyone in Q1 planning will see them");
    expect(seenByWords(lists, personal, 2, null)).toBe("Only you will see them");
  });
});

describe("The files added, as lists show them", () => {
  it("go after the row they were dropped below, in their order, else on top", () => {
    const after = { kind: "doc", id: "b" } as const;
    const shown = withFilesOnTheWay(
      [{ id: "a" }, { id: "b" }, { id: "c" }],
      [
        file("1", { after }),
        file("2"),
        file("3", { after }),
        file("4", { after: { kind: "doc", id: "gone" } }),
      ],
    );
    expect(shown.map((each) => ("row" in each ? each.row.id : each.file.id))).toEqual([
      "2",
      "4",
      "a",
      "b",
      "1",
      "3",
      "c",
    ]);
  });

  it("are rows only until their document is there, and only in their own place", () => {
    const all = [file("1"), file("2", { docId: "d" }), file("3", { status: "not-added" })];
    expect(filesOnTheWay(all, personal).map(({ id }) => id)).toEqual(["1"]);
    expect(filesOnTheWay(all, { kind: "personal", folderId: "f-1" })).toEqual([]);
    expect(fromFileWords(all, "d")).toBe("Adding…");
    expect(fromFileWords([file("2", { docId: "d", status: "added" })], "d")).toBe("from 2.md");
    expect(fromFileWords(all, "other")).toBeNull();
  });

  it("say in one line which were not added, however many", () => {
    expect(notAddedWords([pdf("a.pdf"), pdf("b.png"), other("c.md is empty.")])).toEqual({
      count: "3 files weren't added.",
      why: "Spaces can't open a.pdf and b.png yet. c.md is empty.",
    });
    expect(notAddedWords(["1.pdf", "2.pdf", "3.pdf", "4.pdf", "5.pdf"].map(pdf)).why).toBe(
      "Spaces can't open 1.pdf, 2.pdf, 3.pdf and 2 more yet.",
    );
    const same = "Only 30 files can be added at once.";
    expect(notAddedWords([other(same), other(same)]).why).toBe(same);
    expect(notAddedWords(["a.", "b.", "c.", "d.", "e."].map(other)).why).toBe(
      "a. b. c. And 2 more.",
    );
  });
});
