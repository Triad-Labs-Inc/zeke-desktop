import type { DocAccessRole } from "@zeke/shared/docRules";
import {
  docCheckDeadlineSeconds,
  docMaxEncodedBytes,
  docMaxFrameBytes,
  docSyncCloseCodes,
} from "@zeke/shared/docSyncProtocol";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  idleCompactionMs,
  maxFramesPerWindow,
  roleChangeMemoryMs,
  silentAfterMs,
} from "../src/docs/docRoomCore.ts";
import { projectionDebounceMs } from "../src/docs/docProjectionSchedule.ts";
import { compactAfterRows, makeDocRoomStorage } from "../src/docs/docRoomStorage.ts";
import { makeSql } from "./testDocRoomSql.ts";
import {
  docId,
  frame,
  kinds,
  makeRoom,
  sendProjection,
  start,
  textOf,
  typed,
  workspaceId,
} from "./testDocRoom.ts";

/**
 * The doc room's core (`docRoomCore.ts`) and storage (`docRoomStorage.ts`)
 * over a real in-memory `node:sqlite` database, with fake sockets
 * (`testDocRoom.ts`): what the Durable Object does, without Cloudflare.
 * Its projection jobs are in `docRoomProjectionJobs.test.ts`.
 */

describe("connecting to a doc's room", () => {
  it("says hello with the role and sends the room's state vector", () => {
    const room = makeRoom();
    const editor = room.connect("edit");
    expect(editor.frames).toEqual([
      {
        kind: "Hello",
        protocolVersion: 1,
        role: "edit",
        formatVersion: 1,
        maxDocBytes: docMaxEncodedBytes,
      },
      { kind: "SyncStep1", stateVector: Y.encodeStateVector(new Y.Doc()) },
    ]);
    expect(room.storage.readMeta()).toEqual({
      workspaceId,
      docId,
      formatVersion: 1,
      updatedAt: start,
      lastEditedBy: null,
      kind: "doc",
    });
  });

  it("refuses a connection for another workspace's doc under the same room", () => {
    const room = makeRoom();
    room.connect("edit");
    const other = {
      workspaceId: "33333333-3333-4333-8333-333333333333",
      docId,
      userId: "user-x",
      userName: "X",
      sessionId: "session-x",
      sessionExpiresAt: start + 60_000,
      role: "edit" as const,
      formatVersion: 1,
      readAtMicros: start,
      spaceId: null,
    };
    expect(room.core.admit(other, start)).toEqual({ kind: "refused" });
    expect(
      room.core.admit(
        { ...other, workspaceId, docId: "44444444-4444-4444-8444-444444444444" },
        start,
      ),
    ).toEqual({
      kind: "refused",
    });
  });

  it("keeps a small attachment, far under the runtime's limit", () => {
    const room = makeRoom();
    const editor = room.connect("edit");
    expect(JSON.stringify(editor.current()).length).toBeLessThan(1024);
  });
});

