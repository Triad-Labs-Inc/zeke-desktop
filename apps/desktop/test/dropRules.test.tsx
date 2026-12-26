import { describe, expect, it } from "vitest";
import {
  type DocPlace,
  docsTree,
  itemsOfPlace,
  type PlacedRef,
  type PlaceLists,
  placeOfDoc,
  planMove,
  shownItems,
  withEdits,
} from "../src/renderer/lib/arrangedPlaces.ts";
import {
  canDrag,
  type Dragged,
  type DropContext,
  dropOn,
  dropSentences,
  type DropSpot,
  movedSentence,
  rowZone,
  landingOnRow,
  spotOnRow,
  stepSpot,
  takesIn,
  whyNotInto,
} from "../src/renderer/lib/dropRules.ts";
import { homeItems } from "../src/renderer/lib/spaces.ts";
import { fakeDoc, fakeFolder } from "./fakeDocs.ts";
import { fakeSpaceFolder, fakeSpaceSummary } from "./fakeSpaces.ts";

/**
 * What can be dropped where in Spaces and what it says (`dropRules.ts`),
 * over every home a doc, a folder and a Space can come from and go to; and
 * the places and their order under them (`arrangedPlaces.ts`).
 */

const personal = (folderId: string | null = null): DocPlace => ({ kind: "personal", folderId });
const space = (spaceId: string, folderId: string | null = null): DocPlace => ({
  kind: "space",
  spaceId,
  folderId,
});
const doc = (id: string): PlacedRef => ({ kind: "doc", id });
const folder = (id: string): PlacedRef => ({ kind: "folder", id });
const spaceItem = (id: string): Dragged => ({ kind: "space", id });
const names = (items: ReadonlyArray<{ readonly id: string }>) => items.map((item) => item.id);
const into = (place: DocPlace): DropSpot => ({ kind: "into", place });
const after = (place: DocPlace, item: PlacedRef | null): DropSpot => ({
  kind: "after",
  place,
  after: item,
});

const theirs = { isOwner: false, ownerId: "u-priya", ownerName: "Priya Raman" };
const inSpace = (spaceId: string, position: string, extra = {}) => ({
  spaceId,
  isShared: true,
  position,
  ...extra,
});

/** Personal: notes, Hiring (plan inside), talk, shared. Then one Space of each kind. */
const lists: PlaceLists = {
  docs: [
    fakeDoc("talk", "Talk", { position: "a2" }),
    fakeDoc("notes", "My notes", { position: "a0" }),
    fakeDoc("shared", "Checklist", { position: "a3", isShared: true }),
    fakeDoc("linked", "Press kit", { position: "a4", hasPublicLink: true }),
    fakeDoc("plan", "Hiring plan", { position: "a0", folderId: "hiring" }),
    // The person's own Space, only them in it.
    fakeDoc("draft", "Draft", inSpace("side", "a0")),
    // A Space with others in it, where they can edit.
    fakeDoc("review", "Review", inSpace("team", "a1", theirs)),
    fakeDoc("mine", "Mine", inSpace("team", "a3")),
    fakeDoc("minutes", "Minutes", inSpace("team", "a0", { ...theirs, spaceFolderId: "meetings" })),
    // One they can only view; their own doc is in it.
    fakeDoc("handed", "Handed over", inSpace("board", "a0", { role: "view" })),
    fakeDoc("deck", "Board deck", inSpace("board", "a1", { ...theirs, role: "view" })),
    // On Shared with me: in no place the person sees.
    fakeDoc("offer", "Offer", { ...theirs, isShared: true, position: null }),
  ],
  folders: [fakeFolder("hiring", "Hiring", "a1")],
  spaces: [
    fakeSpaceSummary("team", "Q1 planning", {
      memberCount: 6,
      position: "a1",
      folders: [fakeSpaceFolder("meetings", "Meetings", "a2")],
    }),
    fakeSpaceSummary("side", "Side project", { position: "a0", folders: [] }),
    fakeSpaceSummary("solo", "Solo", { position: "a2", folders: [] }),
    fakeSpaceSummary("board", "Board materials", {
      memberCount: 4,
      role: "view",
      position: "a3",
      folders: [fakeSpaceFolder("old", "Old", "a2")],
    }),
    fakeSpaceSummary("talks", "Talks", {
      memberCount: 4,
      role: "comment",
      position: "a4",
      folders: [],
    }),
  ],
};
const all = (docs: PlaceLists["docs"]) => docs;
const context: DropContext = { lists, blocked: null };
const kindOf = (dragged: Dragged, spot: DropSpot) => dropOn(context, dragged, spot).kind;
const reasonOf = (dragged: Dragged, spot: DropSpot) => {
  const verdict = dropOn(context, dragged, spot);
  return verdict.kind === "refused" ? verdict.reason : verdict.kind;
};

