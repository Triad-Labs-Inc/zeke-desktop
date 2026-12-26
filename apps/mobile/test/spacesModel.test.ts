import { peopleAddableToSpace } from "@zeke/shared/docPlaces";
import { describe, expect, it } from "vitest";
import { personalPath, spacePath } from "../src/lib/docsListModel.ts";
import {
  changedWhen,
  deleteFolderWords,
  docActionsOf,
  docLine,
  docPlaceLabel,
  firstPersonQuestion,
  folderLine,
  folderPromptWords,
  hereNowChanged,
  hereNowOfOthers,
  hereNowSaid,
  itemsKept,
  leaveSpaceWords,
  moveTargetsOf,
  moveToSpaceQuestion,
  peopleForSpace,
  personalLine,
  type PlaceItem,
  placeItems,
  placePills,
  sharedWithLine,
  sharedWithMeDocs,
  sharedWithMeLine,
  sharedWithMePills,
  spaceAccessLine,
  spaceForActions,
  spaceLine,
  spacesInOrder,
  spacesToMoveTo,
  unplacedDocs,
} from "../src/lib/spacesModel.ts";
import type {
  Doc,
  SpaceDetails,
  SpaceFolder,
  SpaceSummary,
  WorkspaceRole,
} from "../src/lib/wire.ts";
import { uuidOf } from "./chatSamples.ts";
import { bramsDocOf, docIdOf, docOf, editedAt, folderIdOf, folderOf } from "./docsSamples.ts";
import { ada, bram } from "./fakes.ts";

const spaceIdOf = (n: number) => uuidOf(n, 5);
const grace = { id: "graceUser03", name: "Grace Hopper" };

const spaceOf = (n: number, name: string, change: Partial<SpaceSummary> = {}): SpaceSummary => ({
  _tag: "SpaceSummary",
  id: spaceIdOf(n),
  name,
  description: null,
  createdBy: ada.id,
  role: "edit",
  canDelete: true,
  memberCount: 1,
  position: null,
  folders: [],
  createdAt: editedAt(n),
  updatedAt: editedAt(n),
  ...change,
});

const spaceFolderOf = (n: number, name: string, position: string | null): SpaceFolder => ({
  _tag: "SpaceFolder",
  id: folderIdOf(n),
  name,
  position,
  createdAt: editedAt(n),
  updatedAt: editedAt(n),
});

/** Doc `n` of Ada's in Space 1. */
const inSpace = (n: number, change: Partial<Doc> = {}) =>
  docOf(n, { spaceId: spaceIdOf(1), isShared: true, ...change });

const person = (user: { readonly id: string; readonly name: string }) => ({
  userId: user.id,
  name: user.name,
  role: "view" as const,
});
const channel = (n: number, name: string) => ({
  channelId: uuidOf(n, 9),
  name,
  role: "view" as const,
});

/** Rows in a few letters: a doc's id, or a folder's name with its docs' ids. */
const shown = (items: ReadonlyArray<PlaceItem>) =>
  items.map((item) =>
    item.kind === "doc" ? item.doc.id : [item.folder.name, ...item.docs.map(({ id }) => id)],
  );

const orderedNames = (spaces: ReadonlyArray<SpaceSummary>) =>
  spacesInOrder(spaces).map((s) => s.name);

const fromOlderServer = ({ position: _position, folders: _folders, ...space }: SpaceSummary) =>
  space;

const sharedLine = (change: Partial<Doc>) =>
  sharedWithLine(docOf(1, { isShared: true, ...change }));

const detailsOf = (space: SpaceSummary, members: ReadonlyArray<string>): SpaceDetails => ({
  ...space,
  _tag: "SpaceDetails",
  members: members.map((userId) => ({ userId, name: userId, image: null, role: "edit" })),
});

