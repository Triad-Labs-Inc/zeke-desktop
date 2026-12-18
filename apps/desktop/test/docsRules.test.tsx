import { describe, expect, it } from "vitest";
import { docNoticeOf } from "../src/renderer/components/doc-banners.tsx";
import { syncWordOf } from "../src/renderer/components/doc-save-word.tsx";
import type { DocSessionState } from "../src/docsIpc.ts";
import { docCapabilitiesOf } from "../src/renderer/lib/docCapabilities.ts";
import { docActionsOf, docsTree, docTitleOf, shownRows } from "../src/renderer/lib/docsSidebar.ts";
import { parseDocsSidebarPreferences } from "../src/renderer/lib/docsSidebarPreferences.ts";
import { fakeDoc, fakeFolder } from "./fakeDocs.ts";

const sharedDoc = (id: string, sharedChannelIds: ReadonlyArray<string> = []) =>
  fakeDoc(id, id, { isOwner: false, isShared: true, sharedChannelIds });

const state = (overrides: Partial<DocSessionState> = {}): DocSessionState => ({
  sessionId: "s-1",
  accountId: "a",
  workspaceId: "w",
  docId: "d",
  status: "live",
  role: "edit",
  canEdit: true,
  unsupportedFormat: false,
  synced: true,
  unsentCount: 0,
  unsentConflict: null,
  hasUnsentRescue: false,
  problem: null,
  sizeLimit: "under",
  ...overrides,
});

const bodyMode = (overrides: Partial<DocSessionState> | null) =>
  docCapabilitiesOf(overrides === null ? null : state(overrides), "edit").bodyMode;

const snapshot = (overrides: Partial<DocSessionState> | null) => ({
  ydoc: null,
  state: overrides === null ? null : state(overrides),
  error: null,
  people: [],
});

describe("docsTree", () => {
  it("files Private docs under their folders and Shared ones under the channels seen", () => {
    const tree = docsTree(
      [
        fakeDoc("p-top", "Top"),
        fakeDoc("p-in", "In", { folderId: "f-b" }),
        fakeDoc("p-gone-folder", "Lost", { folderId: "f-gone" }),
        sharedDoc("s-two", ["c-a", "c-b"]),
        sharedDoc("s-people"),
        sharedDoc("s-hidden", ["c-unknown"]),
        sharedDoc("s-b", ["c-b"]),
        // Owned and shared: Shared, never in a folder.
        fakeDoc("mine-shared", "Mine", {
          isShared: true,
          folderId: "f-b",
          sharedChannelIds: ["c-a"],
        }),
      ],
      [fakeFolder("f-b", "beta"), fakeFolder("f-a", "Alpha")],
      [
        { id: "c-b", name: "b", visibility: "public" },
        { id: "c-a", name: "a", visibility: "private" },
      ],
      [],
    );
    expect(tree.privateDocs.map((doc) => doc.id)).toEqual(["p-top", "p-gone-folder"]);
    expect(
      tree.folders.map(({ folder, docs }) => [folder.name, docs.map((doc) => doc.id)]),
    ).toEqual([
      ["Alpha", []],
      ["beta", ["p-in"]],
    ]);
    expect(tree.peopleDocs.map((doc) => doc.id)).toEqual(["s-people", "s-hidden"]);
    expect(
      tree.channelGroups.map(({ channel, docs }) => [channel.id, docs.map((doc) => doc.id)]),
    ).toEqual([
      ["c-a", ["s-two", "mine-shared"]],
      ["c-b", ["s-two", "s-b"]],
    ]);
    expect(tree.newestPrivate?.id).toBe("p-top");
    expect(tree.newestShared?.id).toBe("s-two");
  });

  it("puts a doc shared with people only right under Shared, never under a DM", () => {
    const person = { userId: "u-priya", name: "Priya Raman", role: "edit" as const };
    const tree = docsTree(
      [
        fakeDoc("person-and-channel", "Both", {
          isShared: true,
          sharedChannelIds: ["c-a"],
          sharedChannels: [{ channelId: "c-a", name: "a", role: "view" }],
          sharedPeople: [person],
        }),
        fakeDoc("person-only", "Person", { isShared: true, sharedPeople: [person] }),
      ],
      [],
      [{ id: "c-a", name: "a", visibility: "public" }],
      [],
    );
    expect(tree.peopleDocs.map((doc) => doc.id)).toEqual(["person-only"]);
    expect(
      tree.channelGroups.map(({ channel, docs }) => [channel.id, docs.map((doc) => doc.id)]),
    ).toEqual([["c-a", ["person-and-channel"]]]);
  });

  it("shows five rows before N more", () => {
    const rows = [1, 2, 3, 4, 5, 6, 7];
    expect(shownRows(rows, false)).toEqual({ shown: [1, 2, 3, 4, 5], more: 2 });
    expect(shownRows(rows, true)).toEqual({ shown: rows, more: 0 });
    expect(shownRows([1, 2, 3, 4, 5], false)).toEqual({ shown: [1, 2, 3, 4, 5], more: 0 });
  });

  it("calls an empty title Untitled", () => {
    expect(docTitleOf("  ")).toBe("Untitled");
    expect(docTitleOf("Plan")).toBe("Plan");
  });
});