/** The tree as it shows right after a drop. */
const show = (item: PlacedRef, place: DocPlace, next: PlacedRef | null) => {
  const plan = planMove(lists, item, place, next);
  if (plan === null || plan === "changed") throw new Error("It was to move");
  return docsTree(withEdits(lists, [plan]));
};

/** Each doc moved into every home: whether it goes, asks, stays or is refused. */
const homes: ReadonlyArray<readonly [string, DocPlace]> = [
  ["Personal", personal()],
  ["Hiring", personal("hiring")],
  ["Side project", space("side")],
  ["Q1 planning", space("team")],
  ["Meetings", space("team", "meetings")],
  ["Board materials", space("board")],
  ["Talks", space("talks")],
];

describe("dropping a doc on a place", () => {
  it.each([
    // Personal's own: free inside it; the server is asked first about a Space the lists have
    // nobody else in.
    ["notes", ["stays", "goes", "checks", "asks", "asks", "refused", "refused"]],
    // Shared one by one, or by its link: its sharing ends in any Space, so it always asks.
    ["shared", ["stays", "goes", "asks", "asks", "asks", "refused", "refused"]],
    ["linked", ["stays", "goes", "asks", "asks", "asks", "refused", "refused"]],
    ["plan", ["goes", "stays", "checks", "asks", "asks", "refused", "refused"]],
    // Alone in its Space.
    ["draft", ["checks", "checks", "stays", "asks", "asks", "refused", "refused"]],
    // Their own, among others: leaving takes it from them.
    ["mine", ["asks", "asks", "asks", "stays", "goes", "refused", "refused"]],
    // Someone else's: only inside its Space.
    ["review", ["refused", "refused", "refused", "stays", "goes", "refused", "refused"]],
    ["minutes", ["refused", "refused", "refused", "goes", "stays", "refused", "refused"]],
    // Their own where they can only view: out of it, but never arranged in it.
    ["handed", ["asks", "asks", "asks", "asks", "asks", "refused", "refused"]],
    ["deck", ["refused", "refused", "refused", "refused", "refused", "refused", "refused"]],
    ["offer", ["refused", "refused", "refused", "refused", "refused", "refused", "refused"]],
    ["gone", ["refused", "refused", "refused", "refused", "refused", "refused", "refused"]],
  ] as const)("%s", (id, expected) => {
    expect(homes.map(([name, place]) => [name, kindOf(doc(id), into(place))])).toEqual(
      homes.map(([name], index) => [name, expected[index]]),
    );
  });

  it("asks about the place it was dropped on, its folder too", () => {
    expect(dropOn(context, doc("notes"), into(space("team", "meetings")))).toEqual({
      kind: "asks",
      to: space("team", "meetings"),
    });
    expect(dropOn(context, doc("mine"), after(personal("hiring"), doc("plan")))).toEqual({
      kind: "asks",
      to: personal("hiring"),
    });
  });

  it("says why a place takes nothing", () => {
    expect(reasonOf(doc("notes"), into(space("board")))).toBe("You can only view Board materials.");
    expect(reasonOf(doc("notes"), into(space("talks")))).toBe("You can only comment in Talks.");
    expect(reasonOf(doc("review"), into(personal()))).toBe(
      "Only Priya Raman can move this out of Q1 planning.",
    );
    expect(reasonOf(doc("notes"), into(space("nowhere")))).toBe(dropSentences.gone);
    // The same answer for anything put in a place, a file from the computer too.
    expect(whyNotInto(lists, space("team"))).toBeNull();
    expect(whyNotInto(lists, personal("hiring"))).toBeNull();
    expect(whyNotInto(lists, space("board"))).toBe("You can only view Board materials.");
  });

  it("goes between two items, and stays beside itself", () => {
    expect(kindOf(doc("talk"), after(personal(), null))).toBe("goes");
    expect(kindOf(doc("talk"), after(personal(), doc("notes")))).toBe("goes");
    expect(kindOf(doc("talk"), after(personal(), folder("hiring")))).toBe("stays");
    expect(kindOf(doc("talk"), after(personal(), doc("talk")))).toBe("stays");
    expect(kindOf(doc("talk"), after(personal("hiring"), doc("plan")))).toBe("goes");
    // Its neighbour was deleted meanwhile.
    expect(reasonOf(doc("talk"), after(personal(), doc("gone")))).toBe(dropSentences.gone);
    // A viewer's own doc is not arranged where it is.
    expect(kindOf(doc("handed"), after(space("board"), doc("deck")))).toBe("refused");
  });
});

