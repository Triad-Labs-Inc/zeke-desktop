import {
  applyWorkbookPatchOpsToYDoc,
  readWorkbookFromYDoc,
  workbookFormatVersionKey,
  workbookFromYjsUpdate,
  workbookRootNames,
  workbookToYjsUpdate,
} from "@zeke/doc-format/workbook";
import { docKindFormatVersions } from "@zeke/shared/docRules";
import type { StudioSheetPatchOp, StudioSheetsWorkbook } from "@zeke/shared/studioSheets";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { makeDocRoomCore } from "../src/docs/docRoomCore.ts";
import { compactAfterRows, makeDocRoomStorage } from "../src/docs/docRoomStorage.ts";
import { type FakeSocket, frame, makeRoom, start } from "./testDocRoom.ts";

/**
 * A Space workbook (`workbookYjsLayout.ts` in `@zeke/doc-format`) edited by many
 * people at once on the real `DocRoomCore` and storage: every client sends
 * its own plain Yjs update before seeing anyone else's, the room relays
 * them, and every client and the room end with the same workbook.
 */

const baseWorkbook: StudioSheetsWorkbook = {
  schemaVersion: 1,
  sheets: [
    {
      sheetId: "sheet-1",
      name: "Summary",
      index: 0,
      frozenRows: 1,
      cells: { A1: { input: "Region", style: { bold: true } } },
    },
    { sheetId: "sheet-2", name: "Budget", index: 1, cells: { A1: { input: "40" } } },
  ],
  charts: [],
};

interface Client {
  readonly socket: FakeSocket;
  readonly doc: Y.Doc;
  clientSeq: number;
  seen: number;
}

/** A sheets room with `count` editors, each holding the base workbook. */
const workbookRoom = (count: number) => {
  const room = makeRoom();
  const base = workbookToYjsUpdate(baseWorkbook);
  const clients: Array<Client> = Array.from({ length: count }, (_, index) => {
    const socket = room.connect("edit", {
      userId: `user-${index}`,
      sessionId: `session-${index}`,
      kind: "sheets",
    });
    const doc = new Y.Doc();
    Y.applyUpdate(doc, base);
    return { socket, doc, clientSeq: 0, seen: 0 };
  });
  let now = start + 1;
  room.core.receive(clients[0]!.socket, frame({ kind: "Update", clientSeq: 0, update: base }), now);

  /** Sends what `client` changed with `ops` since `before`, as its editor would. */
  const edit = (client: Client, ops: ReadonlyArray<StudioSheetPatchOp>) => {
    const before = Y.encodeStateVector(client.doc);
    expect(applyWorkbookPatchOpsToYDoc(client.doc, ops)).toMatchObject({ ok: true });
    const update = Y.encodeStateAsUpdate(client.doc, before);
    client.clientSeq += 1;
    now += 1;
    room.core.receive(
      client.socket,
      frame({ kind: "Update", clientSeq: client.clientSeq, update }),
      now,
    );
    expect(client.socket.frames.at(-1)).toEqual({ kind: "Ack", clientSeq: client.clientSeq });
  };

  /** Applies every update the room relayed to each client since it last looked. */
  const deliver = () => {
    for (const client of clients) {
      for (const sent of client.socket.frames.slice(client.seen)) {
        if (sent.kind === "Update") Y.applyUpdate(client.doc, sent.update);
      }
      client.seen = client.socket.frames.length;
    }
  };

  const roomWorkbook = () => {
    const snapshot = room.core.readSnapshot();
    if (snapshot === null) throw new Error("The room holds no snapshot.");
    return workbookFromYjsUpdate(snapshot.update);
  };

  /** Every client's workbook and the room's, which must all be the same. */
  const converged = () => {
    deliver();
    const fromRoom = roomWorkbook();
    for (const client of clients) {
      expect(readWorkbookFromYDoc(client.doc)).toEqual(fromRoom);
    }
    return fromRoom;
  };

  /** The client at `index`. */
  const client = (index: number): Client => {
    const found = clients[index];
    if (found === undefined) throw new Error(`No client ${index}.`);
    return found;
  };

  return { room, client, edit, deliver, converged };
};