describe("two editors", () => {
  it("sync, store before relaying, and acknowledge a clientSeq", () => {
    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada", sessionId: "s-ada" });
    const bram = room.connect("edit", { userId: "bram", sessionId: "s-bram" });
    const viewer = room.connect("view", { userId: "cleo", sessionId: "s-cleo" });
    for (const socket of [ada, bram, viewer]) socket.frames.length = 0;

    const { doc: adaDoc, update } = typed("Hello");
    room.core.receive(ada, frame({ kind: "Update", clientSeq: 7, update }), start + 1);

    expect(ada.frames).toEqual([{ kind: "Ack", clientSeq: 7 }]);
    expect(bram.frames).toEqual([{ kind: "Update", clientSeq: 0, update }]);
    expect(viewer.frames).toEqual([{ kind: "Update", clientSeq: 0, update }]);
    expect(room.storage.totals().rows).toBe(1);

    // Bram types without asking for an ack: relayed, not acknowledged.
    const bramDoc = new Y.Doc();
    Y.applyUpdate(bramDoc, update);
    const second = typed(" world", bramDoc).update;
    room.core.receive(bram, frame({ kind: "Update", clientSeq: 0, update: second }), start + 2);
    expect(bram.frames).toEqual([{ kind: "Update", clientSeq: 0, update }]);
    expect(ada.frames.at(-1)).toEqual({ kind: "Update", clientSeq: 0, update: second });
    Y.applyUpdate(adaDoc, second);
    expect(adaDoc.getText("body").toJSON()).toBe("Hello world");
  });

  it("answer a SyncStep1 with exactly what the client lacks", () => {
    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada" });
    const { doc, update } = typed("Shared text");
    room.core.receive(ada, frame({ kind: "SyncStep2", update }), start + 1);

    const late = room.connect("view", { userId: "late", sessionId: "s-late" });
    late.frames.length = 0;
    room.core.receive(
      late,
      frame({ kind: "SyncStep1", stateVector: Y.encodeStateVector(new Y.Doc()) }),
      start + 2,
    );
    const [answer] = late.frames;
    expect(answer?.kind).toBe("SyncStep2");
    expect(answer?.kind === "SyncStep2" ? textOf(answer.update) : "").toBe("Shared text");

    // A client that already has everything gets an update that adds nothing.
    late.frames.length = 0;
    room.core.receive(
      late,
      frame({ kind: "SyncStep1", stateVector: Y.encodeStateVector(doc) }),
      start + 3,
    );
    const [none] = late.frames;
    const lateDoc = new Y.Doc();
    Y.applyUpdate(lateDoc, Y.encodeStateAsUpdate(doc));
    if (none?.kind !== "SyncStep2") throw new Error("Expected SyncStep2.");
    Y.applyUpdate(lateDoc, none.update);
    expect(lateDoc.getText("body").toJSON()).toBe("Shared text");
    expect(Y.decodeUpdate(none.update).structs).toHaveLength(0);
  });
});

describe("who made the latest edit", () => {
  it("is each edit's editor, kept by the snapshot, and an empty update or a viewer changes nothing", () => {
    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada", sessionId: "s-ada" });
    const bram = room.connect("edit", { userId: "bram", sessionId: "s-bram" });
    const cleo = room.connect("view", { userId: "cleo", sessionId: "s-cleo" });
    expect(room.core.readSnapshot()?.lastEditedBy).toBeNull();

    const { doc, update } = typed("Hello");
    room.core.receive(ada, frame({ kind: "Update", clientSeq: 1, update }), start + 1);
    expect(room.core.readSnapshot()?.lastEditedBy).toBe("ada");

    const second = typed(" world", doc).update;
    room.core.receive(bram, frame({ kind: "Update", clientSeq: 1, update: second }), start + 2);
    expect(room.core.readSnapshot()?.lastEditedBy).toBe("bram");
    expect(room.storage.readMeta()?.lastEditedBy).toBe("bram");

    // Nothing Ada sends that changes nothing, and nothing a viewer sends, names them.
    const empty = Y.encodeStateAsUpdate(doc, Y.encodeStateVector(doc));
    room.core.receive(ada, frame({ kind: "Update", clientSeq: 2, update: empty }), start + 3);
    room.core.receive(
      cleo,
      frame({ kind: "Update", clientSeq: 1, update: typed("!").update }),
      start + 4,
    );
    expect(room.core.readSnapshot()?.lastEditedBy).toBe("bram");

    // Compaction keeps it.
    room.core.alarm(start + 10 * idleCompactionMs);
    expect(room.core.readSnapshot()?.lastEditedBy).toBe("bram");
  });

  it("a room made before it was recorded gains the column and names nobody until an edit", () => {
    const { sql } = makeSql();
    sql.exec(
      `create table doc_meta (
        id integer primary key check (id = 1),
        workspace_id text not null,
        doc_id text not null,
        format_version integer not null,
        updated_at integer not null
      )`,
    );
    sql.exec(
      "insert into doc_meta (id, workspace_id, doc_id, format_version, updated_at) values (1, ?, ?, 1, ?)",
      workspaceId,
      docId,
      start,
    );
    const storage = makeDocRoomStorage(sql);
    expect(storage.readMeta()).toEqual({
      workspaceId,
      docId,
      formatVersion: 1,
      updatedAt: start,
      lastEditedBy: null,
      kind: null,
    });
    expect(storage.append(typed("Hi").update, start + 1, { editedBy: "ada" })).toEqual({
      kind: "stored",
    });
    expect(storage.readMeta()?.lastEditedBy).toBe("ada");
    // Opening it again adds nothing twice.
    expect(makeDocRoomStorage(sql).readMeta()?.lastEditedBy).toBe("ada");
  });
});