describe("dropping a folder or a Space", () => {
  it("keeps a folder at the top of its own home", () => {
    expect(kindOf(folder("hiring"), after(personal(), null))).toBe("goes");
    expect(kindOf(folder("hiring"), after(personal(), doc("notes")))).toBe("stays");
    expect(kindOf(folder("hiring"), into(personal()))).toBe("stays");
    // Over its own docs: not a refusal, nothing to do.
    expect(kindOf(folder("hiring"), after(personal("hiring"), doc("plan")))).toBe("stays");
    expect(reasonOf(folder("hiring"), into(space("team")))).toBe(
      "A folder stays in Personal. Move its docs instead.",
    );
    expect(reasonOf(folder("meetings"), into(personal()))).toBe(
      "A folder stays in Q1 planning. Move its docs instead.",
    );
    expect(kindOf(folder("meetings"), after(space("team"), null))).toBe("goes");
    const two = { ...lists, folders: [...lists.folders, fakeFolder("taxes", "Taxes", "a5")] };
    expect(
      dropOn({ lists: two, blocked: null }, folder("taxes"), into(personal("hiring"))),
    ).toEqual({ kind: "refused", reason: dropSentences.folderInFolder });
  });

  it("moves a Space in the list only", () => {
    const side: Dragged = { kind: "space", id: "side" };
    expect(kindOf(side, { kind: "after-space", after: "team" })).toBe("goes");
    expect(kindOf(side, { kind: "after-space", after: null })).toBe("stays");
    expect(kindOf(side, { kind: "after-space", after: "side" })).toBe("stays");
    expect(kindOf(side, into(space("team")))).toBe("stays");
    expect(kindOf({ kind: "space", id: "gone" }, { kind: "after-space", after: null })).toBe(
      "refused",
    );
    expect(kindOf(doc("notes"), { kind: "after-space", after: null })).toBe("stays");
  });
});

describe("what can be picked up", () => {
  it("is what the person arranges, and their own docs anywhere", () => {
    const can = ["notes", "plan", "review", "mine", "handed", "deck", "offer", "gone"].filter(
      (id) => canDrag(context, doc(id)),
    );
    expect(can).toEqual(["notes", "plan", "review", "mine", "handed"]);
    expect(canDrag(context, folder("hiring"))).toBe(true);
    expect(canDrag(context, folder("meetings"))).toBe(true);
    expect(canDrag(context, folder("old"))).toBe(false);
    // Any member arranges their own list of Spaces; Personal is not in it.
    expect(canDrag(context, spaceItem("board"))).toBe(true);
    expect(canDrag(context, spaceItem("personal"))).toBe(false);
  });

  it("is nothing while offline, and nothing from a server from before the order", () => {
    const offline = { lists, blocked: dropSentences.offline };
    expect(canDrag(offline, doc("notes"))).toBe(false);
    expect(dropOn(offline, doc("notes"), into(personal("hiring")))).toEqual({
      kind: "refused",
      reason: dropSentences.offline,
    });
    const older: DropContext = {
      blocked: null,
      lists: {
        docs: [fakeDoc("notes", "My notes")],
        folders: [fakeFolder("hiring", "Hiring")],
        spaces: [fakeSpaceSummary("team", "Q1 planning")],
      },
    };
    expect(canDrag(older, doc("notes"))).toBe(false);
    expect(canDrag(older, folder("hiring"))).toBe(false);
    expect(canDrag(older, spaceItem("team"))).toBe(false);
  });
});

