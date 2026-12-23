import { describe, expect, it } from "vitest";
import {
  docSectionOf,
  docsTree,
  roleHintOf,
  shownRows,
  spaceDocsShownBeforeMore,
} from "../src/renderer/lib/docsSidebar.ts";
import { switcherSections } from "../src/renderer/lib/quickSwitcher.ts";
import {
  accessNote,
  contentsLine,
  editedByName,
  editedWhen,
  roleLine,
  spaceHomeRows,
  spaceMemberCandidates,
  tabCounts,
} from "../src/renderer/lib/spaces.ts";
import { fakeDoc, fakeFolder } from "./fakeDocs.ts";

/**
 * The plain rules of Spaces on the desktop: the Docs sidebar's tree with
 * Spaces among Private docs, folders and docs shared in channels (board
 * A1); the overview's and home's words, tabs, sort and search (A1, A2);
 * the Create a Space picker (A4); and ⌘T's docs with their kind. The
 * cache's Space rows are `cacheSpaces.test.ts`.
 */

const sharedDoc = (id: string, channelIds: ReadonlyArray<string> = []) =>
  fakeDoc(id, id, {
    isOwner: false,
    isShared: true,
    ownerId: "u-grace",
    sharedChannelIds: [...channelIds],
  });

const spaceDoc = (id: string, spaceId: string, extra: Parameters<typeof fakeDoc>[2] = {}) =>
  fakeDoc(id, id, { spaceId, isShared: true, ...extra });

describe("docsTree with Spaces", () => {
  it("files a Space's docs under it only, beside Private docs, folders and channel docs", () => {
    const tree = docsTree(
      [
        fakeDoc("p-top", "Top"),
        fakeDoc("p-in", "In", { folderId: "f-a" }),
        // Ada's own doc in a Space: in the Space, never Private or in a folder.
        spaceDoc("s-own", "sp-q1", { folderId: "f-a" }),
        spaceDoc("s-other", "sp-q1", { isOwner: false, ownerId: "u-grace" }),
        spaceDoc("s-board", "sp-board", { role: "view", isOwner: false }),
        sharedDoc("c-doc", ["c-launch"]),
        sharedDoc("people-doc"),
      ],
      [fakeFolder("f-a", "Alpha")],
      [{ id: "c-launch", name: "launch", visibility: "public" }],
      [
        { id: "sp-q1", name: "Q1 planning", role: "edit" },
        { id: "sp-board", name: "Board materials", role: "view" },
        { id: "sp-crit", name: "design crit", role: "comment" },
      ],
    );
    expect(tree.privateDocs.map((doc) => doc.id)).toEqual(["p-top"]);
    expect(tree.folders.map(({ docs }) => docs.map((doc) => doc.id))).toEqual([["p-in"]]);
    expect(tree.peopleDocs.map((doc) => doc.id)).toEqual(["people-doc"]);
    expect(tree.channelGroups.map(({ docs }) => docs.map((doc) => doc.id))).toEqual([["c-doc"]]);
    // By name, each with its docs (most recent first, as listed), and the
    // grey role of who may only view or comment.
    expect(
      tree.spaceGroups.map(({ space, docs, roleHint }) => [
        space.name,
        docs.map((doc) => doc.id),
        roleHint,
      ]),
    ).toEqual([
      ["Board materials", ["s-board"], "Can view"],
      ["design crit", [], "Can comment"],
      ["Q1 planning", ["s-own", "s-other"], null],
    ]);
    // Neither section heading opens a Space's doc.
    expect(tree.newestPrivate?.id).toBe("p-top");
    expect(tree.newestShared?.id).toBe("c-doc");
  });

  it("keeps a doc whose Space the list does not have yet under Shared, reachable", () => {
    // The Spaces list failed offline, or the docs heard of the Space first.
    const unknown = spaceDoc("s-unknown", "sp-unknown", { isOwner: false, ownerId: "u-grace" });
    const known = spaceDoc("s-known", "sp-q1");
    const spaces = [{ id: "sp-q1", name: "Q1 planning", role: "edit" as const }];
    const tree = docsTree([unknown, known, sharedDoc("c-doc", ["c-launch"])], [], [], spaces);
    expect(tree.peopleDocs.map((doc) => doc.id)).toEqual(["s-unknown", "c-doc"]);
    expect(tree.newestShared?.id).toBe("s-unknown");
    expect(tree.spaceGroups.map(({ docs }) => docs.map((doc) => doc.id))).toEqual([["s-known"]]);
    expect(docSectionOf(unknown, spaces)).toBe("shared");
    expect(docSectionOf(known, spaces)).toBe("space");
    expect(docSectionOf(fakeDoc("p", "Private"), spaces)).toBe("private");

    // Once the Space loads, the doc moves under it.
    const later = [...spaces, { id: "sp-unknown", name: "Board", role: "view" as const }];
    const loaded = docsTree([unknown, known], [], [], later);
    expect(loaded.peopleDocs).toEqual([]);
    expect(loaded.spaceGroups.map(({ docs }) => docs.map((doc) => doc.id))).toEqual([
      ["s-unknown"],
      ["s-known"],
    ]);
  });

  it("lists no Space without Spaces, and a cached doc from before Spaces as before", () => {
    const { spaceId: _spaceId, ...older } = fakeDoc("old", "Old");
    const tree = docsTree([older, sharedDoc("s")], [], [], []);
    expect(tree.spaceGroups).toEqual([]);
    expect(tree.privateDocs.map((doc) => doc.id)).toEqual(["old"]);
    expect(tree.peopleDocs.map((doc) => doc.id)).toEqual(["s"]);
  });

  it("shows three of a Space's docs before its quiet N more (board A2)", () => {
    const rows = ["a", "b", "c", "d", "e", "f", "g", "h"];
    expect(shownRows(rows, false, spaceDocsShownBeforeMore)).toEqual({
      shown: ["a", "b", "c"],
      more: 5,
    });
    expect(shownRows(rows, true, spaceDocsShownBeforeMore).more).toBe(0);
  });
});