describe("viewers and commenters", () => {
  for (const role of ["view", "comment"] as const) {
    it(`refuse a ${role}er's changes: never stored, never relayed`, () => {
      const room = makeRoom();
      const editor = room.connect("edit");
      const reader = room.connect(role);
      editor.frames.length = 0;
      reader.frames.length = 0;
      const { update } = typed("Sneaky");

      room.core.receive(reader, frame({ kind: "Update", clientSeq: 3, update }), start + 1);
      room.core.receive(reader, frame({ kind: "SyncStep2", update }), start + 2);

      expect(reader.frames).toEqual([
        {
          kind: "Error",
          code: "read_only",
          message: "You do not have edit access to this document.",
          clientSeq: 3,
        },
        {
          kind: "Error",
          code: "read_only",
          message: "You do not have edit access to this document.",
        },
      ]);
      expect(editor.frames).toEqual([]);
      expect(room.storage.totals().rows).toBe(0);
    });
  }

  it("ignore the empty update a viewer sends to finish the handshake", () => {
    const room = makeRoom();
    const viewer = room.connect("view");
    viewer.frames.length = 0;
    room.core.receive(
      viewer,
      frame({ kind: "SyncStep2", update: new Uint8Array([0, 0]) }),
      start + 1,
    );
    expect(viewer.frames).toEqual([]);
    expect(viewer.closedWith).toBeUndefined();
  });
});