describe("the order of a place", () => {
  it("mixes folders and docs as people arranged them, new ones on top", () => {
    const items = placeItems(
      [
        docOf(1, { position: "a2" }),
        docOf(2, { position: "a0" }),
        // Never placed: above everything, the newest created first.
        docOf(5, { position: null }),
        docOf(4, { position: null }),
        docOf(6, { position: "a1", folderId: folderIdOf(1) }),
        docOf(7, { position: "a0", folderId: folderIdOf(1) }),
      ],
      [{ ...folderOf(1, "Hiring"), position: "a1" }],
    );
    expect(shown(items)).toEqual([
      docIdOf(4),
      docIdOf(5),
      docIdOf(2),
      ["Hiring", docIdOf(7), docIdOf(6)],
      docIdOf(1),
    ]);
  });

  it("keeps an older server's lists as they were: docs by change, then folders by name", () => {
    const docs = [docOf(3), docOf(1), docOf(2, { folderId: folderIdOf(1) })];
    expect(shown(placeItems(docs, [folderOf(1, "work"), folderOf(2, "Archive")]))).toEqual([
      docIdOf(1),
      docIdOf(3),
      ["Archive"],
      ["work", docIdOf(2)],
    ]);
  });

  it("shows a doc whose folder is gone at the top, and puts a Space's docs in the Space's folders", () => {
    const items = placeItems(
      [
        inSpace(1, { position: "a1", spaceFolderId: folderIdOf(9) }),
        // The folder its owner had it in before says nothing in a Space.
        inSpace(2, { position: "a0", spaceFolderId: folderIdOf(1), folderId: folderIdOf(2) }),
      ],
      [spaceFolderOf(1, "Research", "a0"), spaceFolderOf(2, "Plans", "a2")],
    );
    expect(shown(items)).toEqual([["Research", docIdOf(2)], docIdOf(1), ["Plans"]]);
  });

  it("orders Spaces as the person did, or by name from an older server", () => {
    expect(
      orderedNames([
        spaceOf(1, "Alpha", { position: "a1" }),
        spaceOf(2, "Beta", { position: "a0" }),
        spaceOf(3, "New"),
      ]),
    ).toEqual(["New", "Beta", "Alpha"]);
    expect(
      orderedNames([fromOlderServer(spaceOf(1, "zeta")), fromOlderServer(spaceOf(2, "Alpha"))]),
    ).toEqual(["Alpha", "zeta"]);
  });
});

describe("a place's pills", () => {
  const docs = [
    docOf(1, { position: "a0", isShared: true, sharedPeople: [person(bram)] }),
    docOf(2, { position: "a1", kind: "slides", folderId: folderIdOf(1) }),
    docOf(3, { position: "a2", hasPublicLink: true }),
  ];
  const items = placeItems(docs, [{ ...folderOf(1, "Talks"), position: "a0V" }]);

  it("counts each kind, folders included, and in Personal what is shared", () => {
    expect(placePills(docs, "personal", true).map(({ label }) => label)).toEqual([
      "All",
      "Shared 2",
      "Docs 2",
      "Slides 1",
      "Sheets 0",
    ]);
    const board = inSpace(4, { kind: "whiteboard" });
    expect(placePills([board], "space", true).map(({ label }) => label)).toEqual([
      "All",
      "Docs 0",
      "Slides 0",
      "Sheets 0",
      "Whiteboards 1",
    ]);
  });

  it("counts none only once that is known", () => {
    expect(placePills([docOf(1)], "personal", false).map(({ label }) => label)).toEqual([
      "All",
      "Shared",
      "Docs 1",
      "Slides",
      "Sheets",
    ]);
  });

  it("finds docs in folders too, in the place's order", () => {
    expect(itemsKept(items, "all")).toBe(items);
    expect(shown(itemsKept(items, "slides"))).toEqual([docIdOf(2)]);
    expect(shown(itemsKept(items, "shared"))).toEqual([docIdOf(1), docIdOf(3)]);
  });
});

