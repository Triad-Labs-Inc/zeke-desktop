import { docMediaFormatVersion, docTableFormatVersion } from "@zeke/shared/docRules";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { docId, frame, makeRoom, start, typed, workspaceId } from "./testDocRoom.ts";

/**
 * A doc room hearing its doc's stored format rose (`formatVersionChanged`,
 * after a first image or link preview): older connections get a fresh
 * `Hello`, so an app that cannot read the new format turns read-only at
 * once, and the room never lowers it again on a stale connect or check.
 */

const raised = { workspaceId, docId, formatVersion: docMediaFormatVersion };

const hello = (role: "view" | "comment" | "edit", formatVersion: number) => ({
  kind: "Hello",
  protocolVersion: 1,
  role,
  formatVersion,
  maxDocBytes: docMaxEncodedBytes,
});

describe("a doc's stored format rising", () => {
  it("tells every older connection with a fresh Hello and keeps the format", () => {
    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada", sessionId: "s-ada" });
    const vic = room.connect("view", { userId: "vic", sessionId: "s-vic" });
    ada.frames.length = 0;
    vic.frames.length = 0;

    expect(room.core.formatVersionChanged(raised)).toBe(true);
    expect(ada.frames).toEqual([hello("edit", docMediaFormatVersion)]);
    expect(vic.frames).toEqual([hello("view", docMediaFormatVersion)]);
    expect(ada.current()?.formatVersion).toBe(docMediaFormatVersion);
    expect(room.storage.readMeta()?.formatVersion).toBe(docMediaFormatVersion);

    // Heard again: nothing new to say.
    ada.frames.length = 0;
    expect(room.core.formatVersionChanged(raised)).toBe(true);
    expect(ada.frames).toEqual([]);
  });

  it("keeps the raised format against a connect or a check read before the raise", () => {
    const room = makeRoom();
    room.connect("edit", { userId: "ada", sessionId: "s-ada" });
    room.core.formatVersionChanged(raised);
    const late = room.connect("edit", { userId: "bram", sessionId: "s-bram", now: start + 1 });
    expect(late.frames[0]).toEqual(hello("edit", docMediaFormatVersion));
    expect(room.storage.readMeta()?.formatVersion).toBe(docMediaFormatVersion);

    late.frames.length = 0;
    room.core.check(
      {
        userId: "bram",
        sessionId: "s-bram",
        sessionExpiresAt: start + 60 * 60_000,
        role: "edit",
        readAtMicros: start + 5,
        formatVersion: 1,
      },
      start + 5,
    );
    expect(late.frames).toEqual([]);
    expect(late.current()?.formatVersion).toBe(docMediaFormatVersion);
  });

  it("raises the format from a check that read it", () => {
    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada", sessionId: "s-ada" });
    ada.frames.length = 0;
    room.core.check(
      {
        userId: "ada",
        sessionId: "s-ada",
        sessionExpiresAt: start + 60 * 60_000,
        role: "edit",
        readAtMicros: start + 10,
        formatVersion: docMediaFormatVersion,
      },
      start + 10,
    );
    expect(ada.frames).toEqual([hello("edit", docMediaFormatVersion)]);
    expect(room.storage.readMeta()?.formatVersion).toBe(docMediaFormatVersion);
  });

  it("changes nothing for a room of another doc, an empty room or a deleted doc", () => {
    const empty = makeRoom();
    expect(empty.core.formatVersionChanged(raised)).toBe(false);
    expect(empty.storage.readMeta()).toBeUndefined();

    const room = makeRoom();
    const ada = room.connect("edit");
    ada.frames.length = 0;
    expect(
      room.core.formatVersionChanged({
        ...raised,
        docId: "44444444-4444-4444-8444-444444444444",
      }),
    ).toBe(false);
    expect(ada.frames).toEqual([]);

    room.core.docDeleted();
    expect(room.core.formatVersionChanged(raised)).toBe(false);
  });

  it("still relays edits to a connection after its format rose", () => {
    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada", sessionId: "s-ada" });
    const bram = room.connect("edit", { userId: "bram", sessionId: "s-bram" });
    room.core.formatVersionChanged(raised);
    bram.frames.length = 0;
    const { update } = typed("Hello");
    room.core.receive(ada, frame({ kind: "Update", clientSeq: 1, update }), start + 1);
    expect(bram.frames).toEqual([{ kind: "Update", clientSeq: 0, update }]);
  });

  it("raises format to v3 and sends Hello BEFORE relaying a table update", () => {
    const tableDoc = new Y.Doc();
    const tableEl = new Y.XmlElement("table");
    const rowEl = new Y.XmlElement("tableRow");
    const cellEl = new Y.XmlElement("tableCell");
    const paraEl = new Y.XmlElement("paragraph");
    paraEl.insert(0, [new Y.XmlText("Cell")]);
    cellEl.insert(0, [paraEl]);
    rowEl.insert(0, [cellEl]);
    tableEl.insert(0, [rowEl]);
    tableDoc.getXmlFragment("default").insert(0, [tableEl]);
    const tableUpdate = Y.encodeStateAsUpdate(tableDoc);
    tableDoc.destroy();

    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada", sessionId: "s-ada" });
    const olderPeer = room.connect("edit", { userId: "bram", sessionId: "s-bram" });
    const viewer = room.connect("view", { userId: "vic", sessionId: "s-vic" });
    ada.frames.length = 0;
    olderPeer.frames.length = 0;
    viewer.frames.length = 0;

    // A viewer cannot raise the format by sending a table update.
    room.core.receive(
      viewer,
      frame({ kind: "Update", clientSeq: 1, update: tableUpdate }),
      start + 1,
    );
    expect(room.storage.readMeta()?.formatVersion).toBe(1);
    expect(olderPeer.frames).toEqual([]);

    // An editor sending a table update raises meta + notifies every peer BEFORE relaying.
    room.core.receive(ada, frame({ kind: "Update", clientSeq: 1, update: tableUpdate }), start + 2);
    expect(room.storage.readMeta()?.formatVersion).toBe(docTableFormatVersion);
    expect(olderPeer.frames).toEqual([
      hello("edit", docTableFormatVersion),
      { kind: "Update", clientSeq: 0, update: tableUpdate },
    ]);
    expect(ada.frames).toEqual([
      hello("edit", docTableFormatVersion),
      { kind: "Ack", clientSeq: 1 },
    ]);

    // Seeding a brand-new room with a table snapshot also enforces at least format v3.
    const seededRoom = makeRoom();
    expect(
      seededRoom.core.seedSnapshot(
        { workspaceId, docId, formatVersion: 1, update: tableUpdate, kind: "doc" },
        start + 3,
      ),
    ).toBe(true);
    expect(seededRoom.storage.readMeta()?.formatVersion).toBe(docTableFormatVersion);
  });

  it("notifies already-connected older sockets when a newer-format peer joins or sends a table update even if doc_meta already rose", () => {
    const tableDoc = new Y.Doc();
    const tableEl = new Y.XmlElement("table");
    const rowEl = new Y.XmlElement("tableRow");
    const cellEl = new Y.XmlElement("tableCell");
    const paraEl = new Y.XmlElement("paragraph");
    paraEl.insert(0, [new Y.XmlText("Cell")]);
    cellEl.insert(0, [paraEl]);
    rowEl.insert(0, [cellEl]);
    tableEl.insert(0, [rowEl]);
    tableDoc.getXmlFragment("default").insert(0, [tableEl]);
    const tableUpdate = Y.encodeStateAsUpdate(tableDoc);
    tableDoc.destroy();

    const room = makeRoom();
    const olderPeer = room.connect("edit", { userId: "bram", sessionId: "s-bram" });
    olderPeer.frames.length = 0;

    // A newer peer connects with formatVersion 3: open() must immediately send Hello(3) to olderPeer.
    const newerPeer = room.connect("edit", {
      userId: "ada",
      sessionId: "s-ada",
      formatVersion: docTableFormatVersion,
    });
    expect(olderPeer.frames).toEqual([hello("edit", docTableFormatVersion)]);
    expect(olderPeer.current()?.formatVersion).toBe(docTableFormatVersion);

    // Even if an older socket somehow still had a lower attachment.formatVersion while
    // doc_meta.format_version is already 3, receiveUpdate still sends Hello(3) before relaying.
    olderPeer.frames.length = 0;
    const prevAttachment = olderPeer.current();
    expect(prevAttachment).toBeDefined();
    olderPeer.setAttachment({ ...prevAttachment!, formatVersion: 1 });
    newerPeer.frames.length = 0;
    room.core.receive(
      newerPeer,
      frame({ kind: "Update", clientSeq: 1, update: tableUpdate }),
      start + 4,
    );
    expect(olderPeer.frames).toEqual([
      hello("edit", docTableFormatVersion),
      { kind: "Update", clientSeq: 0, update: tableUpdate },
    ]);
  });
});