describe("access changes", () => {
  it("turn an editor into a viewer at once, with a fresh hello, and refuse their next edit", () => {
    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada" });
    ada.frames.length = 0;
    room.core.accessChanged(
      {
        readAtMicros: start + 1,
        roles: [
          { userId: "ada", role: "view" },
          { userId: "nobody-here", role: null },
        ],
      },
      start + 1,
    );
    expect(ada.current()?.role).toBe("view");
    expect(ada.frames).toEqual([
      {
        kind: "Hello",
        protocolVersion: 1,
        role: "view",
        formatVersion: 1,
        maxDocBytes: docMaxEncodedBytes,
      },
    ]);
    ada.frames.length = 0;
    room.core.receive(
      ada,
      frame({ kind: "Update", clientSeq: 1, update: typed("x").update }),
      start + 1,
    );
    expect(ada.frames[0]).toMatchObject({ kind: "Error", code: "read_only", clientSeq: 1 });
    expect(room.storage.totals().rows).toBe(0);
  });

  it("say nothing when the role did not change", () => {
    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada" });
    ada.frames.length = 0;
    room.core.accessChanged(
      { readAtMicros: start + 1, roles: [{ userId: "ada", role: "edit" }] },
      start + 1,
    );
    expect(ada.frames).toEqual([]);
  });

  it("close every connection of a person who lost the doc", () => {
    const room = makeRoom();
    const desktop = room.connect("edit", { userId: "ada", sessionId: "s1" });
    const phone = room.connect("edit", { userId: "ada", sessionId: "s2" });
    const bram = room.connect("edit", { userId: "bram", sessionId: "s3" });
    room.core.accessChanged(
      { readAtMicros: start + 1, roles: [{ userId: "ada", role: null }] },
      start + 1,
    );
    expect(desktop.closedWith?.code).toBe(docSyncCloseCodes.accessEnded);
    expect(phone.closedWith?.code).toBe(docSyncCloseCodes.accessEnded);
    expect(bram.closedWith).toBeUndefined();
  });

  it("apply a check's role to every session, its deadline to that session only", () => {
    const room = makeRoom();
    const desktop = room.connect("comment", { userId: "ada", sessionId: "s1" });
    const phone = room.connect("comment", { userId: "ada", sessionId: "s2" });
    desktop.frames.length = 0;
    room.core.check(
      {
        userId: "ada",
        sessionId: "s1",
        sessionExpiresAt: start + 99_000_000,
        role: "edit",
        readAtMicros: start + 4_000,
      },
      start + 5_000,
    );
    expect(desktop.current()).toMatchObject({
      role: "edit",
      checkedAt: start + 5_000,
      sessionExpiresAt: start + 99_000_000,
    });
    expect(desktop.frames).toEqual([
      {
        kind: "Hello",
        protocolVersion: 1,
        role: "edit",
        formatVersion: 1,
        maxDocBytes: docMaxEncodedBytes,
      },
    ]);
    expect(phone.current()).toMatchObject({
      role: "edit",
      checkedAt: start,
      sessionExpiresAt: start + 24 * 60 * 60_000,
    });
    room.core.check(
      {
        userId: "ada",
        sessionId: "s2",
        sessionExpiresAt: start + 99_000_000,
        role: null,
        readAtMicros: start + 6_000,
      },
      start + 6_000,
    );
    expect(phone.closedWith?.code).toBe(docSyncCloseCodes.accessEnded);
    expect(desktop.closedWith?.code).toBe(docSyncCloseCodes.accessEnded);
  });

  it("ignore a check read before a role change the room heard of", () => {
    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada", sessionId: "s1" });
    // The check route read "edit" at start + 10, then a write made Ada a
    // viewer and its notice reached the room first, at start + 20.
    room.core.accessChanged(
      { readAtMicros: start + 20, roles: [{ userId: "ada", role: "view" }] },
      start + 20,
    );
    expect(ada.current()?.role).toBe("view");
    ada.frames.length = 0;
    room.core.check(
      {
        userId: "ada",
        sessionId: "s1",
        sessionExpiresAt: start + 99_000_000,
        role: "edit",
        readAtMicros: start + 10,
      },
      start + 30,
    );
    expect(ada.current()?.role).toBe("view");
    expect(ada.frames).toEqual([]);
    room.core.receive(
      ada,
      frame({ kind: "Update", clientSeq: 1, update: typed("x").update }),
      start + 31,
    );
    expect(ada.frames[0]).toMatchObject({ kind: "Error", code: "read_only" });

    // A check read after the change applies.
    room.core.check(
      {
        userId: "ada",
        sessionId: "s1",
        sessionExpiresAt: start + 99_000_000,
        role: "comment",
        readAtMicros: start + 21,
      },
      start + 40,
    );
    expect(ada.current()?.role).toBe("comment");
  });

  it("close at once a connection read before a role change the room heard of", () => {
    const room = makeRoom();
    room.connect("view", { userId: "bram", sessionId: "s-bram" });
    room.core.accessChanged(
      { readAtMicros: start + 20, roles: [{ userId: "ada", role: null }] },
      start + 20,
    );
    const stale = room.connect("edit", {
      userId: "ada",
      readAtMicros: start + 10,
      now: start + 30,
    });
    expect(stale.closedWith?.code).toBe(docSyncCloseCodes.checkAgain);
    expect(stale.frames).toEqual([]);

    const fresh = room.connect("view", {
      userId: "ada",
      readAtMicros: start + 25,
      now: start + 31,
    });
    expect(fresh.closedWith).toBeUndefined();
    expect(fresh.frames[0]).toMatchObject({ kind: "Hello", role: "view" });
  });

  it("forget a role change after a while", () => {
    const room = makeRoom();
    room.core.accessChanged({ readAtMicros: start, roles: [{ userId: "ada", role: null }] }, start);
    const later = start + roleChangeMemoryMs + 1;
    const socket = room.connect("edit", { userId: "ada", readAtMicros: start - 1, now: later });
    expect(socket.closedWith).toBeUndefined();
  });
});

// Every read time below is Postgres' clock; the room's own clock (`now`)
// moves forward as the calls arrive.
const changed = (role: DocAccessRole | null, readAtMicros: number) => ({
  readAtMicros,
  roles: [{ userId: "ada", role }],
});
const checked = (role: DocAccessRole | null, readAtMicros: number) => ({
  userId: "ada",
  sessionId: "s1",
  sessionExpiresAt: start + 99_000_000,
  role,
  readAtMicros,
});

