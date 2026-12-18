import {
  applyWorkbookPatchOpsToYDoc,
  readWorkbookCommentAnchors,
  readWorkbookFromYDoc,
  workbookRootNames,
  workbookToYjsUpdate,
} from "@zeke/doc-format/workbook";
import { workbookRootTypes } from "@zeke/doc-format/workbookEditing";
import { type DocSyncFrame } from "@zeke/shared/docSyncProtocol";
import type { StudioSheetPatchOp, StudioSheetsWorkbook } from "@zeke/shared/studioSheets";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { DocKindCommentAnchor } from "../src/docs/docCommentAnchors.ts";
import type { DocCommentMarkRequest } from "../src/docs/docRoomCore.ts";
import { docId, type FakeSocket, frame, makeRoom, start, workspaceId } from "./testDocRoom.ts";

/**
 * Comments on a Space workbook in the real `DocRoomCore`: the room writes
 * only a comment's anchor (its id, sheet and cell or range) for a
 * commenter, who still cannot change the workbook; the anchors sit outside
 * an editor's undo, stay put while an editor changes the cell, keep their
 * sheet through a rename, and drop out when the sheet is deleted. No
 * comment text ever reaches the room, its stored bytes or anyone connected.
 */

/** Text no comment anchor may hold: a comment's body lives in Postgres only. */
const commentText = "Is 42 final? Only commenters read this.";

const workbook: StudioSheetsWorkbook = {
  schemaVersion: 1,
  sheets: [
    {
      sheetId: "sheet-1",
      name: "Budget",
      index: 0,
      cells: { A1: { input: "Revenue" }, B1: { input: "42" }, B2: { input: "=B1*2" } },
    },
    { sheetId: "sheet-2", name: "Data", index: 1, cells: { A1: { input: "1" } } },
  ],
  charts: [],
};

const commentIds = {
  cell: "aaaaaaaa-1111-4111-8111-111111111111",
  range: "bbbbbbbb-2222-4222-8222-222222222222",
  data: "cccccccc-3333-4333-8333-333333333333",
} as const;

/** `ydoc` with `ops` written, as its editor writes them; the update it made. */
const edit = (ydoc: Y.Doc, ops: ReadonlyArray<StudioSheetPatchOp>, origin?: unknown) => {
  const before = Y.encodeStateVector(ydoc);
  ydoc.transact(() => {
    const result = applyWorkbookPatchOpsToYDoc(ydoc, ops);
    if (!result.ok) throw new Error("The edit was refused.");
  }, origin);
  return Y.encodeStateAsUpdate(ydoc, before);
};

/** Applies to `ydoc` every update the room relayed to `socket` from `from` on. */
const deliver = (socket: FakeSocket, ydoc: Y.Doc, from: number) => {
  for (const sent of socket.frames.slice(from)) {
    if (sent.kind === "Update" || sent.kind === "SyncStep2")
      Y.applyUpdate(ydoc, sent.update, "remote");
  }
  return socket.frames.length;
};

/** A workbook room with an editor (holding it in `editorDoc`), a commenter and a viewer. */
const workbookRoom = () => {
  const room = makeRoom();
  const editor = room.connect("edit", { kind: "sheets" });
  const commenter = room.connect("comment", { kind: "sheets" });
  const viewer = room.connect("view", { kind: "sheets" });
  const editorDoc = new Y.Doc();
  Y.applyUpdate(editorDoc, workbookToYjsUpdate(workbook));
  let clientSeq = 0;
  let now = start + 1;
  const send = (socket: FakeSocket, update: Uint8Array) => {
    clientSeq += 1;
    now += 1;
    room.core.receive(socket, frame({ kind: "Update", clientSeq, update }), now);
  };
  send(editor, Y.encodeStateAsUpdate(editorDoc));
  const anchor = (commentId: string, at: DocKindCommentAnchor) => {
    now += 1;
    const request: DocCommentMarkRequest = { workspaceId, docId, commentId, anchor: at };
    return room.core.addCommentMark(request, now);
  };
  /** The room's stored workbook, read into a fresh Y.Doc. */
  const stored = () => {
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, room.storage.readSnapshot());
    return ydoc;
  };
  return { room, editor, commenter, viewer, editorDoc, send, anchor, stored };
};

/** Every byte a socket received in updates, as text to search. */
const receivedBytes = (frames: ReadonlyArray<DocSyncFrame>) =>
  frames
    .flatMap((sent) => (sent.kind === "Update" || sent.kind === "SyncStep2" ? [sent.update] : []))
    .map((update) => Buffer.from(update).toString("latin1"))
    .join("");

