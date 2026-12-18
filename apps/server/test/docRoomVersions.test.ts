import { docYjsFragmentName } from "@zeke/doc-format";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { DocSeedRequest } from "../src/docs/docRoomCore.ts";
import { docId, makeRoom, start, workspaceId } from "./testDocRoom.ts";

/**
 * Seeding a brand-new doc's room from a kept version ("Open as a new
 * doc"): it fills only an empty room, and never overwrites a room that
 * holds any doc, this one included.
 */

/** A doc with one paragraph of `text`, as one whole Yjs update. */
const docState = (text: string) => {
  const ydoc = new Y.Doc();
  const paragraph = new Y.XmlElement("paragraph");
  paragraph.setAttribute("blockId", "b-1");
  paragraph.insert(0, [new Y.XmlText(text)]);
  ydoc.getXmlFragment(docYjsFragmentName).insert(0, [paragraph]);
  return Y.encodeStateAsUpdate(ydoc);
};

const textOf = (update: Uint8Array) => {
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, update);
  return ydoc.getXmlFragment(docYjsFragmentName).toJSON();
};

const seed = (update: Uint8Array, ids: Partial<DocSeedRequest> = {}): DocSeedRequest => ({
  workspaceId,
  docId,
  formatVersion: 1,
  update,
  kind: "doc",
  ...ids,
});

describe("seeding a new doc's room", () => {
  it("fills an empty room, owes a projection, and admits the doc's connections", () => {
    const room = makeRoom();
    const update = docState("From version 3");

    expect(room.core.seedSnapshot(seed(update), start)).toBe(true);

    const snapshot = room.core.readSnapshot();
    expect(snapshot).toMatchObject({ workspaceId, docId, formatVersion: 1 });
    expect(snapshot?.updatedAt).toBeGreaterThanOrEqual(start);
    expect(textOf(snapshot?.update ?? new Uint8Array())).toContain("From version 3");
    // Nobody is connected: the projection job is due at once, and the alarm is armed for it.
    expect(room.core.nextAlarmAt()).toBe(0);
    expect(room.core.takeProjection(start)).toMatchObject({ workspaceId, docId, edits: 1 });

    const editor = room.connect("edit", { now: start + 1 });
    expect(editor.frames.map((frame) => frame.kind)).toEqual(["Hello", "SyncStep1"]);
  });

  it("refuses a room that already holds this doc, and leaves it as it was", () => {
    const room = makeRoom();
    room.connect("edit");
    const before = room.core.readSnapshot();

    expect(room.core.seedSnapshot(seed(docState("Overwrite?")), start + 1)).toBe(false);
    expect(room.core.readSnapshot()).toEqual(before);
    expect(room.storage.totals().rows).toBe(0);
  });

  it("refuses a room that holds another doc", () => {
    const room = makeRoom();
    room.connect("edit");
    const other = seed(docState("Other"), { docId: "33333333-3333-4333-8333-333333333333" });
    expect(room.core.seedSnapshot(other, start + 1)).toBe(false);
    expect(room.core.readSnapshot()?.docId).toBe(docId);
  });

  it("refuses a room holding updates without meta", () => {
    const room = makeRoom();
    const kept = docState("Live text");
    expect(room.storage.append(kept, start)).toEqual({ kind: "stored" });

    expect(room.core.seedSnapshot(seed(docState("Overwrite?")), start + 1)).toBe(false);
    expect(room.storage.readMeta()).toBeUndefined();
    expect(textOf(room.storage.readSnapshot())).toContain("Live text");
  });

  it("refuses a seeded room a second time", () => {
    const room = makeRoom();
    expect(room.core.seedSnapshot(seed(docState("First")), start)).toBe(true);
    expect(room.core.seedSnapshot(seed(docState("Second")), start + 1)).toBe(false);
    expect(textOf(room.core.readSnapshot()?.update ?? new Uint8Array())).toContain("First");
  });

  it("refuses a deleted doc's room", () => {
    const room = makeRoom();
    room.core.docDeleted();
    expect(room.core.seedSnapshot(seed(docState("Back?")), start)).toBe(false);
    expect(room.storage.readMeta()).toBeUndefined();
    expect(room.core.readSnapshot()).toBeNull();
  });

  it("refuses an empty, oversized or unreadable update and stores nothing", () => {
    for (const update of [
      new Uint8Array(),
      new Uint8Array([0, 0]),
      new Uint8Array([255, 1, 2, 3]),
      new Uint8Array(docMaxEncodedBytes + 1),
    ]) {
      const room = makeRoom();
      expect(room.core.seedSnapshot(seed(update), start)).toBe(false);
      expect(room.storage.readMeta()).toBeUndefined();
      expect(room.storage.totals().rows).toBe(0);
      expect(room.core.takeProjection(start)).toBeNull();
    }
  });
});
