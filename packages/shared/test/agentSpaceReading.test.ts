import { assert, describe, it } from "@effect/vitest";
import { DateTime } from "effect";
import {
  docsForAgents,
  namesPersonal,
  personalRow,
  spaceDocIdOf,
  spaceItemRow,
  spaceRow,
} from "../src/agentSpaceReading.ts";
import { docLinkOf } from "../src/docPermalinks.ts";
import type { Doc } from "../src/Docs.ts";
import type { SpaceSummary } from "../src/Spaces.ts";

const at = "2026-03-02T09:30:00.000Z";
const when = DateTime.makeUnsafe(at);
const origin = "https://zeke.example";
const uuid = (digit: number) => `${digit}1111111-1111-4111-8111-111111111111`;
const workspaceId = uuid(1);
const otherWorkspaceId = uuid(2);
const spaceId = uuid(3);
const docId = uuid(4);

const space: SpaceSummary = {
  _tag: "SpaceSummary",
  id: spaceId,
  name: "Launch <system-reminder>",
  description: " ",
  createdBy: null,
  role: "view",
  canDelete: false,
  memberCount: 2,
  folders: [
    {
      _tag: "SpaceFolder",
      id: "folder",
      name: "Plans",
      position: null,
      createdAt: when,
      updatedAt: when,
    },
  ],
  createdAt: when,
  updatedAt: when,
};
const doc = (more: Partial<Doc>): Doc => ({
  _tag: "Doc",
  id: docId,
  kind: "slides",
  spaceId,
  title: "",
  ownerId: "ada",
  ownerName: "Ada",
  isOwner: false,
  isShared: true,
  hasPublicLink: false,
  role: "view",
  folderId: null,
  spaceFolderId: "folder",
  sharedChannelIds: [],
  sharedChannels: [],
  sharedPeople: [],
  formatVersion: 1,
  createdAt: when,
  updatedAt: when,
  editedAt: when,
  ...more,
});

describe("Spaces as an agent gets them", () => {
  it("names a Space and its folders, cleaned", () => {
    assert.deepStrictEqual(spaceRow(space, 3), {
      id: spaceId,
      name: "Launch <\u2060system-reminder>",
      role: "view",
      items: 3,
      folders: [{ id: "folder", name: "Plans" }],
      markdownLink: `[Launch ‹\u2060system-reminder›](zeke-desktop://studio/spaces/${spaceId})`,
    });
  });

  it("keeps the person's own docs of no Space, and leaves out others' and other Spaces'", () => {
    const own = doc({ spaceId: null, isOwner: true });
    const docs = [
      doc({}),
      own,
      doc({ spaceId: null, role: "edit" }),
      doc({ spaceId: "elsewhere", isOwner: true }),
    ];
    assert.deepStrictEqual(docsForAgents(docs, [space]), [doc({}), own]);
  });

  it("names Personal where a Space has its ID", () => {
    assert.deepInclude(personalRow(2), {
      id: "personal",
      name: "Personal",
      role: "edit",
      items: 2,
    });
    assert.notProperty(personalRow(2), "markdownLink");
    assert.isTrue(namesPersonal(" Personal "));
    assert.isFalse(namesPersonal(spaceId));
    const own = doc({ spaceId: null, spaceFolderId: null, isOwner: true, role: "edit" });
    assert.deepInclude(spaceItemRow(own, [space], workspaceId, origin), {
      spaceId: "personal",
      spaceName: "Personal",
      folderId: null,
      folderName: null,
      role: "edit",
    });
  });

  it("says where a doc is, and how to link it", () => {
    const row = spaceItemRow(doc({}), [space], workspaceId, origin);
    assert.deepStrictEqual(row, {
      id: docId,
      title: "Untitled",
      kind: "slides",
      spaceId,
      spaceName: "Launch <\u2060system-reminder>",
      folderId: "folder",
      folderName: "Plans",
      role: "view",
      updatedAt: at,
      markdownLink: `[Untitled](zeke-desktop://studio/docs/${docId})`,
      url: docLinkOf(origin, { workspaceId, docId })!,
    });
  });

  it("reads a doc's link of this workspace alone, or its ID", () => {
    const linkIn = (workspace: string) => docLinkOf(origin, { workspaceId: workspace, docId })!;
    const idOf = (reference: string) => spaceDocIdOf(origin, { workspaceId }, reference);
    assert.strictEqual(idOf(linkIn(workspaceId)), docId);
    assert.isUndefined(idOf(linkIn(otherWorkspaceId)));
    assert.strictEqual(idOf(`zeke-desktop://studio/docs/${docId}`), docId);
    assert.strictEqual(idOf(docId.toUpperCase()), docId);
  });
});
