import { docYjsFragmentName } from "@zeke/doc-format";
import { docTableFormatVersion } from "@zeke/shared/docRules";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { makeDocRoomCore } from "../src/docs/docRoomCore.ts";
import { compactAfterRows, makeDocRoomStorage } from "../src/docs/docRoomStorage.ts";
import { docId, frame, makeRoom, start, workspaceId } from "./testDocRoom.ts";
import { makeSql } from "./testDocRoomSql.ts";

/**
 * A doc room of a kind other than prose (`docKindFormats.ts`) on the real
 * `DocRoomCore` and storage: it takes plain Yjs updates, holds its kind
 * from the first connect, refuses a connect of another kind, and skips
 * what only prose docs have.
 */

/** An edit to a workbook-like doc: one cell of a Yjs map set. */
const setCell = (doc: Y.Doc, key: string, value: string) => {
  const before = Y.encodeStateVector(doc);
  doc.getMap("cells").set(key, value);
  return Y.encodeStateAsUpdate(doc, before);
};

const cellsOf = (update: Uint8Array) => {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, update);
  return doc.getMap("cells").toJSON();
};

const connectRequest = (kind: "doc" | "slides" | "sheets" | undefined) => ({
  workspaceId,
  docId,
  userId: "user-x",
  userName: "X",
  sessionId: "session-x",
  sessionExpiresAt: start + 60_000,
  role: "edit" as const,
  formatVersion: 1,
  readAtMicros: start,
  spaceId: null,
  ...(kind === undefined ? {} : { kind }),
});

describe("a workbook's room", () => {
  it("relays plain Yjs map updates between two editors, compacts, and reopens cold", () => {
    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada", sessionId: "s-ada", kind: "sheets" });
    const bram = room.connect("edit", { userId: "bram", sessionId: "s-bram", kind: "sheets" });
    for (const socket of [ada, bram]) socket.frames.length = 0;

    const adaDoc = new Y.Doc();
    const first = setCell(adaDoc, "A1", "Revenue");
    room.core.receive(ada, frame({ kind: "Update", clientSeq: 1, update: first }), start + 1);
    expect(ada.frames).toEqual([{ kind: "Ack", clientSeq: 1 }]);
    expect(bram.frames).toEqual([{ kind: "Update", clientSeq: 0, update: first }]);

    const bramDoc = new Y.Doc();
    Y.applyUpdate(bramDoc, first);
    let now = start + 2;
    for (let row = 1; row < compactAfterRows; row += 1) {
      const update = setCell(bramDoc, `B${row}`, String(row));
      room.core.receive(bram, frame({ kind: "Update", clientSeq: row, update }), now);
      now += 1;
      expect(ada.frames.at(-1)).toEqual({ kind: "Update", clientSeq: 0, update });
    }
    // The 50th update compacted every row into one.
    expect(room.storage.totals().rows).toBe(1);
    expect(room.storage.readMeta()?.formatVersion).toBe(1);

    // Cold: a fresh storage and core over the same SQLite, as after eviction.
    const cold = makeDocRoomStorage(room.sql);
    const reopened = makeDocRoomCore({ storage: cold, sockets: () => [] });
    expect(cold.readMeta()?.kind).toBe("sheets");
    const snapshot = reopened.readSnapshot();
    expect(snapshot?.kind).toBe("sheets");
    const cells = snapshot === null ? {} : cellsOf(snapshot.update);
    expect(cells["A1"]).toBe("Revenue");
    expect(cells[`B${compactAfterRows - 1}`]).toBe(String(compactAfterRows - 1));
    expect(Object.keys(cells)).toHaveLength(compactAfterRows);
    expect(reopened.admit(connectRequest("sheets"), now)).toEqual({ kind: "admitted" });
  });

  it("reads no prose format in its updates: a table element raises nothing", () => {
    const sheets = makeRoom();
    const editor = sheets.connect("edit", { kind: "sheets" });
    const prose = makeRoom({ docId: "33333333-3333-4333-8333-333333333333" });
    const proseEditor = prose.connect("edit");
    const doc = new Y.Doc();
    doc.getXmlFragment(docYjsFragmentName).insert(0, [new Y.XmlElement("table")]);
    const update = Y.encodeStateAsUpdate(doc);

    sheets.core.receive(editor, frame({ kind: "Update", clientSeq: 1, update }), start + 1);
    prose.core.receive(proseEditor, frame({ kind: "Update", clientSeq: 1, update }), start + 1);
    expect(sheets.storage.readMeta()?.formatVersion).toBe(1);
    expect(prose.storage.readMeta()?.formatVersion).toBe(docTableFormatVersion);
  });

  it("marks no comment: the request stores nothing", () => {
    const room = makeRoom();
    const editor = room.connect("edit", { kind: "sheets" });
    room.core.receive(
      editor,
      frame({ kind: "Update", clientSeq: 1, update: setCell(new Y.Doc(), "A1", "x") }),
      start + 1,
    );
    const rows = room.storage.totals().rows;
    const anchor = Y.encodeRelativePosition(
      Y.createRelativePositionFromTypeIndex(new Y.Doc().getText("t"), 0),
    );
    expect(
      room.core.addCommentMark(
        {
          workspaceId,
          docId,
          commentId: "44444444-4444-4444-8444-444444444444",
          anchorStart: anchor,
          anchorEnd: anchor,
        },
        start + 2,
      ),
    ).toBe(false);
    expect(room.storage.totals().rows).toBe(rows);
  });
});