describe("where on a row a drop lands", () => {
  const row = { place: personal(), item: doc("talk"), previous: folder("hiring") };
  const hiring = { place: personal(), item: folder("hiring"), previous: doc("notes") };

  it("splits a doc's row in two, and keeps the middle of a folder's for going in", () => {
    expect([0, 0.49, 0.5, 1].map((ratio) => rowZone(ratio, false))).toEqual([
      "before",
      "before",
      "after",
      "after",
    ]);
    expect([0.1, 0.25, 0.75, 0.9].map((ratio) => rowZone(ratio, true))).toEqual([
      "before",
      "on",
      "on",
      "after",
    ]);
    expect(takesIn(hiring, doc("talk"))).toBe(true);
    expect(takesIn(hiring, folder("other"))).toBe(false);
    expect(takesIn(row, doc("notes"))).toBe(false);
  });

  it("names the item to go after, and the first spot inside an open folder", () => {
    expect(spotOnRow(row, "before")).toEqual(after(personal(), folder("hiring")));
    expect(spotOnRow(row, "after")).toEqual(after(personal(), doc("talk")));
    expect(spotOnRow(hiring, "on")).toEqual(into(personal("hiring")));
    expect(spotOnRow(hiring, "after")).toEqual(after(personal(), folder("hiring")));
    expect(spotOnRow({ ...hiring, open: true }, "after")).toEqual(after(personal("hiring"), null));
  });
});

describe("around an open folder", () => {
  const hiring = { place: personal(), item: folder("hiring"), previous: doc("notes"), open: true };
  const inside = {
    place: personal("hiring"),
    item: doc("plan"),
    previous: null,
    folder: hiring,
  };
  const below = { spot: after(personal(), folder("hiring")), zone: "below" };

  it("puts another folder above it, or below everything in it", () => {
    expect(landingOnRow(hiring, folder("taxes"), 0.4)).toEqual({
      spot: after(personal(), doc("notes")),
      zone: "before",
    });
    expect(landingOnRow(hiring, folder("taxes"), 0.6)).toEqual(below);
    // Over a doc in it, whichever half.
    expect([0.1, 0.9].map((ratio) => landingOnRow(inside, folder("taxes"), ratio))).toEqual([
      below,
      below,
    ]);
    expect(landingOnRow({ ...hiring, open: false }, folder("taxes"), 0.6)).toEqual({
      spot: after(personal(), folder("hiring")),
      zone: "after",
    });
  });

  it("puts a doc first inside it at its row's foot, and beside the docs in it", () => {
    expect(landingOnRow(hiring, doc("talk"), 0.9)).toEqual({
      spot: after(personal("hiring"), null),
      zone: "after",
    });
    expect(landingOnRow(inside, doc("talk"), 0.9)).toEqual({
      spot: after(personal("hiring"), doc("plan")),
      zone: "after",
    });
    expect(landingOnRow(hiring, { kind: "space", id: "side" }, 0.9)).toBeNull();
  });
});

describe("one step by key", () => {
  it("goes past the next item, docs and folders alike, and stops at the ends", () => {
    expect(stepSpot(lists, doc("notes"), -1)).toBeNull();
    expect(stepSpot(lists, doc("notes"), 1)).toEqual(after(personal(), folder("hiring")));
    expect(stepSpot(lists, folder("hiring"), -1)).toEqual(after(personal(), null));
    expect(stepSpot(lists, doc("linked"), 1)).toBeNull();
    // Alone in its folder.
    expect(stepSpot(lists, doc("plan"), 1)).toBeNull();
    expect(stepSpot(lists, { kind: "space", id: "team" }, -1)).toEqual({
      kind: "after-space",
      after: null,
    });
    expect(stepSpot(lists, { kind: "space", id: "talks" }, 1)).toBeNull();
    expect(stepSpot(lists, doc("gone"), 1)).toBeNull();
  });

  it("says where it is now", () => {
    expect(movedSentence(lists, doc("notes"), after(personal(), folder("hiring")))).toBe(
      "My notes is now 2 of 5.",
    );
    expect(movedSentence(lists, doc("notes"), into(personal("hiring")))).toBe(
      "Moved My notes to Hiring.",
    );
    expect(movedSentence(lists, doc("draft"), into(personal()))).toBe("Moved Draft to Personal.");
    expect(
      movedSentence(lists, { kind: "space", id: "side" }, { kind: "after-space", after: "team" }),
    ).toBe("Side project is now 2 of 5.");
  });
});

