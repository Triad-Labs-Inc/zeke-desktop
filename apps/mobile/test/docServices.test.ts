import type { DocSessionState } from "@zeke/doc-sync";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { ApiResult } from "../src/lib/apiClient.ts";
import { type DocPlace, openCacheDb } from "../src/lib/cacheDb.ts";
import {
  docEditorConfig,
  docMetaOf,
  docStatusPill,
  renamedTitle,
} from "../src/lib/docScreenModel.ts";
import type { Doc, DocDetails } from "../src/lib/wire.ts";
import { createDocServices } from "../src/state/docServices.ts";
import type { DocSyncListener } from "../src/state/docSyncController.ts";
import type { WorkspaceBinding } from "../src/state/workspaceController.ts";
import { fakeDocSockets, helloFrame } from "./docFakes.ts";
import { acmeWorkspace, fakeAppActivity, fakeClock, nodeSqliteDriver, settle } from "./fakes.ts";

const docId = "2f6c1d5e-8a3b-4c7d-9e0f-1a2b3c4d5e6f";
const binding: WorkspaceBinding = {
  accountId: "ada",
  workspaceId: acmeWorkspace.id,
  token: "session-secret",
};
const place: DocPlace = { accountId: "ada", workspaceId: acmeWorkspace.id, docId };

const plans: Doc = {
  _tag: "Doc",
  id: docId,
  title: "Fernhill launch plan",
  ownerId: "adaUser01",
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
  createdAt: "2026-12-12T10:00:00.000Z",
  updatedAt: "2026-12-12T10:00:00.000Z",
  editedAt: "2026-12-12T10:00:00.000Z",
};

const listener: DocSyncListener = {
  snapshot: () => undefined,
  update: () => undefined,
  state: () => undefined,
  presence: () => undefined,
  cursor: () => undefined,
};

const noop = () => undefined;

/** A promise the test resolves when it chooses. */
const gate = () => {
  let open: () => void = noop;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
};

const setup = async (options: { readonly slowDocList?: Promise<void> } = {}) => {
  const cache = await openCacheDb(nodeSqliteDriver());
  const slowDocList = options.slowDocList;
  // The doc's sync reads the docs list last of the cache: held here, the doc is still opening.
  const served: typeof cache =
    slowDocList === undefined
      ? cache
      : {
          ...cache,
          loadDocList: async (...args) => {
            await slowDocList;
            return cache.loadDocList(...args);
          },
        };
  const clock = fakeClock();
  const sockets = fakeDocSockets({ autoPong: true });
  const sessionEnded: Array<string> = [];
  let renamed: ApiResult<Doc> = { ok: true, value: { ...plans, title: "Fernhill plan v2" } };
  const docs = createDocServices({
    serverOrigin: "https://work.zeke.so",
    api: {
      checkDocLive: () =>
        Promise.resolve({
          ok: true,
          value: { _tag: "DocLiveChecked", role: "edit", formatVersion: 1 },
        }),
      createDoc: () => Promise.resolve({ ok: true, value: plans }),
      deleteDoc: () => Promise.resolve({ ok: true, value: { _tag: "DocDeleted", id: docId } }),
      renameDoc: () => Promise.resolve(renamed),
      getDocDetails: () => Promise.resolve({ ok: false, error: { kind: "unauthorized" } }),
    },
    cache: () => served,
    openSocket: sockets.openSocket,
    appActivity: fakeAppActivity().activity,
    setTimer: clock.setTimer,
    random: () => 0.5,
    now: clock.now,
    newId: () => "session-1",
    onSessionEnded: (accountId) => sessionEnded.push(accountId),
  });
  return {
    cache,
    clock,
    sockets,
    docs,
    sessionEnded,
    refuseRename: (result: ApiResult<Doc>) => {
      renamed = result;
    },
  };
};

/** Opens the doc and types one edit into it, as its editor would. */
const openAndEdit = async (context: Awaited<ReturnType<typeof setup>>) => {
  const opened = await context.docs.openDoc({ docId, listener });
  if (opened === null) throw new Error("The doc did not open.");
  await settle();
  const socket = context.sockets.last();
  socket.open();
  socket.receive(helloFrame("edit"));
  await settle();
  const ydoc = new Y.Doc();
  let edit: Uint8Array = new Uint8Array();
  ydoc.on("update", (update: Uint8Array) => {
    edit = update;
  });
  ydoc.getText("t").insert(0, "Kestrel");
  opened.applyLocalUpdate(edit);
  await settle();
  return opened;
};