describe("a connect of another kind", () => {
  it("is refused by a workbook's room, prose or deck alike", () => {
    const room = makeRoom();
    room.connect("edit", { kind: "sheets" });
    expect(room.core.admit(connectRequest("doc"), start)).toEqual({ kind: "refused" });
    expect(room.core.admit(connectRequest("slides"), start)).toEqual({ kind: "refused" });
    // A Worker from before kinds connects as prose.
    expect(room.core.admit(connectRequest(undefined), start)).toEqual({ kind: "refused" });
    expect(room.core.admit(connectRequest("sheets"), start)).toEqual({ kind: "admitted" });
  });

  it("is refused by a prose doc's room", () => {
    const room = makeRoom();
    room.connect("edit", { kind: "doc" });
    expect(room.core.admit(connectRequest("sheets"), start)).toEqual({ kind: "refused" });
    expect(room.core.admit(connectRequest("slides"), start)).toEqual({ kind: "refused" });
    expect(room.core.admit(connectRequest(undefined), start)).toEqual({ kind: "admitted" });
  });

  it("is refused once a room from before kinds took the kind of its next connect", () => {
    const { sql } = makeSql();
    // A room made before kinds: its meta has no kind column.
    sql.exec(
      `create table doc_meta (id integer primary key check (id = 1), workspace_id text not null,
        doc_id text not null, format_version integer not null, updated_at integer not null)`,
    );
    sql.exec(
      "insert into doc_meta (id, workspace_id, doc_id, format_version, updated_at) values (1, ?, ?, 1, ?)",
      workspaceId,
      docId,
      start,
    );
    const storage = makeDocRoomStorage(sql);
    expect(storage.readMeta()?.kind).toBeNull();
    const core = makeDocRoomCore({ storage, sockets: () => [] });
    expect(core.admit(connectRequest("slides"), start)).toEqual({ kind: "admitted" });
    expect(storage.readMeta()?.kind).toBe("slides");
    expect(core.admit(connectRequest("doc"), start)).toEqual({ kind: "refused" });
  });
});

describe("seeding a new doc's room", () => {
  it("takes the seed's kind and reads the seed as that kind", () => {
    const room = makeRoom();
    const update = setCell(new Y.Doc(), "A1", "Seeded");
    expect(
      room.core.seedSnapshot(
        { workspaceId, docId, formatVersion: 1, update, kind: "slides" },
        start,
      ),
    ).toBe(true);
    expect(room.storage.readMeta()?.kind).toBe("slides");
    expect(room.core.readSnapshot()?.kind).toBe("slides");
    expect(room.core.admit(connectRequest("doc"), start)).toEqual({ kind: "refused" });
    expect(room.core.admit(connectRequest("slides"), start)).toEqual({ kind: "admitted" });
  });
});
