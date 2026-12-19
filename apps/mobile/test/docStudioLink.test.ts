import type { DocSessionState } from "@zeke/doc-sync";
import { readDeckFromYDoc, writeDeckToYDoc } from "@zeke/doc-format/deckEditing";
import type { DocLocalPlace } from "@zeke/shared/docSyncProtocol";
import { createDefaultStudioSlidesDeck } from "@zeke/shared/studioSlides";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { applyDeckCommands } from "../src/lib/mobileSlidesModel.ts";
import type { Doc } from "../src/lib/wire.ts";
import type { OpenDocOptions } from "../src/state/docServices.ts";
import {
  createStudioDocLink,
  type StudioDocServices,
  type StudioDocSync,
} from "../src/state/docStudioLink.ts";
import { docIdOf, docOf } from "./docsSamples.ts";
import { acmeWorkspace, ada, bram, settle } from "./fakes.ts";

const docId = docIdOf(1);

const stateOf = (changes: Partial<DocSessionState> = {}): DocSessionState => ({
  sessionId: "session-1",
  accountId: ada.id,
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
  sizeLimit: "under",
  ...changes,
});

/** A deck's whole state, as the sync hands a copy to the screen. */
const deckUpdate = () => {
  const ydoc = new Y.Doc();
  writeDeckToYDoc(ydoc, createDefaultStudioSlidesDeck("Launch plan"));
  return { ydoc, update: Y.encodeStateAsUpdate(ydoc) };
};

const setup = (listed: Doc = docOf(1, { kind: "slides" })) => {
  const local: Array<Uint8Array> = [];
  const places: Array<DocLocalPlace> = [];
  const requests: Array<OpenDocOptions> = [];
  let closed = 0;
  const sync: StudioDocSync = {
    applyLocalUpdate: (update) => {
      local.push(update);
    },
    sendPlace: (place) => {
      places.push(place);
    },
    close: () => {
      closed += 1;
      return Promise.resolve();
    },
    saveUnsentCopy: () => Promise.resolve({ status: "error", message: "No." }),
    discardUnsent: () => Promise.resolve(),
  };
  const docs: StudioDocServices = {
    openDoc: (request) => {
      requests.push(request);
      return Promise.resolve(sync);
    },
    listedDoc: () => Promise.resolve(listed),
    viewerId: () => ada.id,
    docDetails: () => Promise.resolve({ ok: false, problem: "Offline." }),
    renameDoc: () => Promise.resolve({ ok: false, problem: "Offline." }),
    onDocsChanged: () => () => undefined,
    listDocComments: () =>
      Promise.resolve({ ok: true, value: { _tag: "DocCommentList", comments: [] } }),
    createDocComment: () => Promise.resolve({ ok: false, problem: "No." }),
    replyToDocComment: () => Promise.resolve({ ok: false, problem: "No." }),
    setDocCommentResolved: () => Promise.resolve({ ok: false, problem: "No." }),
    onDocCommentsChanged: () => () => undefined,
  };
  const link = createStudioDocLink({ docId, kind: "slides", docs });
  const stop = link.start();
  const listener = () => {
    const request = requests[0];
    if (request === undefined) throw new Error("The doc was not opened.");
    return request.listener;
  };
  return { link, stop, local, places, requests, listener, closed: () => closed };
};

describe("a deck's or workbook's link to its sync", () => {
  it("opens the doc as its kind, and reads the sync's copy into the screen's", async () => {
    const run = setup();
    await settle();
    expect(run.requests[0]?.kind).toBe("slides");
    const { update } = deckUpdate();
    run.listener().snapshot(update, stateOf());
    const view = run.link.view();
    expect(view).toMatchObject({ opened: true, synced: true, canEdit: true, online: true });
    expect(readDeckFromYDoc(run.link.ydoc()).slides).toHaveLength(1);
    // A copy the sync hands over is never sent back as an edit.
    expect(run.local).toEqual([]);
  });

  it("sends the person's edit to the sync, once, and applies the room's without echoing it", async () => {
    const run = setup();
    await settle();
    const { ydoc: room, update } = deckUpdate();
    run.listener().snapshot(update, stateOf());
    const before = run.link.view().revision;
    const refused = run.link.edit((ydoc) =>
      applyDeckCommands(ydoc, [
        { type: "set_notes", slideId: readDeckFromYDoc(ydoc).slides[0]?.id ?? "", notes: "Hi" },
      ]),
    );
    expect(refused).toBeNull();
    expect(run.local).toHaveLength(1);
    expect(run.link.view().revision).toBeGreaterThan(before);
    // The room's own edit, from another device.
    const roomUpdates: Array<Uint8Array> = [];
    room.on("update", (change: Uint8Array) => roomUpdates.push(change));
    applyDeckCommands(room, [
      {
        type: "set_notes",
        slideId: readDeckFromYDoc(room).slides[0]?.id ?? "",
        notes: "From Bram",
      },
    ]);
    for (const change of roomUpdates) run.listener().update(change);
    expect(run.local).toHaveLength(1);
    expect(readDeckFromYDoc(run.link.ydoc()).slides[0]?.notes).toBeDefined();
  });

  it("writes nothing for a viewer or a doc that ended", async () => {
    const run = setup(docOf(1, { kind: "slides", role: "view" }));
    await settle();
    run.listener().snapshot(deckUpdate().update, stateOf({ role: "view", canEdit: false }));
    expect(run.link.view()).toMatchObject({ canEdit: false, canComment: false, pill: "view" });
    expect(run.link.edit(() => "ran")).toBeUndefined();
    run.listener().state(stateOf({ status: "deleted" }));
    expect(run.link.view().gone).toEqual({ why: "deleted", canRescue: false });
    expect(run.link.edit(() => "ran")).toBeUndefined();
    expect(run.local).toEqual([]);
  });

  it("shares the person's place once per move, and shows others only while live", async () => {
    const run = setup();
    await settle();
    run.listener().snapshot(deckUpdate().update, stateOf());
    const place: DocLocalPlace = {
      kind: "slides",
      slides: { slideId: "slide-1", objectIds: [], text: null },
    };
    run.link.setPlace(place);
    run.link.setPlace({
      kind: "slides",
      slides: { slideId: "slide-1", objectIds: [], text: null },
    });
    expect(run.places).toEqual([place]);
    run.listener().presence({
      people: [
        { userId: ada.id, name: ada.name },
        { userId: bram.id, name: bram.name },
      ],
      cursorConnections: ["k1"],
    });
    run.listener().cursor({
      connectionId: "k1",
      userId: bram.id,
      name: bram.name,
      anchor: null,
      head: null,
      slides: { slideId: "slide-1", objectIds: [], text: null },
    });
    expect(run.link.view().others.map(({ name }) => name)).toEqual([bram.name]);
    expect(run.link.view().cursors.size).toBe(1);
    run.listener().state(stateOf({ status: "offline" }));
    expect(run.link.view()).toMatchObject({ others: [], pill: "offline" });
    expect(run.link.view().cursors.size).toBe(0);
  });

  it("closes the doc when the screen leaves", async () => {
    const run = setup();
    await settle();
    run.stop();
    expect(run.closed()).toBe(1);
  });
});