describe("doc services", () => {
  it("opens nothing until a workspace is bound, then gives the room only the binding's token", async () => {
    const context = await setup();
    expect(await context.docs.openDoc({ docId, listener })).toBeNull();
    context.docs.bind(binding);
    const opened = await context.docs.openDoc({ docId, listener });
    await settle();
    expect(opened?.state()).toMatchObject({ workspaceId: acmeWorkspace.id });
    expect(context.sockets.last().token).toBe("session-secret");
  });

  it("closes open docs, writing their copies, when the workspace changes", async () => {
    const context = await setup();
    context.docs.bind(binding);
    await openAndEdit(context);
    context.docs.bind({ ...binding, workspaceId: "another-workspace" });
    await context.docs.closeAll(true);
    const cached = await context.cache.loadCachedDoc(place);
    expect(cached.unsent).toHaveLength(1);
    expect(cached.snapshot).toBeDefined();
    expect(context.sockets.last().closedWith).toBeDefined();
  });

  it("closes open docs without writing when the cache is about to be cleared", async () => {
    const context = await setup();
    context.docs.bind(binding);
    const opened = await openAndEdit(context);
    const before = await context.cache.loadCachedDoc(place);
    await context.docs.closeAll(false);
    expect(opened.state().status).toBe("closed");
    const after = await context.cache.loadCachedDoc(place);
    expect(after.snapshot).toEqual(before.snapshot);
  });

  it("closes a doc still opening when signing out, so nothing is written after the cache is cleared", async () => {
    const slow = gate();
    const context = await setup({ slowDocList: slow.opened });
    await context.cache.saveDocSnapshot(place, Y.encodeStateAsUpdate(new Y.Doc()), 1);
    context.docs.bind(binding);
    const opening = context.docs.openDoc({ docId, listener });
    await settle();

    // Signing out: the docs close first, then the token goes, then the cache is cleared.
    let closed = false;
    const closingAll = context.docs.closeAll(false).then(() => {
      closed = true;
    });
    context.docs.bind(null);
    await settle();
    expect(closed).toBe(false);

    slow.open();
    await closingAll;
    await context.cache.clearAccountData("ada");
    expect(await opening).toBeNull();
    await context.clock.advance(60_000);
    await settle();
    expect(await context.cache.loadCachedDoc(place)).toEqual({ snapshot: undefined, unsent: [] });
    for (const socket of context.sockets.sockets) {
      expect(socket.closedWith).toBeDefined();
    }
  });

  it("closes only the left workspace's docs, those still opening included", async () => {
    const elsewhere = gate();
    const kept = await setup({ slowDocList: elsewhere.opened });
    kept.docs.bind(binding);
    const stillOpening = kept.docs.openDoc({ docId, listener });
    await settle();
    // Another workspace's docs close at once, without waiting for this one.
    await kept.docs.closeAll(false, "another-workspace");
    elsewhere.open();
    const opened = await stillOpening;
    expect(opened?.state().status).not.toBe("closed");
    await kept.docs.closeAll(false, acmeWorkspace.id);
    expect(opened?.state().status).toBe("closed");

    const slow = gate();
    const left = await setup({ slowDocList: slow.opened });
    left.docs.bind(binding);
    const opening = left.docs.openDoc({ docId, listener });
    await settle();
    const leaving = left.docs.closeAll(false, acmeWorkspace.id);
    slow.open();
    await leaving;
    // Still bound to the workspace: dropped all the same, as its cache is cleared next.
    expect(await opening).toBeNull();
  });

  it("renames through the server and says why not in a calm sentence", async () => {
    const context = await setup();
    expect(await context.docs.renameDoc(docId, "Plan")).toEqual({
      ok: false,
      problem: "You're no longer in this workspace.",
    });
    context.docs.bind(binding);
    const done = await context.docs.renameDoc(docId, "Fernhill plan v2");
    expect(done.ok && done.value.title).toBe("Fernhill plan v2");
    context.refuseRename({
      ok: false,
      error: { kind: "refused", tag: "DocNotFound", status: 404 },
    });
    expect(await context.docs.renameDoc(docId, "Plan")).toEqual({
      ok: false,
      problem: "This doc isn't available any more.",
    });
  });

  it("asks the account to check itself when the server refuses the token", async () => {
    const context = await setup();
    context.docs.bind(binding);
    const result = await context.docs.docDetails(docId);
    expect(result.ok).toBe(false);
    expect(context.sessionEnded).toEqual(["ada"]);
  });
});

