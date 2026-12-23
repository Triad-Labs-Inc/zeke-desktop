import type { DocSessionState } from "@zeke/doc-sync";
import { describe, expect, it } from "vitest";
import {
  boardHereLabel,
  boardPlaceLabel,
  docEditorConfig,
  docGoneOf,
  docHistoryAllowed,
  docNoticeOf,
  docPlaceOf,
  docStatusPill,
  docTooLargeNotice,
  docRouteOf,
} from "../src/lib/docScreenModel.ts";
import type { Doc } from "../src/lib/wire.ts";
import { phoneDocNotices } from "../src/state/docSyncController.ts";

const at = "2026-12-12T10:00:00.000Z";

const plans: Doc = {
  _tag: "Doc",
  kind: "doc",
  spaceId: null,
  id: "2f6c1d5e-8a3b-4c7d-9e0f-1a2b3c4d5e6f",
  title: "January board update",
  ownerId: "adaUser01",
  ownerName: "Ada",
  isOwner: true,
  isShared: true,
  hasPublicLink: false,
  role: "edit",
  folderId: null,
  sharedChannelIds: ["c1"],
  sharedChannels: [{ channelId: "c1", name: "launch", role: "edit" }],
  sharedPeople: [],
  formatVersion: 1,
  createdAt: at,
  updatedAt: at,
  editedAt: at,
};

const stateOf = (changes: Partial<DocSessionState> = {}): DocSessionState => ({
  sessionId: "session-1",
  accountId: "ada",
  workspaceId: "w1",
  docId: plans.id,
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
  ...changes,
});

describe("the doc screen's edge states", () => {
  it("says a doc is gone only when access ended or it was deleted, with or without a rescue (M21)", () => {
    expect(docGoneOf(null)).toBeNull();
    expect(docGoneOf(stateOf({ status: "offline" }))).toBeNull();
    expect(docGoneOf(stateOf({ status: "closed" }))).toBeNull();
    expect(docGoneOf(stateOf({ status: "access-ended", hasUnsentRescue: true }))).toEqual({
      why: "access-ended",
      canRescue: true,
    });
    expect(docGoneOf(stateOf({ status: "deleted" }))).toEqual({ why: "deleted", canRescue: false });
  });

  it("shows a doc that ended read only, with no comments and no pill", () => {
    for (const status of ["access-ended", "deleted", "closed"] as const) {
      const state = stateOf({ status, canEdit: false });
      expect(docEditorConfig({ state, doc: plans, meta: "", theme: "light" })).toMatchObject({
        mode: "view",
        showComments: false,
      });
      expect(docStatusPill(state, "comment")).toBeNull();
    }
  });

  it("says nothing at the top of a gone doc: its modal says it", () => {
    expect(
      docNoticeOf(stateOf({ status: "deleted", problem: phoneDocNotices.tooLarge }), "Oops"),
    ).toBeNull();
  });

  it("puts the screen's own problem first, then the sync's, in the phone's words for too large", () => {
    expect(docNoticeOf(stateOf({ problem: phoneDocNotices.tooLarge }), "Rename failed.")).toEqual({
      tone: "problem",
      text: "Rename failed.",
      rescue: false,
    });
    expect(docNoticeOf(stateOf({ problem: phoneDocNotices.tooLarge }), null)?.text).toBe(
      docTooLargeNotice,
    );
    expect(docNoticeOf(null, null)).toBeNull();
  });

  it("never hides Save as a copy behind the screen's own problem when the role drops to view", () => {
    const refused = stateOf({
      role: "view",
      canEdit: false,
      unsentCount: 2,
      unsentConflict: "read-only",
      hasUnsentRescue: true,
      problem: phoneDocNotices.readOnly,
    });
    expect(docNoticeOf(refused, "Couldn't rename this doc.")).toEqual({
      tone: "quiet",
      text: phoneDocNotices.readOnly,
      rescue: true,
    });
    // Nothing unsent: the screen's own problem shows as before.
    expect(
      docNoticeOf({ ...refused, unsentCount: 0, hasUnsentRescue: false }, "Couldn't rename."),
    ).toEqual({ tone: "problem", text: "Couldn't rename.", rescue: false });
  });

  it("offers Version history to an editor only, online, in a doc that has not ended", () => {
    expect(docHistoryAllowed(stateOf(), plans)).toBe(true);
    expect(docHistoryAllowed(stateOf({ status: "connecting" }), plans)).toBe(true);
    expect(docHistoryAllowed(null, plans)).toBe(true);
    expect(docHistoryAllowed(null, undefined)).toBe(false);
    expect(docHistoryAllowed(stateOf({ status: "offline" }), plans)).toBe(false);
    expect(docHistoryAllowed(stateOf({ role: "comment" }), plans)).toBe(false);
    expect(docHistoryAllowed(stateOf({ role: "view" }), plans)).toBe(false);
    expect(docHistoryAllowed(stateOf({ status: "access-ended" }), plans)).toBe(false);
    // Too large still lets an editor see older versions (M22 keeps `···`).
    expect(docHistoryAllowed(stateOf({ canEdit: false }), plans)).toBe(true);
  });

  it("says where the doc lives, for the meta line and a version's preview", () => {
    expect(docPlaceOf(plans)).toBe("# launch");
    expect(docPlaceOf({ ...plans, sharedChannels: [], isShared: false })).toBe("Private");
    expect(docPlaceOf({ ...plans, sharedChannels: [], isOwner: false })).toBe("Shared by Ada");
  });
});

describe("the doc route", () => {
  it("opens the listed or answered kind, and records it as opened", () => {
    expect(docRouteOf("slides", { status: "asking" })).toEqual({
      editor: "slides",
      opened: "slides",
    });
    expect(docRouteOf(undefined, { status: "known", kind: "sheets" })).toEqual({
      editor: "sheets",
      opened: "sheets",
    });
  });

  it("opens a doc gone for the person on the prose screen, recording no open", () => {
    expect(docRouteOf(undefined, { status: "gone" })).toEqual({ editor: "doc", opened: undefined });
  });

  it("opens nothing while the kind is asked or could not be read", () => {
    expect(docRouteOf(undefined, { status: "asking" })).toEqual({
      editor: undefined,
      opened: undefined,
    });
    expect(docRouteOf(undefined, { status: "failed", problem: "Offline" })).toEqual({
      editor: undefined,
      opened: undefined,
    });
  });
});

describe("a whiteboard's header", () => {
  it("counts the person among those here, and names its Space", () => {
    expect(boardHereLabel([])).toBeNull();
    expect(boardHereLabel([{}])).toBe("2 here");
    const spaces = [{ id: "s1", name: "Q1 planning" }];
    expect(boardPlaceLabel({ spaceId: "s1" }, spaces)).toBe("Q1 planning");
    expect(boardPlaceLabel({ spaceId: null }, spaces)).toBe("");
    expect(boardPlaceLabel(undefined, spaces)).toBe("");
  });

  it("opens in its own editor, from the list or a link", () => {
    expect(docRouteOf("whiteboard", { status: "asking" }).editor).toBe("whiteboard");
    expect(docRouteOf(undefined, { status: "known", kind: "whiteboard" })).toEqual({
      editor: "whiteboard",
      opened: "whiteboard",
    });
  });
});