describe("the Spaces tab's rows", () => {
  const all = { filter: "all", docsKnown: true, spacesKnown: true, hereNow: {} } as const;

  it("says what Personal holds and how much of it is shared", () => {
    const docs = [
      docOf(1),
      docOf(2, { hasPublicLink: true }),
      docOf(3, { isShared: true, sharedPeople: [person(bram)] }),
      docOf(4, { kind: "slides" }),
      inSpace(5),
      bramsDocOf(6),
    ];
    expect(personalLine(docs, "all", true)).toBe("4 items · 2 shared");
    expect(personalLine(docs, "slides", true)).toBe("1 deck · Only you");
    expect(personalLine(docs, "sheets", true)).toBe("No sheets · Only you");
    expect(personalLine([], "all", true)).toBe("Empty · Only you");
  });

  it("says who has a Space: only you, people, what the person may do, or who is here", () => {
    const docs = [inSpace(1), inSpace(2, { kind: "sheets" })];
    expect(spaceLine(spaceOf(1, "Side"), docs, all)).toEqual({
      detail: "2 items · Only you",
      live: null,
    });
    const team = spaceOf(1, "Team", { memberCount: 11 });
    expect(spaceLine(team, docs, all).detail).toBe("2 items · 11 people");
    expect(spaceLine({ ...team, role: "view" }, docs, all).detail).toBe("2 items · Can view");
    const hereNow = hereNowSaid([{ spaceId: spaceIdOf(1), docId: docIdOf(1), count: 2 }]);
    expect(spaceLine(team, docs, { ...all, hereNow })).toEqual({
      detail: "2 items",
      live: "2 here now",
    });
    expect(spaceLine({ ...team, role: "comment" }, docs, { ...all, hereNow })).toEqual({
      detail: "2 items · Can comment",
      live: "2 here now",
    });
  });

  it("never says from an unread or cached list that something is missing", () => {
    const unknown = { ...all, docsKnown: false, spacesKnown: false };
    expect(personalLine([], "all", false)).toBe("");
    expect(personalLine([docOf(1)], "all", false)).toBe("1 item");
    expect(spaceLine(spaceOf(1, "Side"), [], unknown).detail).toBe("");
    expect(spaceLine(spaceOf(1, "Side"), [inSpace(1)], unknown).detail).toBe("1 item");
    expect(spaceLine(spaceOf(1, "Team", { memberCount: 11 }), [], unknown).detail).toBe(
      "11 people",
    );
    expect(sharedWithMeLine([], "all", false)).toBe("");
    expect(sharedWithMeLine([], "slides", false)).toBe("");
    expect(folderLine([], false)).toBe("Folder");
    expect(spaceAccessLine({ role: "edit", memberCount: 1 }, false)).toBeNull();
  });

  it("says where Shared with me's docs come from", () => {
    const fromBram = bramsDocOf(1);
    const inLaunch = bramsDocOf(2, "view", {
      sharedPeople: [],
      sharedChannels: [channel(1, "launch")],
    });
    expect(sharedWithMeLine([fromBram, inLaunch, docOf(3)], "all", true)).toBe(
      "2 docs from people and channels",
    );
    expect(sharedWithMeLine([fromBram], "all", true)).toBe("1 doc from people");
    expect(sharedWithMeLine([inLaunch], "doc", true)).toBe("1 doc from channels");
    expect(sharedWithMeLine([fromBram], "slides", true)).toBe("No decks");
    expect(sharedWithMeLine([], "all", true)).toBe("Nothing shared with you yet");
  });

  it("names where a doc lives, and lists apart those whose Space is not known", () => {
    const spaces = [spaceOf(1, "Launch")];
    const lost = docOf(2, { spaceId: spaceIdOf(9) });
    expect(docPlaceLabel(inSpace(1), spaces)).toBe("Launch");
    expect(docPlaceLabel(docOf(3, { isShared: true }), spaces)).toBe("Personal");
    expect(docPlaceLabel(bramsDocOf(4), spaces)).toBe("Bram");
    expect(docPlaceLabel(lost, spaces)).toBe("Space");
    expect(unplacedDocs([inSpace(1), lost, docOf(3)], spaces)).toEqual([lost]);
  });
});

describe("here now", () => {
  const here = { spaceId: spaceIdOf(1), docId: docIdOf(1), count: 2 };

  it("counts only in the Space the doc is in, and forgets a doc everyone closed", () => {
    const held = hereNowSaid([here, { ...here, docId: docIdOf(2), count: 0 }]);
    expect(docLine(inSpace(1), "You", held)).toEqual({ detail: "Doc · You", live: "2 here" });
    expect(docLine(inSpace(2), null, held)).toEqual({ detail: "Doc", live: null });
    expect(docLine(docOf(1), null, held).live).toBeNull();
    // A late `0` of the Space it left takes nothing away.
    expect(hereNowChanged(held, { ...here, spaceId: spaceIdOf(2), count: 0 })).toBe(held);
    expect(hereNowChanged(held, { ...here, count: 0 })).toEqual({});
    expect(hereNowChanged(held, { ...here, count: 3 })[docIdOf(1)]?.count).toBe(3);
  });
});