describe("a workbook room's comment anchors", () => {
  it("anchors a cell and a range while an editor changes that cell", () => {
    const { room, editor, commenter, editorDoc, send, anchor, stored } = workbookRoom();
    // The editor changes B1 before seeing any anchor.
    const changedEarly = edit(editorDoc, [
      { op: "set_cell", sheetId: "sheet-1", cell: "B1", input: "43" },
    ]);

    const seenBefore = editor.frames.length;
    const commenterSeen = commenter.frames.length;
    expect(anchor(commentIds.cell, { kind: "cell", sheetId: "sheet-1", start: "B1" })).toBe(true);
    // A range given bottom-right first is kept top-left first.
    expect(
      anchor(commentIds.range, { kind: "cell", sheetId: "sheet-1", start: "B2", end: "A1" }),
    ).toBe(true);
    // Each anchor was relayed to everyone, the commenter included.
    expect(editor.frames.slice(seenBefore).map((sent) => sent.kind)).toEqual(["Update", "Update"]);
    expect(commenter.frames.slice(commenterSeen).map((sent) => sent.kind)).toEqual([
      "Update",
      "Update",
    ]);

    send(editor, changedEarly);
    expect(editor.frames.at(-1)).toMatchObject({ kind: "Ack" });
    deliver(editor, editorDoc, seenBefore);
    // Changing the commented cell again, after the anchors arrived.
    send(
      editor,
      edit(editorDoc, [{ op: "set_cell", sheetId: "sheet-1", cell: "B1", input: "44" }]),
    );

    const final = stored();
    expect(readWorkbookFromYDoc(final).sheets[0]?.cells["B1"]?.input).toBe("44");
    expect(readWorkbookCommentAnchors(final)).toEqual(
      new Map([
        [commentIds.cell, { sheetId: "sheet-1", start: "B1", end: null }],
        [commentIds.range, { sheetId: "sheet-1", start: "A1", end: "B2" }],
      ]),
    );
    expect(readWorkbookCommentAnchors(editorDoc)).toEqual(readWorkbookCommentAnchors(final));
    // The workbook itself reads as the editor wrote it.
    expect(readWorkbookFromYDoc(final)).toEqual(readWorkbookFromYDoc(editorDoc));
    expect(room.core.readSnapshot()?.lastEditedBy).toBe("user-edit");
  });

  it("still refuses the commenter's own change to the workbook", () => {
    const { room, editor, commenter, send, anchor, stored } = workbookRoom();
    expect(anchor(commentIds.cell, { kind: "cell", sheetId: "sheet-1", start: "B1" })).toBe(true);
    const rows = room.storage.totals().rows;
    const sneaky = stored();
    const before = Y.encodeStateVector(sneaky);
    applyWorkbookPatchOpsToYDoc(sneaky, [
      { op: "set_cell", sheetId: "sheet-1", cell: "B1", input: "0" },
    ]);
    sneaky.getMap(workbookRootNames.commentAnchors).set("forged", {
      sheetId: "sheet-2",
      start: "A1",
    });
    editor.frames.splice(0);
    send(commenter, Y.encodeStateAsUpdate(sneaky, before));
    expect(commenter.frames.at(-1)).toMatchObject({ kind: "Error", code: "read_only" });
    expect(room.storage.totals().rows).toBe(rows);
    expect(editor.frames).toEqual([]);
    expect([...readWorkbookCommentAnchors(stored()).keys()]).toEqual([commentIds.cell]);
    expect(readWorkbookFromYDoc(stored()).sheets[0]?.cells["B1"]?.input).toBe("42");
  });

  it("keeps anchors through an editor's undo and redo", () => {
    const { editor, editorDoc, send, anchor, stored } = workbookRoom();
    const tracked = Symbol("space workbook edit");
    const undo = new Y.UndoManager(workbookRootTypes(editorDoc), {
      trackedOrigins: new Set([tracked]),
      captureTimeout: Number.POSITIVE_INFINITY,
    });
    send(
      editor,
      edit(editorDoc, [{ op: "set_cell", sheetId: "sheet-1", cell: "B1", input: "43" }], tracked),
    );
    undo.stopCapturing();
    send(
      editor,
      edit(editorDoc, [{ op: "set_cell", sheetId: "sheet-1", cell: "C1", input: "x" }], tracked),
    );
    const seen = editor.frames.length;
    expect(anchor(commentIds.cell, { kind: "cell", sheetId: "sheet-1", start: "B1" })).toBe(true);
    expect(
      anchor(commentIds.range, { kind: "cell", sheetId: "sheet-1", start: "A1", end: "C1" }),
    ).toBe(true);
    deliver(editor, editorDoc, seen);

    for (const step of [() => undo.undo(), () => undo.undo(), () => undo.redo()]) {
      const before = Y.encodeStateVector(editorDoc);
      expect(step()).not.toBeNull();
      send(editor, Y.encodeStateAsUpdate(editorDoc, before));
      expect(editor.frames.at(-1)).toMatchObject({ kind: "Ack" });
      expect([...readWorkbookCommentAnchors(stored()).keys()].toSorted()).toEqual(
        [commentIds.cell, commentIds.range].toSorted(),
      );
    }
    expect(readWorkbookFromYDoc(stored()).sheets[0]?.cells["B1"]?.input).toBe("43");
    undo.destroy();
  });

  it("keeps a comment on its sheet through a rename, and drops it when the sheet is deleted", () => {
    const { editor, editorDoc, send, anchor, stored } = workbookRoom();
    expect(anchor(commentIds.cell, { kind: "cell", sheetId: "sheet-1", start: "B1" })).toBe(true);
    expect(anchor(commentIds.data, { kind: "cell", sheetId: "sheet-2", start: "A1" })).toBe(true);
    deliver(editor, editorDoc, 0);

    send(editor, edit(editorDoc, [{ op: "rename_sheet", sheetId: "sheet-1", name: "Forecast" }]));
    expect(readWorkbookFromYDoc(stored()).sheets[0]?.name).toBe("Forecast");
    expect(readWorkbookCommentAnchors(stored()).get(commentIds.cell)).toEqual({
      sheetId: "sheet-1",
      start: "B1",
      end: null,
    });

    send(editor, edit(editorDoc, [{ op: "delete_sheet", sheetId: "sheet-2" }]));
    expect([...readWorkbookCommentAnchors(stored()).keys()]).toEqual([commentIds.cell]);
    // The entry stays in the map: the comment is listed without an anchor.
    expect(stored().getMap(workbookRootNames.commentAnchors).has(commentIds.data)).toBe(true);
    // The room anchors nothing on a deleted sheet.
    expect(anchor(commentIds.range, { kind: "cell", sheetId: "sheet-2", start: "A1" })).toBe(false);
  });

  it("sends a viewer and stores no comment text, only where each comment stands", () => {
    const { room, viewer, editor, anchor, stored } = workbookRoom();
    expect(anchor(commentIds.cell, { kind: "cell", sheetId: "sheet-1", start: "B1" })).toBe(true);
    expect(
      anchor(commentIds.range, { kind: "cell", sheetId: "sheet-1", start: "A1", end: "B2" }),
    ).toBe(true);
    // A viewer joining late syncs the whole workbook, anchors included.
    const late = room.connect("view", { kind: "sheets", userId: "late", sessionId: "s-late" });
    room.core.receive(
      late,
      frame({ kind: "SyncStep1", stateVector: Y.encodeStateVector(new Y.Doc()) }),
      start + 50,
    );
    expect(late.frames.map((sent) => sent.kind)).toContain("SyncStep2");
    const stores = Buffer.from(room.storage.readSnapshot()).toString("latin1");
    for (const bytes of [receivedBytes(viewer.frames), receivedBytes(late.frames), stores]) {
      expect(bytes).toContain(commentIds.cell);
      expect(bytes).not.toContain(commentText);
      expect(bytes).not.toContain("Only commenters");
    }
    // A doc room tells no one of comments: `DocCommentsChanged` is the workspace room's.
    for (const socket of [viewer, late]) {
      expect(JSON.stringify(socket.frames)).not.toContain("DocCommentsChanged");
    }
    // Each anchor's entry holds where it stands, and nothing else.
    const entries: Record<string, object> = stored()
      .getMap(workbookRootNames.commentAnchors)
      .toJSON();
    expect(entries).toEqual({
      [commentIds.cell]: { sheetId: "sheet-1", start: "B1" },
      [commentIds.range]: { sheetId: "sheet-1", start: "A1", end: "B2" },
    });
    expect(editor.frames.filter((sent) => sent.kind === "Error")).toEqual([]);
  });

  it("refuses a request of another kind or off the workbook, and a deck room refuses a cell", () => {
    const { room, anchor } = workbookRoom();
    const snapshot = room.storage.readSnapshot();
    expect(
      room.core.addCommentMark(
        {
          workspaceId,
          docId,
          commentId: commentIds.cell,
          anchorStart: new Uint8Array([1, 2]),
          anchorEnd: new Uint8Array([3]),
        },
        start + 10,
      ),
    ).toBe(false);
    expect(anchor(commentIds.cell, { kind: "slide", slideId: "sheet-1" })).toBe(false);
    expect(anchor(commentIds.cell, { kind: "cell", sheetId: "sheet-missing", start: "A1" })).toBe(
      false,
    );
    expect(anchor(commentIds.cell, { kind: "cell", sheetId: "x".repeat(200), start: "A1" })).toBe(
      false,
    );
    expect(anchor(commentIds.cell, { kind: "cell", sheetId: "sheet-1", start: "a1" })).toBe(false);
    expect(room.storage.readSnapshot()).toEqual(snapshot);

    const deck = makeRoom();
    const deckEditor = deck.connect("edit", { kind: "slides" });
    deck.core.receive(
      deckEditor,
      frame({ kind: "Update", clientSeq: 1, update: workbookToYjsUpdate(workbook) }),
      start + 1,
    );
    const rows = deck.storage.totals().rows;
    expect(
      deck.core.addCommentMark(
        {
          workspaceId,
          docId,
          commentId: commentIds.cell,
          anchor: { kind: "cell", sheetId: "sheet-1", start: "A1" },
        },
        start + 2,
      ),
    ).toBe(false);
    expect(deck.storage.totals().rows).toBe(rows);
  });
});