describe("reads of a role arriving out of order", () => {
  it("ignore an older notice that would undo a newer downgrade", () => {
    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada", sessionId: "s1", readAtMicros: 50 });
    room.core.accessChanged(changed("view", 200), start + 1);
    expect(ada.current()?.role).toBe("view");
    ada.frames.length = 0;
    room.core.accessChanged(changed("edit", 100), start + 2);
    expect(ada.current()).toMatchObject({ role: "view", roleReadAtMicros: 200 });
    expect(ada.frames).toEqual([]);
  });

  it("apply a newer notice after an older one", () => {
    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada", sessionId: "s1", readAtMicros: 50 });
    room.core.accessChanged(changed("view", 200), start + 1);
    room.core.accessChanged(changed("edit", 300), start + 2);
    expect(ada.current()).toMatchObject({ role: "edit", roleReadAtMicros: 300 });
  });

  it("ignore an older check after a newer check or notice", () => {
    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada", sessionId: "s1", readAtMicros: 50 });
    room.core.check(checked("view", 200), start + 1);
    expect(ada.current()?.role).toBe("view");
    room.core.check(checked("edit", 100), start + 2);
    expect(ada.current()).toMatchObject({ role: "view", checkedAt: start + 1 });

    const other = makeRoom();
    const socket = other.connect("edit", { userId: "ada", sessionId: "s1", readAtMicros: 50 });
    other.core.accessChanged(changed("view", 200), start + 1);
    other.core.check(checked("edit", 100), start + 2);
    expect(socket.current()?.role).toBe("view");
  });

  it("ignore an older notice than the read a connection opened with, even once the room forgot", () => {
    const room = makeRoom();
    room.core.accessChanged(changed("view", 200), start);
    const later = start + roleChangeMemoryMs + 1;
    const ada = room.connect("view", { userId: "ada", readAtMicros: 300, now: later });
    room.core.accessChanged(changed("edit", 250), later + 1);
    room.core.accessChanged(changed(null, 250), later + 2);
    expect(ada.closedWith).toBeUndefined();
    expect(ada.current()?.role).toBe("view");
  });

  it("downgrade every session on a newer check, so an older notice it hides cannot leave one editing", () => {
    const room = makeRoom();
    const desktop = room.connect("edit", { userId: "ada", sessionId: "s1", readAtMicros: 50 });
    const phone = room.connect("edit", { userId: "ada", sessionId: "s2", readAtMicros: 50 });
    desktop.frames.length = 0;
    phone.frames.length = 0;
    room.core.check(checked("view", 300), start + 1_000);
    room.core.accessChanged(changed("view", 200), start + 1_001);
    const viewHello = {
      kind: "Hello",
      protocolVersion: 1,
      role: "view",
      formatVersion: 1,
      maxDocBytes: docMaxEncodedBytes,
    };
    expect(desktop.frames).toEqual([viewHello]);
    expect(phone.frames).toEqual([viewHello]);
    expect(desktop.current()).toMatchObject({
      role: "view",
      roleReadAtMicros: 300,
      checkedAt: start + 1_000,
    });
    expect(phone.current()).toMatchObject({
      role: "view",
      roleReadAtMicros: 300,
      checkedAt: start,
    });
    room.core.receive(
      phone,
      frame({ kind: "Update", clientSeq: 1, update: typed("x").update }),
      start + 1_002,
    );
    expect(phone.frames.at(-1)).toMatchObject({ kind: "Error", code: "read_only" });
    expect(room.storage.totals().rows).toBe(0);

    // The phone still closes on its own check deadline, not the desktop's.
    const phoneDeadline = start + docCheckDeadlineSeconds * 1000;
    desktop.pingedAt = phoneDeadline;
    phone.pingedAt = phoneDeadline;
    room.core.alarm(phoneDeadline);
    expect(phone.closedWith?.code).toBe(docSyncCloseCodes.checkAgain);
    expect(desktop.closedWith).toBeUndefined();
  });

  it("give a connect and the person's other sessions the newest read among them", () => {
    const room = makeRoom();
    const desktop = room.connect("edit", { userId: "ada", sessionId: "s1", readAtMicros: 100 });
    desktop.frames.length = 0;
    const phone = room.connect("view", { userId: "ada", sessionId: "s2", readAtMicros: 300 });
    expect(desktop.current()).toMatchObject({ role: "view", roleReadAtMicros: 300 });
    expect(desktop.frames).toEqual([expect.objectContaining({ kind: "Hello", role: "view" })]);
    room.core.accessChanged(changed("edit", 200), start + 1);
    expect(desktop.current()?.role).toBe("view");
    expect(phone.current()?.role).toBe("view");

    // A connect read earlier than what a session holds opens with that
    // newer role instead, and changes nothing else. It is not closed: the
    // room never heard of a newer read from a check or a notice.
    desktop.frames.length = 0;
    const tablet = room.connect("edit", { userId: "ada", sessionId: "s3", readAtMicros: 250 });
    expect(tablet.closedWith).toBeUndefined();
    expect(tablet.current()).toMatchObject({ role: "view", roleReadAtMicros: 300 });
    expect(tablet.frames[0]).toMatchObject({ kind: "Hello", role: "view" });
    expect(desktop.current()).toMatchObject({ role: "view", roleReadAtMicros: 300 });
    expect(desktop.frames).toEqual([]);
  });

  it("close an older connect after a newer notice, so the app reads again", () => {
    const room = makeRoom();
    room.core.accessChanged(changed("view", 200), start + 1);
    const stale = room.connect("edit", { userId: "ada", readAtMicros: 100, now: start + 2 });
    expect(stale.closedWith?.code).toBe(docSyncCloseCodes.checkAgain);
    expect(stale.frames).toEqual([]);
    const fresh = room.connect("view", { userId: "ada", readAtMicros: 201, now: start + 3 });
    expect(fresh.closedWith).toBeUndefined();
  });
});