const liveState = (changes: Partial<DocSessionState> = {}): DocSessionState => ({
  sessionId: "session-1",
  accountId: "ada",
  workspaceId: acmeWorkspace.id,
  docId,
  status: "live",
  role: "edit",
  canEdit: true,
  unsupportedFormat: false,
  synced: true,
  unsentCount: 0,
  unsentConflict: null,
  hasUnsentRescue: false,
  problem: null,
  ...changes,
});

describe("the doc screen's model", () => {
  it("edits only for an editor while the doc takes edits", () => {
    const config = docEditorConfig({ state: liveState(), doc: plans, meta: "", theme: "light" });
    expect(config).toMatchObject({ mode: "edit", showComments: true });
    expect(
      docEditorConfig({
        state: liveState({ canEdit: false }),
        doc: plans,
        meta: "",
        theme: "dark",
      }),
    ).toMatchObject({ mode: "comment", showComments: true, theme: "dark" });
    expect(
      docEditorConfig({
        state: liveState({ role: "comment" }),
        doc: plans,
        meta: "",
        theme: "light",
      }),
    ).toMatchObject({ mode: "comment", showComments: true });
  });

  it("keeps a viewer read-only with no comments, and reads as a viewer before anyone says", () => {
    expect(
      docEditorConfig({
        state: liveState({ role: "view", canEdit: true }),
        doc: plans,
        meta: "",
        theme: "light",
      }),
    ).toMatchObject({ mode: "view", showComments: false });
    expect(
      docEditorConfig({ state: null, doc: undefined, meta: "", theme: "light" }),
    ).toMatchObject({ mode: "view", showComments: false, title: "" });
  });

  it("shows Offline while offline, else what a commenter or viewer may do", () => {
    expect(docStatusPill(liveState({ status: "offline" }), "edit")).toBe("offline");
    expect(docStatusPill(liveState(), "edit")).toBeNull();
    expect(docStatusPill(liveState(), "comment")).toBe("comment");
    expect(docStatusPill(null, "view")).toBe("view");
  });

  it("says where the doc is shared under its title, and when it was edited", () => {
    const editedAt = new Date(2026, 11, 12, 12).getTime();
    const localDoc = { ...plans, editedAt: new Date(editedAt).toISOString() };
    expect(docMetaOf(undefined, editedAt)).toBe("");
    expect(docMetaOf(localDoc, editedAt + 30_000)).toBe("Private · Edited just now");
    expect(docMetaOf(localDoc, editedAt + 2 * 60_000)).toBe("Private · Edited 2m ago");
    expect(docMetaOf(localDoc, editedAt + 3 * 3_600_000)).toBe("Private · Edited 3h ago");
    expect(docMetaOf(localDoc, editedAt + 2 * 86_400_000)).toBe("Private · Edited 2d ago");
    expect(docMetaOf(localDoc, editedAt + 30 * 86_400_000)).toBe("Private · Edited Dec 12");
    expect(docMetaOf({ ...localDoc, editedAt: "not a time" }, editedAt)).toBe("Private · Edited");
    expect(
      docMetaOf(
        {
          ...localDoc,
          isShared: true,
          sharedChannels: [{ channelId: "c1", name: "launch", role: "edit" }],
        },
        editedAt,
      ),
    ).toBe("# launch · Edited just now");
    const details: DocDetails = {
      ...localDoc,
      _tag: "DocDetails",
      isShared: true,
      isOwner: false,
      ownerImage: null,
      entries: [],
      publicLink: null,
    };
    expect(docMetaOf(details, editedAt + 5 * 60_000)).toBe("Shared by Ada · Edited 5m ago");
  });

  it("renames only to a new title the server can store, empty included", () => {
    expect(renamedTitle("  Fernhill plan  ", "Plans")).toBe("Fernhill plan");
    expect(renamedTitle("   ", "Plans")).toBe("");
    expect(renamedTitle("", "")).toBeUndefined();
    expect(renamedTitle("Plans ", "Plans")).toBeUndefined();
    expect(renamedTitle("a".repeat(200), "Plans")).toBe("a".repeat(200));
    expect(renamedTitle("a".repeat(201), "Plans")).toBeUndefined();
  });
});
