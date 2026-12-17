import { Option, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { Doc, DocDetails } from "../src/Docs.ts";
import { SearchDocHit, workspaceSearchPath } from "../src/Search.ts";
import {
  CreateSpaceRequest,
  docSpacePlacePath,
  spaceDocsPath,
  spaceLeavePath,
  spaceMemberPath,
  spaceMembersPath,
  spaceFirstMembersMax,
  spacePath,
  workspaceSpacesPath,
} from "../src/Spaces.ts";

const at = "2026-12-01T12:00:00.000Z";

/** A `Doc` as a server from before doc kinds and Spaces answered it, or the desktop cached it. */
const docBeforeKinds = {
  _tag: "Doc",
  id: "doc-1",
  title: "Plan",
  ownerId: "ada",
  ownerName: "Ada",
  isOwner: true,
  isShared: false,
  hasPublicLink: false,
  role: "edit",
  folderId: null,
  sharedChannelIds: [],
  sharedChannels: [],
  sharedPeople: [],
  formatVersion: 1,
  createdAt: at,
  updatedAt: at,
  editedAt: at,
};

describe("doc kinds and Spaces on the wire", () => {
  it("read a doc from before kinds as a prose doc outside any Space", () => {
    const doc = Schema.decodeUnknownSync(Doc)(docBeforeKinds);
    expect(doc.kind).toBe("doc");
    expect(doc.spaceId).toBeNull();
    const inSpace = Schema.decodeUnknownSync(Doc)({
      ...docBeforeKinds,
      kind: "slides",
      spaceId: "space-1",
    });
    expect(inSpace.kind).toBe("slides");
    expect(inSpace.spaceId).toBe("space-1");
    expect(
      Option.isNone(Schema.decodeUnknownOption(Doc)({ ...docBeforeKinds, kind: "video" })),
    ).toBe(true);
  });

  it("read a doc from before its latest editor was sent as naming nobody", () => {
    const doc = Schema.decodeUnknownSync(Doc)(docBeforeKinds);
    expect("editedBy" in doc).toBe(false);
    expect(Schema.encodeSync(Doc)(doc)).not.toHaveProperty("editedBy");
    const edited = Schema.decodeUnknownSync(Doc)({
      ...docBeforeKinds,
      editedBy: { userId: "bram", name: "Bram" },
    });
    expect(edited.editedBy).toEqual({ userId: "bram", name: "Bram" });
    expect(
      Schema.decodeUnknownSync(Doc)({ ...docBeforeKinds, editedBy: null }).editedBy,
    ).toBeNull();
    expect(
      Option.isNone(Schema.decodeUnknownOption(Doc)({ ...docBeforeKinds, editedBy: "bram" })),
    ).toBe(true);
  });

  it("read a channel entry with or without who is in the channel", () => {
    const details = {
      ...docBeforeKinds,
      _tag: "DocDetails",
      ownerImage: null,
      publicLink: null,
      entries: [{ kind: "channel", channelId: "c1", name: "launch", role: "view" }],
    };
    const older = Schema.decodeUnknownSync(DocDetails)(details);
    expect(older.entries[0]).toEqual({
      kind: "channel",
      channelId: "c1",
      name: "launch",
      role: "view",
    });
    const newer = Schema.decodeUnknownSync(DocDetails)({
      ...details,
      entries: [{ ...details.entries[0], memberIds: ["ada", "bram"] }],
    });
    expect(newer.entries[0]).toEqual({
      kind: "channel",
      channelId: "c1",
      name: "launch",
      role: "view",
      memberIds: ["ada", "bram"],
    });
  });

  it("read a search hit from before kinds as a prose doc", () => {
    const hit = Schema.decodeUnknownSync(SearchDocHit)({
      _tag: "SearchDocHit",
      docId: "00000000-0000-4000-8000-000000000001",
      title: "Plan",
      ownerId: "ada",
      ownerName: "Ada",
      isOwner: true,
      isShared: false,
      role: "edit",
      sharedChannelNames: [],
      excerpt: "",
      excerptCutBefore: false,
      excerptCut: false,
      editedAt: at,
      updatedAt: at,
    });
    expect(hit.docKind).toBe("doc");
    expect(hit.spaceId).toBeNull();
  });

  it("name kinds in a search only when the client asks", () => {
    expect(workspaceSearchPath("w", { q: "a", tab: "docs" })).toBe(
      "/api/workspaces/w/search?q=a&tab=docs",
    );
    expect(workspaceSearchPath("w", { q: "a", tab: "docs", kinds: ["doc", "slides"] })).toBe(
      "/api/workspaces/w/search?q=a&tab=docs&kinds=doc%2Cslides",
    );
  });

  it("address Spaces under their workspace, each id in its own segment", () => {
    expect(workspaceSpacesPath("w")).toBe("/api/workspaces/w/spaces");
    expect(spacePath("w", "s/1")).toBe("/api/workspaces/w/spaces/s%2F1");
    expect(spaceDocsPath("w", "s")).toBe("/api/workspaces/w/spaces/s/docs");
    expect(spaceMembersPath("w", "s")).toBe("/api/workspaces/w/spaces/s/members");
    expect(spaceMemberPath("w", "s", "u")).toBe("/api/workspaces/w/spaces/s/members/u");
    expect(spaceLeavePath("w", "s")).toBe("/api/workspaces/w/spaces/s/leave");
    expect(docSpacePlacePath("w", "d")).toBe("/api/workspaces/w/docs/d/space");
  });
});

describe("CreateSpaceRequest", () => {
  const decode = Schema.decodeUnknownOption(CreateSpaceRequest);

  it("takes first members with one role, and stays valid without them", () => {
    expect(Option.getOrThrow(decode({ name: "Launch" }))).toEqual({ name: "Launch" });
    expect(
      Option.getOrThrow(
        decode({ name: "Launch", members: { userIds: ["bram", "cleo"], role: "comment" } }),
      ),
    ).toEqual({ name: "Launch", members: { userIds: ["bram", "cleo"], role: "comment" } });
  });

  it("refuses a role that is not a doc role, or too many first members", () => {
    expect(Option.isNone(decode({ name: "Launch", members: { userIds: [], role: "owner" } }))).toBe(
      true,
    );
    const tooMany = Array.from({ length: spaceFirstMembersMax + 1 }, (_, index) => `u${index}`);
    expect(
      Option.isNone(decode({ name: "Launch", members: { userIds: tooMany, role: "view" } })),
    ).toBe(true);
  });
});