describe("deleting the doc", () => {
  it("closes everyone, wipes the storage, and needs no alarm", () => {
    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada" });
    const viewer = room.connect("view", { userId: "cleo", sessionId: "s-cleo" });
    room.core.receive(
      ada,
      frame({ kind: "Update", clientSeq: 0, update: typed("Gone soon").update }),
      start + 1,
    );
    room.core.docDeleted();
    expect(ada.closedWith?.code).toBe(docSyncCloseCodes.docDeleted);
    expect(viewer.closedWith?.code).toBe(docSyncCloseCodes.docDeleted);
    expect(room.storage.readMeta()).toBeUndefined();
    expect(room.storage.totals().rows).toBe(0);
    expect(room.sql.exec("select count(*) as n from doc_updates")[0]?.["n"]).toBe(0);
    expect(room.core.nextAlarmAt()).toBeNull();
    expect(
      room.core.admit(
        {
          workspaceId,
          docId,
          userId: "ada",
          userName: "Ada",
          sessionId: "s",
          sessionExpiresAt: start + 1,
          role: "edit",
          formatVersion: 1,
          readAtMicros: start + 2,
          spaceId: null,
        },
        start + 2,
      ),
    ).toEqual({ kind: "refused" });
  });
});

describe("the alarm", () => {
  it("closes a connection that missed its check deadline", () => {
    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada" });
    const deadline = start + docCheckDeadlineSeconds * 1000;
    // Its heartbeat keeps going: only the check deadline is due.
    ada.pingedAt = deadline - 1;
    expect(room.core.nextAlarmAt()).toBe(deadline);
    room.core.alarm(deadline - 1);
    expect(ada.closedWith).toBeUndefined();
    room.core.alarm(deadline);
    expect(ada.closedWith?.code).toBe(docSyncCloseCodes.checkAgain);
    expect(room.core.nextAlarmAt()).toBeNull();
  });

  it("closes a connection whose heartbeat went silent, and one whose session expired", () => {
    const room = makeRoom();
    const quiet = room.connect("edit", { userId: "ada", sessionId: "s1" });
    const expiring = room.connect("edit", {
      userId: "bram",
      sessionId: "s2",
      sessionExpiresAt: start + 10_000,
    });
    expiring.pingedAt = start + 9_000;
    room.core.alarm(start + 10_000);
    expect(expiring.closedWith?.code).toBe(docSyncCloseCodes.checkAgain);
    expect(quiet.closedWith).toBeUndefined();
    room.core.alarm(start + silentAfterMs);
    expect(quiet.closedWith?.code).toBe(docSyncCloseCodes.checkAgain);
  });

  it("compacts waiting updates once the doc went quiet, then sets no alarm on an empty room", () => {
    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada" });
    const doc = new Y.Doc();
    for (const [index, word] of ["one ", "two ", "three"].entries()) {
      room.core.receive(
        ada,
        frame({ kind: "Update", clientSeq: 0, update: typed(word, doc).update }),
        start + index,
      );
    }
    ada.pingedAt = start + 2 + idleCompactionMs;
    room.core.check(
      {
        userId: "ada",
        sessionId: "session-edit",
        sessionExpiresAt: start + 99_000_000,
        role: "edit",
        readAtMicros: start + 2,
      },
      start + 2,
    );
    expect(room.storage.totals().rows).toBe(3);
    // The projection job is due first, a few seconds after the last edit.
    expect(room.core.nextAlarmAt()).toBe(start + 2 + projectionDebounceMs);
    sendProjection(room, start + 2 + projectionDebounceMs);
    expect(room.core.nextAlarmAt()).toBe(start + 2 + idleCompactionMs);

    room.core.alarm(start + 2 + idleCompactionMs);
    expect(room.storage.totals().rows).toBe(1);
    expect(textOf(room.storage.readSnapshot())).toBe("one two three");
    expect(ada.closedWith).toBeUndefined();

    room.core.socketClosed(ada, start + 3 + idleCompactionMs);
    ada.close(1000, "bye");
    expect(room.core.nextAlarmAt()).toBeNull();
  });

  it("compacts at once when the last socket closes", () => {
    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada" });
    const doc = new Y.Doc();
    room.core.receive(
      ada,
      frame({ kind: "Update", clientSeq: 0, update: typed("a", doc).update }),
      start,
    );
    room.core.receive(
      ada,
      frame({ kind: "Update", clientSeq: 0, update: typed("b", doc).update }),
      start,
    );
    ada.close(1000, "bye");
    room.core.socketClosed(ada, start + 1);
    expect(room.storage.totals().rows).toBe(1);
    expect(textOf(room.storage.readSnapshot())).toBe("ab");
    // The last connection gone, the projection job is due at once.
    sendProjection(room, start + 1);
    expect(room.core.nextAlarmAt()).toBeNull();
  });
});