describe("a Space workbook's room", () => {
  it("keeps every edit of ten people at once: different cells and different properties of one", () => {
    const { client, edit, converged } = workbookRoom(10);
    // Nobody sees anyone else's edit before sending their own.
    edit(client(0), [{ op: "set_cell", sheetId: "sheet-1", cell: "A2", input: "North" }]);
    edit(client(1), [{ op: "set_cell", sheetId: "sheet-1", cell: "A3", input: "South" }]);
    edit(client(2), [{ op: "set_cell", sheetId: "sheet-2", cell: "B5", input: "=Summary!A2" }]);
    edit(client(3), [{ op: "set_column_width", sheetId: "sheet-1", column: "C", width: 140 }]);
    edit(client(4), [{ op: "set_freeze", sheetId: "sheet-2", frozenRows: 2, frozenCols: 1 }]);
    edit(client(5), [{ op: "set_cell", sheetId: "sheet-1", cell: "C3", input: "1250.5" }]);
    edit(client(6), [
      { op: "set_cell", sheetId: "sheet-1", cell: "C3", numberFormat: "$#,##0.00" },
    ]);
    edit(client(7), [{ op: "set_cell", sheetId: "sheet-1", cell: "C3", style: { bold: true } }]);
    edit(client(8), [{ op: "set_cell", sheetId: "sheet-1", cell: "C3", style: { italic: true } }]);
    edit(client(9), [
      { op: "set_cell", sheetId: "sheet-1", cell: "C3", style: { bgColor: "#FFEEAA" } },
    ]);

    const workbook = converged();
    const [summary, budget] = workbook.sheets;
    expect(summary?.cells).toEqual({
      A1: { input: "Region", style: { bold: true } },
      A2: { input: "North" },
      A3: { input: "South" },
      C3: {
        input: "1250.5",
        numberFormat: "$#,##0.00",
        style: { bold: true, italic: true, bgColor: "#FFEEAA" },
      },
    });
    expect(summary?.columnWidths).toEqual({ "3": 140 });
    expect(budget).toMatchObject({ frozenRows: 2, frozenCols: 1 });
    expect(budget?.cells["B5"]).toEqual({ input: "=Summary!A2" });
  });

  it("ends every client with the same value when two write one cell at once", () => {
    const { client, edit, converged } = workbookRoom(3);
    const [ada, bram] = [client(0), client(1)];
    edit(ada, [{ op: "set_cell", sheetId: "sheet-1", cell: "B2", input: "Ada's" }]);
    edit(bram, [{ op: "set_cell", sheetId: "sheet-1", cell: "B2", input: "Bram's" }]);
    const value = converged().sheets[0]?.cells["B2"]?.input;
    expect(["Ada's", "Bram's"]).toContain(value);
  });

  it("keeps a formula on a sheet renamed while it was typed, and after", () => {
    const { client, edit, deliver, converged } = workbookRoom(2);
    const [ada, bram] = [client(0), client(1)];
    // At once: Ada types a formula naming Budget while Bram renames Budget.
    edit(ada, [
      { op: "set_cell", sheetId: "sheet-1", cell: "B2", input: '=Budget!A1*2&"Budget!A1"' },
    ]);
    edit(bram, [{ op: "rename_sheet", sheetId: "sheet-2", name: "Plan 2027" }]);
    expect(converged().sheets[0]?.cells["B2"]?.input).toBe("='Plan 2027'!A1*2&\"Budget!A1\"");

    // In turn: Ada types with the new name, then Bram renames again.
    deliver();
    edit(ada, [
      { op: "set_cell", sheetId: "sheet-1", cell: "B3", input: "=SUM('Plan 2027'!A1:A3)" },
    ]);
    deliver();
    edit(bram, [{ op: "rename_sheet", sheetId: "sheet-2", name: "Forecast" }]);
    const workbook = converged();
    expect(workbook.sheets.map((sheet) => sheet.name)).toEqual(["Summary", "Forecast"]);
    expect(workbook.sheets[0]?.cells["B2"]?.input).toBe('=Forecast!A1*2&"Budget!A1"');
    expect(workbook.sheets[0]?.cells["B3"]?.input).toBe("=SUM(Forecast!A1:A3)");
  });

  it("compacts, then reopens cold with the same workbook", () => {
    const { room, client, edit, converged } = workbookRoom(2);
    const [ada, bram] = [client(0), client(1)];
    for (let row = 2; row <= compactAfterRows + 1; row += 1) {
      edit(row % 2 === 0 ? ada : bram, [
        { op: "set_cell", sheetId: "sheet-1", cell: `A${row}`, input: `Row ${row}` },
      ]);
    }
    edit(ada, [{ op: "set_cell", sheetId: "sheet-1", cell: "A2", input: null }]);
    const workbook = converged();
    // The base and the first 49 edits were compacted into one row; two came after.
    expect(room.storage.totals().rows).toBe(3);

    const cold = makeDocRoomStorage(room.sql);
    const reopened = makeDocRoomCore({ storage: cold, sockets: () => [] });
    const snapshot = reopened.readSnapshot();
    expect(snapshot?.kind).toBe("sheets");
    expect(workbookFromYjsUpdate(snapshot?.update ?? new Uint8Array())).toEqual(workbook);
    expect(workbook.sheets[0]?.cells["A2"]).toBeUndefined();
    expect(workbook.sheets[0]?.cells[`A${compactAfterRows + 1}`]).toEqual({
      input: `Row ${compactAfterRows + 1}`,
    });
    expect(Object.keys(workbook.sheets[0]?.cells ?? {})).toHaveLength(compactAfterRows);
  });

  it("refuses an update announcing a workbook format it does not know, keeping its stored one", () => {
    const { room, client } = workbookRoom(1);
    const stored = room.storage.readMeta()?.formatVersion;
    expect(stored).toBe(docKindFormatVersions.sheets);
    for (const [clientSeq, version] of [
      [1, docKindFormatVersions.sheets + 1],
      [2, 2 ** 53 - 1],
    ] as const) {
      const doc = new Y.Doc();
      doc.getMap(workbookRootNames.meta).set(workbookFormatVersionKey(version), true);
      room.core.receive(
        client(0).socket,
        frame({ kind: "Update", clientSeq, update: Y.encodeStateAsUpdate(doc) }),
        start + 10 + clientSeq,
      );
      expect(client(0).socket.frames.at(-1)).toMatchObject({
        kind: "Error",
        code: "invalid_frame",
        clientSeq,
      });
    }
    expect(room.storage.readMeta()?.formatVersion).toBe(stored);
    const snapshot = room.core.readSnapshot();
    expect(workbookFromYjsUpdate(snapshot?.update ?? new Uint8Array())).toEqual(baseWorkbook);
  });
});
