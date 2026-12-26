import { describe, expect, it } from "vitest";
import {
  docActionsOf,
  docsTree,
  isSharedByYou,
  personalAccessLine,
  sharedFromWords,
  sharedWithMeOf,
  sharedWithWords,
  spaceMarkOf,
} from "../src/renderer/lib/docsSidebar.ts";
import { docsForNotesSpace, notesAudience } from "../src/renderer/lib/conversationDocs.ts";
import { parseDocsSidebarPreferences } from "../src/renderer/lib/docsSidebarPreferences.ts";
import {
  docsOfPersonalTab,
  firstPeopleQuestion,
  homeRows,
  peopleAddableToSpace,
  personalTabs,
} from "../src/renderer/lib/spaces.ts";
import { fakeDoc, fakeFolder } from "./fakeDocs.ts";

const launch = { channelId: "c-launch", name: "launch", role: "comment" as const };
const design = { channelId: "c-design", name: "design", role: "view" as const };
const priya = { userId: "u-priya", name: "Priya Raman", role: "edit" as const };
const jonah = { userId: "u-jonah", name: "Jonah Okafor", role: "view" as const };
const ada = { userId: "u-ada", name: "Ada Lovelace", role: "view" as const };

const notes = fakeDoc("notes", "My notes");
const checklist = fakeDoc("checklist", "Launch checklist", {
  isShared: true,
  hasPublicLink: true,
  sharedChannels: [launch],
  folderId: "f-hiring",
});
const linkOnly = fakeDoc("link", "Press kit", { hasPublicLink: true });
const talk = fakeDoc("talk", "Talk", { kind: "slides" });
const theirs = { isOwner: false, isShared: true, ownerId: "u-dev", ownerName: "Dev Shah" };
const inChannel = fakeDoc("in-channel", "Announcement", { ...theirs, sharedChannels: [launch] });
const toMe = fakeDoc("to-me", "Offer letter", { ...theirs, sharedPeople: [ada] });

const space = (id: string, name: string, memberCount = 1) => ({
  id,
  name,
  role: "edit" as const,
  memberCount,
});
const ids = (docs: ReadonlyArray<{ readonly id: string }>) => docs.map((doc) => doc.id);

const labels = (docs: Parameters<typeof personalTabs>[0]) =>
  personalTabs(docs).map(({ label, count }) => `${label} ${count}`);
const person = (userId: string) => ({ userId, name: userId, isYou: false, accessEnded: false });

describe("the one list of Spaces", () => {
  it("gives every doc one home: Personal and its folders, its Space, Shared with me, or unplaced", () => {
    const inSpace = fakeDoc("in-space", "Plan", { spaceId: "s-q1", isShared: true });
    // The person's own, in a Space the list has not heard of: never in Personal.
    const early = fakeDoc("early", "Early", { spaceId: "s-new", isShared: true });
    const lostFolder = fakeDoc("lost-folder", "Orphan", { folderId: "f-gone" });
    const all = [notes, inSpace, checklist, early, lostFolder, inChannel, toMe];
    const tree = docsTree(
      all,
      [fakeFolder("f-z", "Zoo"), fakeFolder("f-hiring", "Hiring")],
      [space("s-side", "Side project"), space("s-q1", "Q1 planning")],
    );
    expect(ids(tree.personal.docs)).toEqual(["notes", "lost-folder"]);
    // Shared with a channel and by link, it stays in its owner's folder.
    expect(tree.personal.folders.map(({ folder, docs }) => [folder.name, ids(docs)])).toEqual([
      ["Hiring", ["checklist"]],
      ["Zoo", []],
    ]);
    expect(tree.spaces.map(({ space: { name }, docs }) => [name, ids(docs)])).toEqual([
      ["Q1 planning", ["in-space"]],
      ["Side project", []],
    ]);
    expect(ids(tree.unplaced)).toEqual(["early"]);
    expect(ids(sharedWithMeOf(all, "all"))).toEqual(["in-channel", "to-me"]);
  });

  it("marks a Space with a lock, its people, or what the person may do", () => {
    expect(spaceMarkOf(space("s", "Side project"))).toEqual({ kind: "only-you" });
    expect(spaceMarkOf(space("s", "Q1", 6))).toEqual({ kind: "people", count: 6 });
    expect(spaceMarkOf({ role: "comment", memberCount: 6 })).toEqual({
      kind: "role",
      words: "Can comment",
    });
  });

  it("lets the owner put a shared doc in a folder, but not one in a Space or someone else's", () => {
    expect(docActionsOf(checklist, "member").canMove).toBe(true);
    expect(docActionsOf({ ...notes, spaceId: "s-q1" }, "member").canMove).toBe(false);
    expect(docActionsOf(toMe, "owner").canMove).toBe(false);
  });

  it("keeps folders closed before this version closed, and Personal open", () => {
    const stored = JSON.stringify({ closedFolders: ["f-hiring"], closedChannels: ["c-launch"] });
    expect(parseDocsSidebarPreferences(stored)).toEqual({
      closedFolders: ["f-hiring"],
      personalClosed: false,
    });
    expect(parseDocsSidebarPreferences('{"personalClosed":true}').personalClosed).toBe(true);
    expect(parseDocsSidebarPreferences("nonsense").personalClosed).toBe(false);
  });
});