describe("compaction", () => {
  it("merges every update into one row, in one transaction, keeping the exact content", () => {
    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada" });
    const doc = new Y.Doc();
    for (let index = 0; index < compactAfterRows - 1; index += 1) {
      room.core.receive(
        ada,
        frame({ kind: "Update", clientSeq: 0, update: typed(`${index},`, doc).update }),
        start,
      );
    }
    expect(room.storage.totals().rows).toBe(compactAfterRows - 1);
    room.statements.length = 0;
    room.core.receive(
      ada,
      frame({ kind: "Update", clientSeq: 0, update: typed("end", doc).update }),
      start,
    );

    expect(room.storage.totals().rows).toBe(1);
    expect(room.sql.exec("select count(*) as n from doc_updates")[0]?.["n"]).toBe(1);
    const compactionWrites = room.statements.filter(
      (statement) =>
        statement.query.startsWith("delete from doc_updates") ||
        statement.query.startsWith("insert into doc_updates"),
    );
    expect(compactionWrites.length).toBeGreaterThanOrEqual(2);
    expect(compactionWrites.every((statement) => statement.inTransaction)).toBe(true);

    const stored = new Y.Doc();
    Y.applyUpdate(stored, room.storage.readSnapshot());
    expect(stored.getText("body").toJSON()).toBe(doc.getText("body").toJSON());
    expect(Y.encodeStateVector(stored)).toEqual(Y.encodeStateVector(doc));
  });

  it("collects deleted text, so a doc typed and erased again and again never reaches the limit", () => {
    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada" });
    const doc = new Y.Doc();
    const body = doc.getText("body");
    const chunk = "x".repeat(400_000);
    let clientSeq = 0;
    const edit = (change: () => void) => {
      const before = Y.encodeStateVector(doc);
      change();
      clientSeq += 1;
      room.core.receive(
        ada,
        frame({ kind: "Update", clientSeq, update: Y.encodeStateAsUpdate(doc, before) }),
        start + clientSeq,
      );
      expect(ada.frames.at(-1)).toEqual({ kind: "Ack", clientSeq });
    };
    // Ten rounds type 4 MB in all: far past docMaxEncodedBytes without collection.
    for (let round = 0; round < 10; round += 1) {
      edit(() => body.insert(0, chunk));
      edit(() => body.delete(0, chunk.length));
    }
    edit(() => body.insert(0, "still here"));
    room.core.socketClosed(ada, start + clientSeq + 1);
    expect(room.storage.totals().rows).toBe(1);
    expect(room.storage.totals().bytes).toBeLessThan(1_000);
    expect(textOf(room.storage.readSnapshot())).toBe("still here");
  });
});