const at = (date: Date) => date.toISOString();
const ids = (rows: ReadonlyArray<{ readonly id: string }>) => rows.map((doc) => doc.id);

describe("the Spaces words", () => {
  it("counts what is inside a Space, as the overview says it", () => {
    expect(contentsLine([])).toBe("Empty");
    expect(contentsLine([{ kind: "doc" }])).toBe("1 doc");
    expect(
      contentsLine([
        { kind: "doc" },
        { kind: "slides" },
        { kind: "sheets" },
        { kind: "doc" },
        { kind: "slides" },
      ]),
    ).toBe("2 docs · 2 decks · 1 sheet");
    expect(contentsLine([{ kind: "sheets" }, { kind: "slides" }])).toBe("1 deck · 1 sheet");
  });

  it("says a role in grey only for who cannot edit, and the access line once", () => {
    expect(roleHintOf("edit")).toBeNull();
    expect(roleHintOf("comment")).toBe("Can comment");
    expect(roleHintOf("view")).toBe("Can view");
    expect(roleLine("edit")).toBe("You can edit");
    expect(roleLine("view")).toBe("You can view");
    expect(accessNote(false)).toBe("Every member's role applies to every document here");
    expect(accessNote(true)).toBe("You made this Space");
  });

  it("says who made a doc's latest edit, You for the person, and nobody when none is recorded", () => {
    const priya = { userId: "priya", name: "Priya Raman" };
    expect(editedByName({ editedBy: priya }, "maya")).toBe("Priya Raman");
    expect(editedByName({ editedBy: priya }, "priya")).toBe("You");
    expect(editedByName({ editedBy: null }, "maya")).toBeNull();
    // From an older server or cache: nobody, never the owner.
    expect(editedByName({}, "maya")).toBeNull();
  });

  it("says when a doc was last edited as the home's Edited column does", () => {
    const now = new Date(2026, 11, 17, 15, 0);
    expect(editedWhen(at(new Date(2026, 11, 17, 14, 59, 30)), now)).toBe("Just now");
    expect(editedWhen(at(new Date(2026, 11, 17, 10, 12)), now)).toBe("10:12");
    expect(editedWhen(at(new Date(2026, 11, 16, 9, 0)), now)).toBe("Yesterday");
    expect(editedWhen(at(new Date(2026, 11, 14, 9, 0)), now)).toBe("Monday");
    expect(editedWhen(at(new Date(2026, 11, 9, 9, 0)), now)).toBe("9 Dec");
  });
});