describe("here now in a Space", () => {
  const counts = hereNowSaid([
    { spaceId: spaceIdOf(1), docId: docIdOf(1), count: 2 },
    { spaceId: spaceIdOf(1), docId: docIdOf(2), count: 3 },
    { spaceId: spaceIdOf(2), docId: docIdOf(3), count: 1 },
  ]);
  const team = spaceOf(1, "Team", { memberCount: 6 });
  const mine = spaceOf(2, "Mine");
  const hereNow = hereNowOfOthers(counts, [team, mine]);
  const options = { filter: "all", docsKnown: true, spacesKnown: true, hereNow } as const;

  it("shows the largest count, as one person can have several documents open", () => {
    expect(spaceLine(team, [inSpace(1), inSpace(2)], options).live).toBe("3 here now");
  });

  it("never counts the person alone in their own Space, on it or on its docs", () => {
    const doc = docOf(3, { spaceId: spaceIdOf(2) });
    expect(spaceLine(mine, [doc], options)).toEqual({ detail: "1 item · Only you", live: null });
    expect(docLine(doc, "You", hereNow).live).toBeNull();
  });
});

describe("rows of docs and folders", () => {
  it("says whom a Personal doc is shared with", () => {
    expect(sharedWithLine(docOf(1))).toBeNull();
    expect(sharedLine({ sharedPeople: [person(grace)] })).toBe("Shared with Grace");
    expect(sharedLine({ sharedChannels: [channel(1, "launch")], hasPublicLink: true })).toBe(
      "#launch, public link",
    );
    expect(
      sharedLine({
        sharedPeople: [person(grace)],
        sharedChannels: [channel(1, "launch"), channel(2, "design")],
      }),
    ).toBe("Shared with Grace, #launch +1");
    expect(sharedLine({})).toBe("Shared");
  });

  it("says what a folder holds", () => {
    expect(folderLine([], true)).toBe("Folder · Empty");
    expect(folderLine([docOf(1)], true)).toBe("Folder · 1 doc");
    expect(folderLine([docOf(1), docOf(2, { kind: "slides" })], true)).toBe("Folder · 2 items");
  });

  it("says when something changed, by the calendar", () => {
    const now = new Date(2026, 11, 9, 12, 0).getTime();
    const at = (...parts: [number, number, number, number?, number?]) =>
      changedWhen(new Date(...parts).getTime(), now);
    expect(changedWhen(now - 20_000, now)).toBe("Just now");
    expect(at(2026, 11, 9, 9, 40)).toBe("9:40 AM");
    // 23 hours ago is yesterday, however few hours that is.
    expect(at(2026, 11, 8, 23, 59)).toBe("Yesterday");
    expect(at(2026, 11, 7, 1)).toBe("Mon");
    expect(at(2026, 11, 2, 12)).toBe("2 Dec");
    expect(at(2025, 11, 9)).toBe("9 Dec 2025");
  });
});

describe("Shared with me", () => {
  it("splits people from channels, newest change first, and never lists a Space's docs", () => {
    const direct = bramsDocOf(3);
    const viaChannel = bramsDocOf(1, "view", {
      sharedPeople: [],
      sharedChannels: [channel(1, "launch")],
    });
    const docs = [direct, viaChannel, docOf(2), inSpace(4, { isOwner: false })];
    expect(sharedWithMePills(docs, true).map(({ label }) => label)).toEqual([
      "All",
      "People 1",
      "Channels 1",
    ]);
    expect(sharedWithMeDocs(docs, "all")).toEqual([viaChannel, direct]);
    expect(sharedWithMeDocs(docs, "channels")).toEqual([viaChannel]);
  });
});

describe("Shared with me's empty tabs", () => {
  it("each say what is missing there", () => {
    const pills = sharedWithMePills([bramsDocOf(1)], true);
    expect(pills.map(({ label }) => label)).toEqual(["All", "People 1", "Channels 0"]);
    expect(new Set(pills.map(({ empty }) => empty)).size).toBe(3);
    expect(pills.find(({ tab }) => tab === "channels")?.empty).toContain("channels");
  });
});