describe("docActionsOf", () => {
  it("lets editors rename, owners move Private docs, and owners or admins delete", () => {
    expect(docActionsOf(fakeDoc("d", "d"), "member")).toEqual({
      canRename: true,
      canMove: true,
      canDelete: true,
    });
    expect(docActionsOf({ ...sharedDoc("s"), role: "view" }, "member")).toEqual({
      canRename: false,
      canMove: false,
      canDelete: false,
    });
    expect(docActionsOf({ ...sharedDoc("s"), role: "view" }, "admin").canDelete).toBe(true);
    expect(docActionsOf({ ...sharedDoc("s"), role: "view" }, "owner").canDelete).toBe(true);
    expect(docActionsOf({ ...sharedDoc("s"), role: "edit" }, "guest")).toEqual({
      canRename: true,
      canMove: false,
      canDelete: false,
    });
  });
});

describe("parseDocsSidebarPreferences", () => {
  it("keeps the ids it can read and opens everything else", () => {
    expect(parseDocsSidebarPreferences(null)).toEqual({ closedFolders: [], closedChannels: [] });
    expect(parseDocsSidebarPreferences("not json")).toEqual({
      closedFolders: [],
      closedChannels: [],
    });
    expect(
      parseDocsSidebarPreferences(
        JSON.stringify({ closedFolders: ["f", "f", 3], closedChannels: "c" }),
      ),
    ).toEqual({ closedFolders: ["f"], closedChannels: [] });
  });
});

describe("what an open doc allows and says", () => {
  it("edits only with edit, a known format and a live doc", () => {
    expect(bodyMode(null)).toBe("view");
    expect(bodyMode({})).toBe("edit");
    expect(bodyMode({ canEdit: false })).toBe("view");
    expect(bodyMode({ role: "comment", canEdit: false })).toBe("comment");
    expect(bodyMode({ role: "view", canEdit: false })).toBe("view");
    expect(bodyMode({ unsupportedFormat: true })).toBe("view");
    expect(bodyMode({ status: "access-ended" })).toBe("view");
    expect(bodyMode({ role: "comment", status: "deleted" })).toBe("view");
  });

  it("lets the title change only for an editor of a live doc, from the list until it opens", () => {
    expect(docCapabilitiesOf(null, "edit").titleEditable).toBe(true);
    expect(docCapabilitiesOf(null, "view").titleEditable).toBe(false);
    expect(docCapabilitiesOf(null, undefined).titleEditable).toBe(false);
    expect(docCapabilitiesOf(state(), "view").titleEditable).toBe(true);
    expect(docCapabilitiesOf(state({ role: "view" }), "edit").titleEditable).toBe(false);
    expect(docCapabilitiesOf(state({ unsupportedFormat: true }), "edit").titleEditable).toBe(false);
    expect(docCapabilitiesOf(state({ status: "closed" }), "edit").titleEditable).toBe(false);
  });

  it("shows a role chip only to who may view or comment, or in a newer format", () => {
    expect(docCapabilitiesOf(state(), "edit").roleChip).toBeNull();
    expect(docCapabilitiesOf(null, "comment").roleChip).toBe("comment");
    expect(docCapabilitiesOf(state({ role: "view" }), "edit").roleChip).toBe("view");
    expect(docCapabilitiesOf(state({ unsupportedFormat: true }), "edit").roleChip).toBe("view");
  });

  it("is gone only when ended with nothing to rescue", () => {
    expect(docCapabilitiesOf(null, "edit").gone).toBeNull();
    expect(docCapabilitiesOf(state({ status: "deleted" }), "edit").gone).toBe("deleted");
    expect(docCapabilitiesOf(state({ status: "access-ended" }), "edit").gone).toBe("access-ended");
    expect(docCapabilitiesOf(state({ status: "closed" }), "edit").gone).toBeNull();
    expect(
      docCapabilitiesOf(state({ status: "deleted", hasUnsentRescue: true }), "edit").gone,
    ).toBeNull();
  });

  it("says one thing at a time above the doc", () => {
    expect(docNoticeOf(snapshot({}))).toBeNull();
    expect(docNoticeOf({ ydoc: null, state: null, error: "Nope.", people: [] })).toEqual({
      kind: "error",
      text: "Nope.",
    });
    expect(docNoticeOf(snapshot({ status: "deleted", hasUnsentRescue: true }))).toEqual({
      kind: "rescue",
      why: "deleted",
    });
    expect(docNoticeOf(snapshot({ unsentConflict: "read-only" }))).toEqual({
      kind: "rescue",
      why: "read-only",
    });
    expect(docNoticeOf(snapshot({ status: "access-ended" }))).toEqual({
      kind: "gone",
      status: "access-ended",
    });
    expect(docNoticeOf(snapshot({ unsupportedFormat: true }))).toEqual({ kind: "unsupported" });
    expect(docNoticeOf(snapshot({ problem: "Too large." }))).toEqual({
      kind: "problem",
      text: "Too large.",
    });
  });

  it("stays quiet about syncing unless offline, saving or paused", () => {
    expect(syncWordOf(null)).toBeNull();
    expect(syncWordOf(state())).toBeNull();
    expect(syncWordOf(state({ unsentCount: 2 }))).toBe("Saving…");
    expect(syncWordOf(state({ status: "connecting", unsentCount: 2 }))).toBeNull();
    expect(syncWordOf(state({ status: "offline", unsentCount: 2 }))).toBe("Offline");
    expect(syncWordOf(state({ unsentConflict: "read-only" }))).toBe("Sync paused");
    expect(syncWordOf(state({ status: "deleted", unsentCount: 2 }))).toBeNull();
  });
});