describe("places and their order", () => {
  it("mixes docs and folders in one order, and Spaces in the person's own", () => {
    const tree = docsTree(lists);
    expect(names(tree.personal)).toEqual(["notes", "hiring", "talk", "shared", "linked"]);
    expect(tree.spaces.map(({ space: each }) => each.name)).toEqual([
      "Side project",
      "Q1 planning",
      "Solo",
      "Board materials",
      "Talks",
    ]);
    expect(names(tree.spaces[1]?.items ?? [])).toEqual(["review", "meetings", "mine"]);
    expect(names(itemsOfPlace(lists, personal()))).toEqual(names(tree.personal));
  });

  it("shows a doc whose folder is gone at the top of its home", () => {
    const lost = fakeDoc("lost", "Lost", inSpace("team", "a0", { spaceFolderId: "deleted" }));
    expect(placeOfDoc(lists, lost)).toEqual(space("team"));
    expect(placeOfDoc(lists, fakeDoc("own", "Own", { folderId: "deleted" }))).toEqual(personal());
    expect(placeOfDoc(lists, fakeDoc("early", "Early", { spaceId: "new" }))).toBeNull();
  });

  it("shows a drop as the server will list it, in its folder too", () => {
    expect(names(show(doc("linked"), personal(), doc("notes")).personal)).toEqual([
      "notes",
      "linked",
      "hiring",
      "talk",
      "shared",
    ]);
    const moved = show(doc("review"), space("team", "meetings"), doc("minutes"));
    const meetings = moved.spaces[1]?.items[0];
    expect(meetings?.kind === "folder" && names(meetings.docs)).toEqual(["minutes", "review"]);
    // Out of its Space, into a folder of Personal: no mark that it is shared.
    const out = show(doc("draft"), personal("hiring"), doc("plan"));
    const [, inHiring] = out.personal;
    expect(
      inHiring?.kind === "folder" && inHiring.docs.map((each) => [each.id, each.isShared]),
    ).toEqual([
      ["plan", false],
      ["draft", false],
    ]);
    expect(names(show(doc("notes"), space("side"), null).spaces[0]?.items ?? [])).toEqual([
      "notes",
      "draft",
    ]);
  });

  it("changes only a doc's folder with a server from before the order, never the list's", () => {
    const older: PlaceLists = {
      docs: [fakeDoc("z", "Z"), fakeDoc("a", "A"), fakeDoc("m", "M", { folderId: "hiring" })],
      folders: [fakeFolder("hiring", "Hiring")],
      spaces: [],
    };
    const plan = planMove(older, doc("z"), personal("hiring"), null);
    if (plan === null || plan === "changed") throw new Error("It was to move");
    expect(plan.positions.size).toBe(0);
    const shown = withEdits(older, [plan]);
    expect(shown.docs.some((each) => Object.hasOwn(each, "position"))).toBe(false);
    expect(names(docsTree(shown).personal)).toEqual(["a", "hiring"]);
  });

  it("gives items never placed keys when something goes under them", () => {
    const fresh: PlaceLists = {
      ...lists,
      docs: [
        fakeDoc("new", "New", { position: null, createdAt: "2026-12-20T10:00:00.000Z" }),
        fakeDoc("notes", "My notes", { position: "a0" }),
      ],
      folders: [fakeFolder("hiring", "Hiring", null)],
    };
    const plan = planMove(fresh, doc("notes"), personal(), doc("new"));
    if (plan === null || plan === "changed") throw new Error("It was to move");
    expect(plan.positions.has("hiring")).toBe(true);
    expect(names(docsTree(withEdits(fresh, [plan])).personal)).toEqual(["new", "notes", "hiring"]);
  });

  it("folds docs past the first few behind N more, never a folder", () => {
    const { personal: items } = docsTree(lists);
    const folded = shownItems(items, false, 1);
    expect(names(folded.shown)).toEqual(["notes", "hiring"]);
    expect(folded.more).toBe(3);
    expect(shownItems(items, true, 1).more).toBe(0);
  });

  it("lists a home whole only in its own order, with every kind and no search", () => {
    const { personal: items } = docsTree(lists);
    const options = { tab: "all", sort: "order", query: "" } as const;
    expect(homeItems(items, all, options)).toEqual({ items, whole: true });
    const searched = homeItems(items, all, { ...options, query: "h" });
    // A doc in a folder is found where the folder is.
    expect(names(searched.items)).toEqual(["plan", "shared"]);
    expect(searched.whole).toBe(false);
    expect(homeItems(items, all, { ...options, tab: "doc" }).whole).toBe(false);
    expect(names(homeItems(items, all, { ...options, sort: "name" }).items)[0]).toBe("shared");
  });
});