describe("limits", () => {
  it("refuses an update that would take the doc past its size, without storing or relaying it", () => {
    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada" });
    const bram = room.connect("edit", { userId: "bram", sessionId: "s-bram" });
    const doc = new Y.Doc();
    const big = typed("a".repeat(1_000_000), doc).update;
    room.core.receive(ada, frame({ kind: "Update", clientSeq: 1, update: big }), start);
    expect(ada.frames.at(-1)).toEqual({ kind: "Ack", clientSeq: 1 });
    bram.frames.length = 0;
    ada.frames.length = 0;

    const tooMuch = typed("b".repeat(600_000), doc).update;
    room.core.receive(ada, frame({ kind: "Update", clientSeq: 2, update: tooMuch }), start + 1);
    expect(ada.frames).toEqual([
      {
        kind: "Error",
        code: "doc_too_large",
        message: "This document has reached the size limit.",
        clientSeq: 2,
      },
    ]);
    expect(bram.frames).toEqual([]);
    expect(room.storage.totals().rows).toBe(1);
    expect(textOf(room.storage.readSnapshot())).toHaveLength(1_000_000);
  });

  it("refuses an oversized frame and closes the connection", () => {
    const room = makeRoom();
    const ada = room.connect("edit");
    ada.frames.length = 0;
    room.core.receive(ada, new Uint8Array(docMaxFrameBytes + 1), start);
    expect(ada.frames[0]).toMatchObject({ kind: "Error", code: "doc_too_large" });
    expect(ada.closedWith?.code).toBe(docSyncCloseCodes.policyViolation);
  });

  it("refuses malformed frames, frames only the room sends, and updates that are not Yjs", () => {
    const room = makeRoom();
    const ada = room.connect("edit");
    ada.frames.length = 0;
    room.core.receive(ada, new Uint8Array([0x09, 1, 2]), start);
    room.core.receive(ada, frame({ kind: "Ack", clientSeq: 1 }), start);
    room.core.receive(
      ada,
      frame({ kind: "Update", clientSeq: 4, update: new Uint8Array([255, 255, 255, 1]) }),
      start,
    );
    room.core.receive(ada, "hello?", start);
    expect(
      ada.frames.map((sent) => (sent.kind === "Error" ? [sent.code, sent.clientSeq] : sent.kind)),
    ).toEqual([
      ["invalid_frame", undefined],
      ["invalid_frame", undefined],
      ["invalid_frame", 4],
      ["invalid_frame", undefined],
    ]);
    expect(ada.closedWith).toBeUndefined();
    expect(room.storage.totals().rows).toBe(0);
  });

  it("answers a ping that reaches it, and closes a socket that floods it", () => {
    const room = makeRoom();
    const ada = room.connect("edit");
    room.core.receive(ada, "ping", start);
    expect(ada.texts).toEqual(["pong"]);
    for (let index = 1; index < maxFramesPerWindow; index += 1) {
      room.core.receive(
        ada,
        frame({ kind: "SyncStep1", stateVector: new Uint8Array([0]) }),
        start + 1,
      );
    }
    expect(ada.closedWith).toBeUndefined();
    room.core.receive(
      ada,
      frame({ kind: "SyncStep1", stateVector: new Uint8Array([0]) }),
      start + 2,
    );
    expect(ada.closedWith?.code).toBe(docSyncCloseCodes.policyViolation);
    expect(kinds(ada).filter((kind) => kind === "SyncStep2")).toHaveLength(maxFramesPerWindow - 1);
  });

  it("closes only sockets matching sessionId when sessionEnded is called", () => {
    const room = makeRoom();
    const sessionA = room.connect("edit", { userId: "user-a", sessionId: "session-a" });
    const sessionB = room.connect("edit", { userId: "user-a", sessionId: "session-b" });

    room.core.sessionEnded("session-a");

    expect(sessionA.closedWith).toEqual({
      code: docSyncCloseCodes.accessEnded,
      reason: "session ended",
    });
    expect(sessionB.closedWith).toBeUndefined();
  });
});