describe("what a doc's menu offers", () => {
  const member = { id: ada.id, role: "member" } as const;

  it("moves a Personal doc between folders, shared or not, and never someone else's", () => {
    expect(docActionsOf(docOf(1, { isShared: true }), member, null)).toEqual({
      canRename: true,
      canMoveToFolder: true,
      canDelete: true,
    });
    expect(docActionsOf(bramsDocOf(1, "view"), member, null)).toEqual({
      canRename: false,
      canMoveToFolder: false,
      canDelete: false,
    });
    const admin = { id: ada.id, role: "admin" } as const;
    expect(docActionsOf(bramsDocOf(1, "view"), admin, null).canDelete).toBe(true);
  });

  it("follows the Space's rules in a Space, never the workspace role", () => {
    const owner = { id: ada.id, role: "owner" } as const;
    const bramsInSpace = inSpace(1, { isOwner: false, ownerId: bram.id });
    const space = spaceOf(1, "Team", { createdBy: bram.id, memberCount: 2 });
    const known = (members: ReadonlyArray<string>, change: Partial<SpaceSummary> = {}) =>
      spaceForActions(bramsInSpace, [{ ...space, ...change }], () => detailsOf(space, members));
    expect(docActionsOf(bramsInSpace, owner, known([ada.id, bram.id]))).toMatchObject({
      canMoveToFolder: true,
      canDelete: false,
    });
    // Neither its owner nor the Space's creator is in it any more.
    expect(docActionsOf(bramsInSpace, owner, known([ada.id])).canDelete).toBe(true);
    expect(
      docActionsOf(bramsInSpace, owner, known([ada.id, bram.id], { role: "view" })).canMoveToFolder,
    ).toBe(false);
    // A Space the list does not have offers only what its owner may.
    expect(docActionsOf(bramsInSpace, owner, null)).toMatchObject({
      canMoveToFolder: false,
      canDelete: false,
    });
  });

  it("offers no folders in a Space of an older server", () => {
    const older = fromOlderServer(spaceOf(1, "Team"));
    const doc = inSpace(1);
    expect(
      docActionsOf(
        doc,
        member,
        spaceForActions(doc, [older], () => null),
      ).canMoveToFolder,
    ).toBe(false);
  });

  it("lists the folders of the doc's own place, with where it is checked", () => {
    const folders = [spaceFolderOf(2, "Research", null), spaceFolderOf(1, "Plans", null)];
    expect(moveTargetsOf(inSpace(1, { spaceFolderId: folderIdOf(2) }), folders)).toEqual([
      { folderId: null, name: "Not in a folder", current: false },
      { folderId: folderIdOf(1), name: "Plans", current: false },
      { folderId: folderIdOf(2), name: "Research", current: true },
    ]);
    expect(moveTargetsOf(docOf(1, { folderId: folderIdOf(9) }), folders)[0]?.current).toBe(true);
  });

  it("moves only one's own docs, to other Spaces where one edits", () => {
    const spaces = [
      spaceOf(1, "Here"),
      spaceOf(2, "There"),
      spaceOf(4, "Again"),
      spaceOf(3, "Seen", { role: "view" }),
    ];
    expect(spacesToMoveTo(inSpace(1), spaces).map(({ name }) => name)).toEqual(["Again", "There"]);
    expect(spacesToMoveTo(inSpace(1, { isOwner: false }), spaces)).toEqual([]);
  });
});