describe("Personal", () => {
  it("says who can open it, a public link alone counting as shared", () => {
    expect(personalAccessLine([notes, talk])).toBe("Only you");
    expect(personalAccessLine([notes, linkOnly])).toBe("Only you, except 1 doc you shared");
    expect(personalAccessLine([checklist, linkOnly])).toBe("Only you, except 2 docs you shared");
    // In a Space, a doc is shared by its Space.
    expect(isSharedByYou(fakeDoc("d", "Plan", { spaceId: "s", isShared: true }))).toBe(false);
  });

  it("has Whiteboards only once there is one, and Shared by you always", () => {
    const docs = [notes, checklist, linkOnly, talk];
    expect(labels(docs)).toEqual(["All 4", "Docs 3", "Slides 1", "Sheets 0", "Shared by you 2"]);
    expect(labels([fakeDoc("b", "Board", { kind: "whiteboard" })])).toContain("Whiteboards 1");
    expect(ids(docsOfPersonalTab(docs, "shared"))).toEqual(["checklist", "link"]);
    expect(ids(docsOfPersonalTab(docs, "slides"))).toEqual(["talk"]);
  });

  it("names whom a doc is shared with: people, channels, the link, then how many more", () => {
    expect(sharedWithWords(notes)).toEqual({ names: "Only you", more: 0 });
    expect(sharedWithWords(checklist)).toEqual({ names: "#launch, public link", more: 0 });
    expect(sharedWithWords(linkOnly)).toEqual({ names: "public link", more: 0 });
    expect(
      sharedWithWords({ ...checklist, sharedPeople: [jonah, priya], sharedChannels: [launch] }),
    ).toEqual({ names: "Jonah Okafor, Priya Raman", more: 2 });
    // On a list, but of nobody that is left (a deleted channel).
    expect(sharedWithWords({ ...notes, isShared: true })).toEqual({ names: "Shared", more: 0 });
  });
});

describe("Shared with me", () => {
  it("says who a doc came from and through which channel, a direct share first", () => {
    expect(sharedFromWords(toMe)).toBe("Dev Shah");
    expect(sharedFromWords(inChannel)).toBe("Dev, in #launch");
    expect(sharedFromWords({ ...inChannel, sharedChannels: [launch, design] })).toBe(
      "Dev, in #launch +1",
    );
    expect(sharedFromWords({ ...inChannel, sharedPeople: [ada] })).toBe("Dev Shah");
  });

  it("splits by how they came, one that came both ways in both, none lost", () => {
    const both = { ...inChannel, id: "both", sharedPeople: [ada] };
    const unnamed = { ...toMe, id: "unnamed", sharedPeople: [] };
    const docs = [notes, inChannel, toMe, both, unnamed];
    expect(ids(sharedWithMeOf(docs, "people"))).toEqual(["to-me", "both", "unnamed"]);
    expect(ids(sharedWithMeOf(docs, "channels"))).toEqual(["in-channel", "both"]);
  });
});

describe("a home's rows and questions", () => {
  it("orders by newest edit or name, and narrows by title in any case", () => {
    const older = fakeDoc("a", "Alpha", { editedAt: "2026-12-01T10:00:00.000Z" });
    const newer = fakeDoc("b", "beta", { editedAt: "2026-12-09T10:00:00.000Z" });
    expect(ids(homeRows([older, newer], { sort: "edited", query: "" }))).toEqual(["b", "a"]);
    expect(ids(homeRows([newer, older], { sort: "name", query: "" }))).toEqual(["a", "b"]);
    expect(ids(homeRows([older, newer], { sort: "edited", query: " BET " }))).toEqual(["b"]);
  });

  it("names who joins a Space first and how many things they will open", () => {
    expect(firstPeopleQuestion(["Priya Raman"], 12, "Side project")).toEqual({
      title: "Add Priya Raman to Side project?",
      description:
        "Priya will be able to open all 12 things in Side project. Until now it was only you.",
    });
    expect(firstPeopleQuestion(["Priya Raman", "Jonah Okafor"], 1, "Side").description).toContain(
      "Priya and Jonah will be able to open the 1 thing in Side.",
    );
    expect(firstPeopleQuestion(["A", "B", "C"], null, "Side").description).toContain(
      "These 3 people will be able to open everything in Side.",
    );
  });

  it("offers a guest only the people they may message, and nobody until those are known", () => {
    const people = [person("u-priya"), person("u-dev")];
    expect(peopleAddableToSpace(people, "member", undefined)).toEqual(people);
    expect(peopleAddableToSpace(people, "guest", undefined)).toEqual([]);
    expect(peopleAddableToSpace(people, "guest", [{ userId: "u-dev" }])).toEqual([people[1]]);
    // Priya is only in an old conversation with them: the server would refuse her.
    expect(
      peopleAddableToSpace(people, "guest", [
        { userId: "u-priya", canShareWith: false },
        { userId: "u-dev", canShareWith: true },
      ]),
    ).toEqual([people[1]]);
  });
});

describe("the notes' own docs", () => {
  it("lists a doc with only a public link as shared, and names the link", () => {
    const { privateRows, sharedRows } = docsForNotesSpace([notes, linkOnly, checklist]);
    expect(privateRows.map(({ doc, audience }) => [doc.id, audience])).toEqual([
      ["notes", "Only you"],
    ]);
    expect(sharedRows.map(({ doc, audience }) => [doc.id, audience])).toEqual([
      ["link", "Public link"],
      ["checklist", "#launch, public link"],
    ]);
    expect(notesAudience({ ...checklist, hasPublicLink: false })).toBe("#launch");
  });
});