describe("a Space's home list", () => {
  const docs = [
    fakeDoc("d-1", "Offsite agenda", { kind: "doc", editedAt: "2026-12-11T10:00:00.000Z" }),
    fakeDoc("d-2", "Q4 business review", { kind: "slides", editedAt: "2026-12-17T10:00:00.000Z" }),
    fakeDoc("d-3", "FY27 revenue model", { kind: "sheets", editedAt: "2026-12-16T10:00:00.000Z" }),
    fakeDoc("d-4", "", { kind: "doc", editedAt: "2026-12-15T10:00:00.000Z" }),
  ];

  it("counts each tab's kind", () => {
    expect(tabCounts(docs)).toEqual({ all: 4, doc: 2, slides: 1, sheets: 1, whiteboard: 0 });
  });

  it("filters by tab, sorts by last edit or name, and searches titles within the Space", () => {
    expect(ids(spaceHomeRows(docs, { tab: "all", sort: "edited", query: "" }))).toEqual([
      "d-2",
      "d-3",
      "d-4",
      "d-1",
    ]);
    expect(ids(spaceHomeRows(docs, { tab: "all", sort: "name", query: "" }))).toEqual([
      "d-3",
      "d-1",
      "d-2",
      "d-4",
    ]);
    expect(ids(spaceHomeRows(docs, { tab: "doc", sort: "edited", query: "" }))).toEqual([
      "d-4",
      "d-1",
    ]);
    expect(ids(spaceHomeRows(docs, { tab: "all", sort: "edited", query: " REV " }))).toEqual([
      "d-2",
      "d-3",
    ]);
    // An empty title reads "Untitled", and is found as such.
    expect(ids(spaceHomeRows(docs, { tab: "all", sort: "edited", query: "untitled" }))).toEqual([
      "d-4",
    ]);
  });
});

describe("the Create a Space picker", () => {
  const people = [
    { userId: "u-ada", name: "Ada Lovelace", isYou: true, accessEnded: false },
    { userId: "u-priya", name: "Priya Raman", isYou: false, accessEnded: false },
    { userId: "u-pat", name: "Pat Ended", isYou: false, accessEnded: true },
    { userId: "u-jonah", name: "Jonah Okafor", isYou: false, accessEnded: false },
  ];

  it("offers active people other than the person, not picked yet, matching the words", () => {
    expect(spaceMemberCandidates(people, "", [])).toEqual([]);
    expect(spaceMemberCandidates(people, "a", []).map((each) => each.userId)).toEqual([
      "u-jonah",
      "u-priya",
    ]);
    expect(spaceMemberCandidates(people, "a", ["u-priya"]).map((each) => each.userId)).toEqual([
      "u-jonah",
    ]);
  });
});

describe("⌘T's docs", () => {
  const source = {
    viewerId: "u-ada",
    channels: [],
    people: [],
    recentChannelIds: [],
    recentSearches: [],
    currentChannelId: null,
    badgeOf: () => 0,
    docs: [
      {
        id: "d-deck",
        title: "Q4 business review",
        kind: "slides" as const,
        spaceName: "Q1 planning",
      },
      { id: "d-notes", title: "My notes", kind: "doc" as const, spaceName: null },
    ],
    recentDocIds: ["d-deck", "d-gone", "d-notes"],
    currentDocId: "d-notes",
  };

  it("offers the docs opened lately, but the one open, with their kind and Space", () => {
    const sections = switcherSections(source, "");
    const recent = sections.find((section) => section.id === "recent-docs");
    expect(recent?.title).toBe("Recent docs");
    expect(recent?.items).toEqual([
      {
        kind: "doc",
        key: "doc:d-deck",
        docId: "d-deck",
        name: "Q4 business review",
        docKind: "slides",
        spaceName: "Q1 planning",
      },
    ]);
  });

  it("finds a Space's doc by its title, never under # or @", () => {
    const docs = switcherSections(source, "review").find((section) => section.id === "docs");
    expect(docs?.items.map((item) => item.key)).toEqual(["doc:d-deck"]);
    expect(switcherSections(source, "#review").some((section) => section.id === "docs")).toBe(
      false,
    );
  });
});