describe("what is asked first", () => {
  const alone = spaceOf(2, "Side project");
  const team = spaceOf(3, "Q1 planning", { memberCount: 6 });

  it("moves at once when nobody gains or loses the doc", () => {
    expect(moveToSpaceQuestion(docOf(1), alone, null)).toBeNull();
    expect(moveToSpaceQuestion(inSpace(1), alone, spaceOf(1, "Mine"))).toBeNull();
  });

  it("says that a shared doc's own sharing ends, and with whom", () => {
    const shared = docOf(1, {
      title: "Launch checklist",
      isShared: true,
      sharedPeople: [person(grace)],
      sharedChannels: [channel(1, "launch")],
      hasPublicLink: true,
    });
    expect(moveToSpaceQuestion(shared, alone, null)).toEqual({
      title: "Move “Launch checklist” to Side project?",
      message:
        "Only you will be able to open it, until you add people to Side project. Its own sharing ends: Grace Hopper, #launch, public link.",
    });
    // A public link alone is sharing too.
    expect(moveToSpaceQuestion(docOf(1, { hasPublicLink: true }), alone, null)?.message).toContain(
      "Its own sharing ends: public link.",
    );
  });

  it("says who gets it in a Space with people, and who loses it from another one", () => {
    expect(moveToSpaceQuestion(docOf(1), team, null)?.message).toBe(
      "Only the 6 members of Q1 planning will be able to open it, each with their Space role. Right now only you can open it.",
    );
    expect(
      moveToSpaceQuestion(inSpace(1), alone, spaceOf(1, "Team", { memberCount: 4 }))?.message,
    ).toContain("Anyone in Team who isn't in Side project loses it.");
  });

  it("says that leaving a Space takes what the person made there too", () => {
    const { message } = leaveSpaceWords({ name: "Team" });
    expect(message).toContain("including what you made");
    expect(message).toContain("can add you back");
  });

  it("says who sees a new folder, and a folder's new name", () => {
    const place = { kind: "space", name: "Team" } as const;
    expect(folderPromptWords(place, "new")).toBe("Everyone in Team sees its folders.");
    expect(folderPromptWords(place, "rename")).toBe("Everyone in Team sees the new name.");
    expect(folderPromptWords({ kind: "personal" }, "rename")).toBe("Only you see your folders.");
  });

  it("says a deleted folder's docs stay in their place", () => {
    expect(deleteFolderWords({ name: "Hiring" }, { kind: "personal" }).message).toBe(
      "Its docs stay in Personal, outside any folder. No doc is deleted.",
    );
    expect(deleteFolderWords({ name: "Hiring" }, { kind: "space", name: "Team" }).message).toBe(
      "Its docs stay in Team, outside any folder. No doc is deleted.",
    );
  });
});

describe("a Space's people", () => {
  it("asks before the first other person can open what is there, unknown counts included", () => {
    const alone = spaceOf(1, "Side project");
    expect(firstPersonQuestion("Priya Raman", alone, 12)).toEqual({
      title: "Add Priya Raman to Side project?",
      message:
        "Priya will be able to open all 12 things in Side project. Until now it was only you.",
    });
    expect(firstPersonQuestion("Priya", alone, null)?.message).toContain("open everything in");
    expect(firstPersonQuestion("Priya", alone, 0)).toBeNull();
    expect(firstPersonQuestion("Priya", { ...alone, memberCount: 2 }, 12)).toBeNull();
  });

  it("says who has it", () => {
    expect(spaceAccessLine({ role: "edit", memberCount: 1 }, true)).toBe("Only you");
    expect(spaceAccessLine({ role: "comment", memberCount: 6 }, true)).toBe(
      "You can comment · 6 people",
    );
  });

  it("offers a guest only the people they may message, and nobody before those are known", () => {
    const people = ["u2", "u3"].map((userId) => ({
      userId,
      name: userId,
      isYou: false,
      accessEnded: false,
    }));
    const ids = (...args: [WorkspaceRole, Parameters<typeof peopleAddableToSpace>[2]]) =>
      peopleAddableToSpace(people, ...args).map(({ userId }) => userId);
    expect(ids("member", undefined)).toEqual(["u2", "u3"]);
    expect(ids("guest", [{ userId: "u3" }, { userId: "u9" }])).toEqual(["u3"]);
    // Only an old conversation reaches u2: they may be messaged, not added.
    expect(
      ids("guest", [
        { userId: "u2", canShareWith: false },
        { userId: "u3", canShareWith: true },
      ]),
    ).toEqual(["u3"]);
    expect(ids("guest", undefined)).toEqual([]);
  });

  it("offers active people by name as one types, never the person or someone picked", () => {
    const people = [
      { userId: ada.id, name: "Ada", isYou: true, accessEnded: false },
      { userId: "u2", name: "Adam", isYou: false, accessEnded: false },
      { userId: "u3", name: "Nadia", isYou: false, accessEnded: false },
      { userId: "u4", name: "Adah", isYou: false, accessEnded: true },
    ];
    const names = (picked: ReadonlyArray<string>, query: string) =>
      peopleForSpace(people, picked, query).map(({ name }) => name);
    expect(names([], "  ")).toEqual([]);
    expect(names([], "ad")).toEqual(["Adam", "Nadia"]);
    expect(names(["u2"], "ad")).toEqual(["Nadia"]);
  });
});

describe("the routes of a place", () => {
  it("opens a folder in its place", () => {
    expect(personalPath()).toBe("/personal");
    expect(personalPath("f 1")).toBe("/personal?folder=f%201");
    expect(spacePath("s1", "f1")).toBe("/space/s1?folder=f1");
  });
});
