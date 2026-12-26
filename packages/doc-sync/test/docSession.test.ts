import { docFormatVersion } from "@zeke/shared/docRules";
import {
  decodeDocSyncFrame,
  type DocSyncFrame,
  docMaxFrameBytes,
  docSyncProtocolVersion,
  encodeDocSyncFrame,
} from "@zeke/shared/docSyncProtocol";
import { assert, describe, it } from "vitest";
import * as Y from "yjs";
import { docSyncNoticesOf } from "../src/docNotices.ts";
import { makeDocSession } from "../src/docSession.ts";
import { docMaxUpdateBytes } from "../src/docSyncRules.ts";

const docSyncNotices = docSyncNoticesOf("doc");

/**
 * The open doc's state machine (`docSession.ts`), without Effect or I/O:
 * what each frame of the room leads to, and how unsent edits are framed
 * and acknowledged.
 */

const hello = (
  role: "view" | "comment" | "edit",
  formatVersion = 1,
  protocolVersion = docSyncProtocolVersion,
) =>
  encodeDocSyncFrame({
    kind: "Hello",
    protocolVersion,
    role,
    formatVersion,
    maxDocBytes: 1_500_000,
  });

const frame = (value: DocSyncFrame) => encodeDocSyncFrame(value);

const decoded = (bytes: ReadonlyArray<Uint8Array>) => bytes.map((each) => decodeDocSyncFrame(each));

/** An edit typed in a window's copy: answers its update. */
const typed = (ydoc: Y.Doc, text: string) => {
  const before = Y.encodeStateVector(ydoc);
  const field = ydoc.getText("t");
  field.insert(field.length, text);
  return Y.encodeStateAsUpdate(ydoc, before);
};

/** A session of a doc of `kind`, listed at `formatVersion`. */
const ofKind = (kind: "slides" | "sheets" | "whiteboard", formatVersion: number) =>
  makeDocSession({
    sessionId: "s",
    accountId: "a",
    workspaceId: "w",
    docId: "d",
    snapshot: undefined,
    unsent: [],
    listed: { role: "edit", formatVersion },
    kind,
  });

/** A workbook's session, listed at `formatVersion`. */
const workbook = (formatVersion: number) => ofKind("sheets", formatVersion);

const session = (listedRole: "view" | "edit" | null = "edit") =>
  makeDocSession({
    sessionId: "s",
    accountId: "a",
    workspaceId: "w",
    docId: "d",
    snapshot: undefined,
    unsent: [],
    listed: listedRole === null ? undefined : { role: listedRole, formatVersion: 1 },
  });

describe("docSession", () => {
  it("opens with the cached snapshot and unsent edits merged", () => {
    const window = new Y.Doc();
    const first = typed(window, "Saved");
    const second = typed(window, " and unsent");
    const opened = makeDocSession({
      sessionId: "s",
      accountId: "a",
      workspaceId: "w",
      docId: "d",
      snapshot: first,
      unsent: [{ seq: 4, update: second }],
      listed: { role: "edit", formatVersion: 1 },
    });
    const copy = new Y.Doc();
    Y.applyUpdate(copy, opened.encode());
    assert.strictEqual(copy.getText("t").toJSON(), "Saved and unsent");
    assert.strictEqual(opened.state().unsentCount, 1);
    assert.isTrue(opened.state().canEdit);
  });

  it("sends unsent edits as one merged frame, and an Ack takes out only what it names", () => {
    const live = session();
    live.connecting();
    live.opened();
    live.receive(hello("edit"));
    const w = new Y.Doc();
    const u1 = typed(w, "x");
    const u2 = typed(w, "y");
    live.applyLocal(u1);
    live.addPending(u1, 7);
    live.applyLocal(u2);
    live.addPending(u2, 8);
    const sent = decoded(live.flush().frames);
    assert.strictEqual(sent.length, 1);
    assert.deepStrictEqual(sent[0]?.kind === "Update" && sent[0].clientSeq, 8);
    // Nothing is sent twice on the same connection.
    assert.deepStrictEqual(live.flush().frames, []);
    const u3 = typed(w, "z");
    live.applyLocal(u3);
    live.addPending(u3, 9);
    assert.strictEqual(decoded(live.flush().frames).length, 1);
    const acked = live.receive(frame({ kind: "Ack", clientSeq: 8 }));
    assert.deepStrictEqual(acked.removed, [7, 8]);
    assert.deepStrictEqual(
      live.pending().map((each) => each.seq),
      [9],
    );
    // A new connection sends what is still unsent again.
    live.connecting();
    live.opened();
    const resent = decoded(live.receive(hello("edit")).frames);
    assert.deepStrictEqual(resent[0]?.kind === "Update" && resent[0].clientSeq, 9);
  });

  it("matches an Ack to its frame in send order, never by comparing seqs", () => {
    const live = session();
    live.receive(hello("edit"));
    const w = new Y.Doc();
    // The cache could not keep the first edit: it has one of memory's seqs,
    // far above the cache's rowid that the second edit gets.
    const inMemory = typed(w, "x");
    live.applyLocal(inMemory);
    live.addPending(inMemory, undefined);
    const first = decoded(live.flush().frames)[0];
    assert.strictEqual(first?.kind === "Update" && first.clientSeq, 0x8000_0000);
    const onDisk = typed(w, "y");
    live.applyLocal(onDisk);
    live.addPending(onDisk, 57);
    const second = decoded(live.flush().frames)[0];
    assert.strictEqual(second?.kind === "Update" && second.clientSeq, 57);
    // The Ack of the first frame leaves the second, sent after it, waiting.
    const acked = live.receive(frame({ kind: "Ack", clientSeq: 0x8000_0000 }));
    assert.deepStrictEqual(acked.removed, []);
    assert.deepStrictEqual(
      live.pending().map((each) => each.seq),
      [57],
    );
    assert.deepStrictEqual(live.receive(frame({ kind: "Ack", clientSeq: 57 })).removed, [57]);
    assert.strictEqual(live.state().unsentCount, 0);
  });

  it("sends cached edits one per frame when they cannot be merged", () => {
    const valid = typed(new Y.Doc(), "ok");
    const doc = makeDocSession({
      sessionId: "s",
      accountId: "a",
      workspaceId: "w",
      docId: "d",
      snapshot: undefined,
      unsent: [
        { seq: 1, update: Uint8Array.from([255, 1, 2, 3]) },
        { seq: 2, update: valid },
      ],
      listed: { role: "edit", formatVersion: 1 },
    });
    const sent = decoded(doc.receive(hello("edit")).frames);
    assert.deepStrictEqual(
      sent.map((each) => each?.kind === "Update" && each.clientSeq),
      [1, 2],
    );
    // The room drops only the bad one.
    const dropped = doc.receive(
      frame({ kind: "Error", code: "invalid_frame", message: "No.", clientSeq: 1 }),
    );
    assert.deepStrictEqual(dropped.removed, [1]);
    assert.deepStrictEqual(doc.receive(frame({ kind: "Ack", clientSeq: 2 })).removed, [2]);
  });

  it("answers SyncStep1 with nothing, and stops taking edits, when its answer would not fit a frame", () => {
    const big = new Y.Doc();
    big.getText("t").insert(0, "x".repeat(docMaxFrameBytes));
    const doc = makeDocSession({
      sessionId: "s",
      accountId: "a",
      workspaceId: "w",
      docId: "d",
      snapshot: Y.encodeStateAsUpdate(big),
      unsent: [],
      listed: { role: "edit", formatVersion: 1 },
    });
    doc.receive(hello("edit"));
    const step = doc.receive(
      frame({ kind: "SyncStep1", stateVector: Y.encodeStateVector(new Y.Doc()) }),
    );
    // An oversized `SyncStep2` would close the connection at every reconnect.
    const reply = decoded(step.frames)[0];
    assert.deepStrictEqual(reply?.kind === "SyncStep2" && Array.from(reply.update), [0, 0]);
    assert.isTrue(step.stateChanged);
    assert.isNotNull(doc.state().problem);
    assert.isFalse(doc.state().canEdit);
    assert.strictEqual(doc.applyLocal(typed(new Y.Doc(), "more")), "refused");
    // Still too large at the next try.
    doc.connecting();
    assert.isNotNull(doc.state().problem);
  });

  it("starts sending again on a new connection once the copy fits", () => {
    const doc = session();
    doc.receive(hello("edit"));
    doc.receive(frame({ kind: "Error", code: "doc_too_large", message: "No." }));
    assert.isFalse(doc.state().canEdit);
    assert.isTrue(doc.connecting().stateChanged);
    assert.isNull(doc.state().problem);
    doc.receive(hello("edit"));
    assert.strictEqual(doc.applyLocal(typed(new Y.Doc(), "x")), "applied");
  });

  it("sends edits refused as read-only again when edit access comes back", () => {
    const doc = session();
    doc.receive(hello("edit"));
    const update = typed(new Y.Doc(), "x");
    doc.applyLocal(update);
    doc.addPending(update, 1);
    assert.strictEqual(doc.flush().frames.length, 1);
    doc.receive(frame({ kind: "Error", code: "read_only", message: "No.", clientSeq: 1 }));
    assert.strictEqual(doc.state().unsentConflict, "read-only");
    // The room may say so on the same connection.
    doc.receive(hello("view"));
    const again = decoded(doc.receive(hello("edit")).frames);
    assert.deepStrictEqual(
      again.map((each) => each?.kind === "Update" && each.clientSeq),
      [1],
    );
    assert.isNull(doc.state().unsentConflict);
  });

  it("answers the room's SyncStep1 with what it lacks, and a viewer with nothing", () => {
    const editor = session();
    editor.receive(hello("edit"));
    const w = new Y.Doc();
    const update = typed(w, "Mine");
    editor.applyLocal(update);
    const reply = decoded(
      editor.receive(frame({ kind: "SyncStep1", stateVector: Y.encodeStateVector(new Y.Doc()) }))
        .frames,
    )[0];
    const room = new Y.Doc();
    if (reply?.kind !== "SyncStep2") throw new Error("No SyncStep2");
    Y.applyUpdate(room, reply.update);
    assert.strictEqual(room.getText("t").toJSON(), "Mine");

    const viewer = session("view");
    viewer.receive(hello("view"));
    const empty = decoded(
      viewer.receive(frame({ kind: "SyncStep1", stateVector: Y.encodeStateVector(room) })).frames,
    )[0];
    assert.deepStrictEqual(empty?.kind === "SyncStep2" && Array.from(empty.update), [0, 0]);
  });

  it("refuses edits from a viewer, a newer format or protocol, and ignores an empty one", () => {
    const viewer = session("view");
    assert.strictEqual(viewer.applyLocal(typed(new Y.Doc(), "x")), "refused");
    const unknownRole = session(null);
    assert.strictEqual(unknownRole.applyLocal(typed(new Y.Doc(), "x")), "refused");
    const newer = session();
    newer.receive(hello("edit", docFormatVersion + 1));
    assert.isTrue(newer.state().unsupportedFormat);
    assert.strictEqual(newer.applyLocal(typed(new Y.Doc(), "x")), "refused");
    const newerProtocol = session();
    newerProtocol.receive(hello("edit", 1, docSyncProtocolVersion + 1));
    assert.isFalse(newerProtocol.state().canEdit);
    const editor = session();
    assert.strictEqual(editor.applyLocal(new Uint8Array(0)), "empty");
    assert.strictEqual(editor.applyLocal(Uint8Array.from([255, 1, 2, 3])), "invalid");
    assert.isNull(editor.state().problem);
  });

  it("opens a workbook read-only at a format its kind does not know, as a prose doc at a newer one", () => {
    assert.isTrue(workbook(1).state().canEdit);
    const newer = workbook(1);
    newer.receive(hello("edit", 2));
    assert.isTrue(newer.state().unsupportedFormat);
    assert.strictEqual(newer.applyLocal(typed(new Y.Doc(), "x")), "refused");
    // A prose doc at the same format is one this app edits.
    const prose = session();
    prose.receive(hello("edit", 2));
    assert.isFalse(prose.state().unsupportedFormat);
  });

  it("opens a deck read-only at a format its kind does not know, from the list or the room", () => {
    assert.isTrue(ofKind("slides", 1).state().canEdit);
    const listedNewer = ofKind("slides", 2);
    assert.isTrue(listedNewer.state().unsupportedFormat);
    assert.isFalse(listedNewer.state().canEdit);
    const newer = ofKind("slides", 1);
    newer.receive(hello("edit", 2));
    assert.isTrue(newer.state().unsupportedFormat);
    assert.isFalse(newer.state().canEdit);
    assert.strictEqual(newer.applyLocal(typed(new Y.Doc(), "x")), "refused");
  });

  it("judges its format under the kind the list names once it does", () => {
    // Opened unlisted, as a prose doc: format 2 is one a prose doc has.
    const doc = session();
    doc.receive(hello("edit", 2));
    assert.strictEqual(doc.kind(), "doc");
    assert.isTrue(doc.state().canEdit);
    const edit = typed(new Y.Doc(), "unsent");
    doc.applyLocal(edit);
    doc.addPending(edit, 1);
    const named = doc.setKind("sheets");
    assert.isTrue(named.stateChanged);
    assert.strictEqual(doc.kind(), "sheets");
    assert.isTrue(doc.state().unsupportedFormat);
    assert.isFalse(doc.state().canEdit);
    // Its unsent edit can no longer go, as the room's `Hello` would judge it.
    assert.strictEqual(doc.state().unsentConflict, "read-only");
    // Named the kind it has, nothing changes.
    assert.isFalse(doc.setKind("sheets").stateChanged);

    // Named back a kind it may edit, its edits kept meanwhile go at once.
    const w = new Y.Doc();
    const held = makeDocSession({
      sessionId: "s",
      accountId: "a",
      workspaceId: "w",
      docId: "d",
      snapshot: undefined,
      unsent: [{ seq: 4, update: typed(w, "kept") }],
      listed: { role: "edit", formatVersion: 1 },
      kind: "slides",
    });
    held.receive(hello("edit", 2));
    assert.isFalse(held.state().canEdit);
    assert.strictEqual(held.state().unsentConflict, "read-only");
    const back = held.setKind("doc");
    assert.isTrue(back.stateChanged);
    assert.isTrue(held.state().canEdit);
    assert.strictEqual(held.state().unsentConflict, null);
    assert.deepStrictEqual(
      decoded(back.frames).map((each) => each?.kind === "Update" && each.clientSeq),
      [4],
    );
  });

  it("drops an edit too large for a frame, says so, and clears it at the next edit", () => {
    const doc = session();
    doc.receive(hello("edit"));
    const w = new Y.Doc();
    const kept = typed(w, "kept");
    doc.applyLocal(kept);
    doc.addPending(kept, 1);
    const before = doc.encode();

    const paste = typed(new Y.Doc(), "x".repeat(docMaxUpdateBytes + 1));
    assert.isAbove(paste.length, docMaxUpdateBytes);
    assert.strictEqual(doc.applyLocal(paste), "too-large");
    // Nothing of it entered the copy or the unsent edits.
    assert.deepStrictEqual(doc.encode(), before);
    assert.strictEqual(doc.state().unsentCount, 1);
    assert.strictEqual(doc.state().problem, docSyncNotices.editTooLarge);
    assert.isTrue(doc.state().canEdit);

    const next = typed(w, " more");
    assert.strictEqual(doc.applyLocal(next), "applied");
    doc.addPending(next, 2);
    assert.isNull(doc.state().problem);

    assert.strictEqual(doc.applyLocal(paste), "too-large");
    doc.reset();
    assert.isNull(doc.state().problem);
  });

  it("clears why it went offline once a new try starts", () => {
    const doc = session();
    doc.receive(hello("edit"));
    assert.isTrue(doc.offline(docSyncNotices.sessionEnded).stateChanged);
    assert.strictEqual(doc.state().problem, docSyncNotices.sessionEnded);
    assert.isTrue(doc.connecting().stateChanged);
    assert.strictEqual(doc.state().status, "connecting");
    assert.isNull(doc.state().problem);
    doc.receive(hello("edit"));
    assert.strictEqual(doc.state().status, "live");
    assert.isNull(doc.state().problem);
  });

  it("says why it is offline over a dropped edit, and forgets the edit once it may not edit", () => {
    const doc = session();
    doc.receive(hello("edit"));
    assert.strictEqual(
      doc.applyLocal(typed(new Y.Doc(), "x".repeat(docMaxUpdateBytes + 1))),
      "too-large",
    );
    doc.offline(docSyncNotices.sessionEnded);
    assert.strictEqual(doc.state().problem, docSyncNotices.sessionEnded);
    doc.connecting();
    assert.strictEqual(doc.state().problem, docSyncNotices.editTooLarge);
    // Down to view: no edit can clear it any more.
    doc.receive(hello("view"));
    assert.isNull(doc.state().problem);
    doc.receive(hello("edit"));
    assert.isNull(doc.state().problem);
  });

  it("refuses an oversized edit it may not make as refused, with no size notice", () => {
    const viewer = session("view");
    assert.strictEqual(viewer.applyLocal(new Uint8Array(docMaxUpdateBytes + 1)), "refused");
    assert.isNull(viewer.state().problem);
  });

  it("reads the room's errors: read-only keeps edits, too large stops sending, unreadable drops its frame", () => {
    const doc = session();
    doc.receive(hello("edit"));
    const w = new Y.Doc();
    const first = typed(w, "a");
    doc.applyLocal(first);
    doc.addPending(first, 1);
    doc.flush();
    const second = typed(w, "b");
    doc.applyLocal(second);
    doc.addPending(second, 2);
    doc.flush();
    // The room could not read frame 1: its edit goes, frame 2's stays.
    const dropped = doc.receive(
      frame({ kind: "Error", code: "invalid_frame", message: "No.", clientSeq: 1 }),
    );
    assert.deepStrictEqual(dropped.removed, [1]);
    assert.isTrue(dropped.unreadable);
    assert.deepStrictEqual(
      doc.pending().map((each) => each.seq),
      [2],
    );
    doc.receive(frame({ kind: "Error", code: "read_only", message: "No.", clientSeq: 2 }));
    assert.strictEqual(doc.state().unsentConflict, "read-only");
    assert.strictEqual(doc.state().unsentCount, 1);

    const large = session();
    large.receive(hello("edit"));
    large.receive(frame({ kind: "Error", code: "doc_too_large", message: "No." }));
    assert.isNotNull(large.state().problem);
    const update = typed(new Y.Doc(), "c");
    large.applyLocal(update);
    large.addPending(update, 3);
    assert.deepStrictEqual(large.flush().frames, []);
  });

  it("ends with a rescue only when edits are unsent, and a reset clears it", () => {
    const none = session();
    assert.isFalse(none.end("access-ended"));
    assert.strictEqual(none.state().status, "access-ended");
    const some = session();
    const update = typed(new Y.Doc(), "x");
    some.applyLocal(update);
    some.addPending(update, 1);
    assert.isTrue(some.end("deleted"));
    assert.isTrue(some.state().hasUnsentRescue);
    assert.strictEqual(some.applyLocal(typed(new Y.Doc(), "y")), "refused");
    some.reset();
    assert.isFalse(some.state().hasUnsentRescue);
    assert.strictEqual(some.state().unsentCount, 0);
  });
});

describe("presence in an open doc", () => {
  const people = [{ userId: "u1", name: "Priya" }];
  const cursorConnections = ["c1"];
  const remote = {
    connectionId: "c1",
    userId: "u1",
    name: "Priya",
    anchor: "AQID",
    head: "AQID",
  };

  it("passes who is here and others' cursors through, saving nothing", () => {
    const doc = session();
    doc.opened();
    doc.receive(hello("edit"));
    const presence = doc.receive(frame({ kind: "Presence", people, cursorConnections }));
    assert.deepStrictEqual(presence.presence, { people, cursorConnections });
    assert.isFalse(presence.snapshotDirty);
    assert.isFalse(presence.stateChanged);
    const cursor = doc.receive(frame({ kind: "RemoteCursor", ...remote }));
    assert.deepStrictEqual(cursor.cursor, remote);
    assert.isFalse(cursor.snapshotDirty);
    assert.deepStrictEqual(cursor.removed, []);
  });

  it("forgets who is here once the connection drops or the doc ends", () => {
    const doc = session();
    doc.receive(hello("edit"));
    doc.receive(frame({ kind: "Presence", people, cursorConnections }));
    assert.deepStrictEqual(doc.offline().presence, { people: [], cursorConnections: [] });
    // Told once: a second drop says nothing new.
    assert.isUndefined(doc.offline().presence);
    doc.receive(hello("edit"));
    doc.receive(frame({ kind: "Presence", people, cursorConnections }));
    doc.end("access-ended");
    assert.deepStrictEqual(doc.leavePresence().presence, { people: [], cursorConnections: [] });
  });

  it("sends the window's cursor while live, and again on a new connection", () => {
    const doc = session();
    // Not live yet: kept, not sent.
    assert.deepStrictEqual(doc.cursor({ kind: "text", anchor: "AQID", head: "AQIE" }).frames, []);
    assert.deepStrictEqual(decoded(doc.receive(hello("edit")).frames), [
      { kind: "Cursor", anchor: "AQID", head: "AQIE" },
    ]);
    assert.deepStrictEqual(decoded(doc.cursor(null).frames), [
      { kind: "Cursor", anchor: null, head: null },
    ]);
    doc.offline();
    doc.connecting();
    assert.deepStrictEqual(decoded(doc.receive(hello("edit")).frames), []);
  });

  it("never sends a viewer's cursor", () => {
    const doc = session("view");
    doc.receive(hello("view"));
    assert.deepStrictEqual(doc.cursor({ kind: "text", anchor: "AQID", head: "AQID" }).frames, []);
  });

  it("sends a workbook window's cells, and what it types only while it may edit", () => {
    const doc = workbook(1);
    const typing = {
      sheetId: "s-model",
      startRow: 9,
      startCol: 3,
      endRow: 9,
      endCol: 3,
      editing: "1.65",
    };
    assert.deepStrictEqual(doc.cursor({ kind: "cells", cells: typing }).frames, []);
    assert.deepStrictEqual(decoded(doc.receive(hello("edit")).frames), [
      { kind: "Cursor", anchor: null, head: null, cells: typing },
    ]);
    // Down to comment: the selection goes again without the typed value.
    assert.deepStrictEqual(decoded(doc.receive(hello("comment")).frames), [
      { kind: "Cursor", anchor: null, head: null, cells: { ...typing, editing: null } },
    ]);
    // Down to view: nothing at all.
    assert.deepStrictEqual(doc.receive(hello("view")).frames, []);
    assert.deepStrictEqual(doc.cursor({ kind: "cells", cells: typing }).frames, []);
  });

  it("sends a deck window's slide, and its caret only while it may edit", () => {
    const doc = ofKind("slides", 1);
    const typing = {
      slideId: "slide-revenue",
      objectIds: ["el-side"],
      text: { objectId: "el-side", anchor: 3, head: 9 },
    };
    assert.deepStrictEqual(doc.cursor({ kind: "slides", slides: typing }).frames, []);
    assert.deepStrictEqual(decoded(doc.receive(hello("edit")).frames), [
      { kind: "Cursor", anchor: null, head: null, slides: typing },
    ]);
    // Down to comment: the slide and selection go again without the caret.
    assert.deepStrictEqual(decoded(doc.receive(hello("comment")).frames), [
      { kind: "Cursor", anchor: null, head: null, slides: { ...typing, text: null } },
    ]);
    // Down to view: nothing at all.
    assert.deepStrictEqual(doc.receive(hello("view")).frames, []);
    assert.deepStrictEqual(doc.cursor({ kind: "slides", slides: typing }).frames, []);
  });

  it("sends a whiteboard window's place, and its drag and stroke only while it may edit", () => {
    const doc = ofKind("whiteboard", 1);
    const board = {
      pointer: { x: 4, y: 8 },
      itemIds: ["a1"],
      drag: { dx: 2, dy: 0 },
      stroke: { points: [0, 0, 1, 1], color: "ink", width: 5 },
    };
    assert.deepStrictEqual(doc.cursor({ kind: "board", board }).frames, []);
    assert.deepStrictEqual(decoded(doc.receive(hello("edit")).frames), [
      { kind: "Cursor", anchor: null, head: null, board },
    ]);
    assert.deepStrictEqual(decoded(doc.receive(hello("comment")).frames), [
      { kind: "Cursor", anchor: null, head: null, board: { ...board, drag: null, stroke: null } },
    ]);
    assert.deepStrictEqual(doc.receive(hello("view")).frames, []);
    assert.deepStrictEqual(doc.cursor({ kind: "board", board }).frames, []);
  });

  it("keeps a deck viewer's latest place, and sends it once when a role allows it", () => {
    const doc = ofKind("slides", 1);
    doc.receive(hello("view"));
    const first = { slideId: "slide-intro", objectIds: [], text: null };
    const latest = { slideId: "slide-revenue", objectIds: [], text: null };
    assert.deepStrictEqual(doc.cursor({ kind: "slides", slides: first }).frames, []);
    assert.deepStrictEqual(doc.cursor({ kind: "slides", slides: latest }).frames, []);
    assert.deepStrictEqual(decoded(doc.receive(hello("comment")).frames), [
      { kind: "Cursor", anchor: null, head: null, slides: latest },
    ]);
  });

  it("drops a workbook's, a deck's or a whiteboard's refused edits once, and keeps a prose doc's for a rescue", () => {
    for (const [doc, drops] of [
      [workbook(1), true],
      [ofKind("slides", 1), true],
      [ofKind("whiteboard", 1), true],
      [session(), false],
    ] as const) {
      doc.receive(hello("edit"));
      const update = typed(new Y.Doc(), "Mine");
      assert.strictEqual(doc.applyLocal(update), "applied");
      doc.addPending(update, 1);
      assert.isFalse(doc.dropsRefusedEdits());
      const lowered = doc.receive(hello("view"));
      assert.strictEqual(lowered.dropRefused, drops);
      assert.strictEqual(doc.dropsRefusedEdits(), drops);
      // A workbook's lost role is never a conflict to rescue: its edits go.
      assert.strictEqual(doc.state().unsentConflict, drops ? null : "read-only");
      assert.strictEqual(doc.state().problem, drops ? null : docSyncNoticesOf("doc").readOnly);
      assert.isFalse(doc.receive(hello("view")).dropRefused);
    }
  });

  it("drops a workbook's edits the room refuses as read_only, once", () => {
    const doc = workbook(1);
    doc.receive(hello("edit"));
    const update = typed(new Y.Doc(), "Mine");
    doc.applyLocal(update);
    doc.addPending(update, 1);
    assert.lengthOf(doc.flush().frames, 1);
    const refused = doc.receive(
      frame({ kind: "Error", code: "read_only", message: "No.", clientSeq: 1 }),
    );
    assert.isTrue(refused.dropRefused);
    assert.isTrue(doc.dropsRefusedEdits());
    assert.isFalse(doc.state().canEdit);
    assert.strictEqual(doc.applyLocal(typed(new Y.Doc(), "More")), "refused");
    doc.reset();
    assert.isFalse(doc.dropsRefusedEdits());
    assert.strictEqual(doc.state().unsentCount, 0);
  });

  it("keeps a workbook's edits a newer format blocks, as a prose doc's are (never dropped)", () => {
    const doc = workbook(1);
    doc.receive(hello("edit"));
    const update = typed(new Y.Doc(), "Mine");
    doc.applyLocal(update);
    doc.addPending(update, 1);
    // Still `edit`, but this app is out of date for the workbook now.
    const newer = doc.receive(hello("edit", 1, docSyncProtocolVersion + 1));
    assert.isFalse(newer.dropRefused);
    assert.isFalse(doc.dropsRefusedEdits());
    assert.include(doc.state(), {
      unsupportedFormat: true,
      unsentConflict: "read-only",
      unsentCount: 1,
      canEdit: false,
    });
    const newerFormat = workbook(1);
    newerFormat.receive(hello("edit"));
    newerFormat.applyLocal(update);
    newerFormat.addPending(update, 1);
    assert.isFalse(newerFormat.receive(hello("edit", 99)).dropRefused);
    assert.include(newerFormat.state(), { unsentConflict: "read-only", unsentCount: 1 });
  });

  it("keeps a workbook's edits made offline for a rescue when its role goes down", () => {
    const doc = workbook(1);
    const update = typed(new Y.Doc(), "Offline");
    doc.applyLocal(update);
    doc.addPending(update, 1);
    assert.isFalse(doc.receive(hello("view")).dropRefused);
    assert.isFalse(doc.dropsRefusedEdits());
    assert.include(doc.state(), { unsentConflict: "read-only", unsentCount: 1 });
  });

  it("reads a Cursor frame from the room as unreadable", () => {
    const doc = session();
    doc.receive(hello("edit"));
    assert.isTrue(doc.receive(frame({ kind: "Cursor", anchor: null, head: null })).unreadable);
  });
});

const helloWithLimit = (maxDocBytes: number) =>
  frame({
    kind: "Hello",
    protocolVersion: docSyncProtocolVersion,
    role: "edit",
    formatVersion: 1,
    maxDocBytes,
  });

/** Types `bytes` characters into the window's copy and hands them to `doc`. */
const typeInto = (doc: ReturnType<typeof workbook>, window: Y.Doc, bytes: number, seq: number) => {
  const update = typed(window, "x".repeat(bytes));
  assert.strictEqual(doc.applyLocal(update), "applied");
  return doc.addPending(update, seq);
};

describe("a workbook losing access, and the size limit", () => {
  it("keeps a workbook's unsent edits for a rescue when access is removed, never dropping them", () => {
    const doc = workbook(1);
    doc.receive(hello("edit"));
    typeInto(doc, new Y.Doc(), 4, 1);
    assert.isTrue(doc.end("access-ended"));
    assert.isFalse(doc.dropsRefusedEdits());
    assert.include(doc.state(), { status: "access-ended", hasUnsentRescue: true, unsentCount: 1 });
  });

  it("stops dropping a lowered role's refused edits once access is removed after", () => {
    const doc = workbook(1);
    doc.receive(hello("edit"));
    typeInto(doc, new Y.Doc(), 4, 1);
    assert.isTrue(doc.receive(hello("view")).dropRefused);
    assert.isTrue(doc.dropsRefusedEdits());
    doc.end("access-ended");
    assert.isFalse(doc.dropsRefusedEdits());
    assert.isTrue(doc.state().hasUnsentRescue);
  });

  it("warns once the copy passes 80% of the limit the room says", () => {
    const doc = workbook(1);
    doc.receive(helloWithLimit(1_000));
    const window = new Y.Doc();
    typeInto(doc, window, 500, 1);
    assert.strictEqual(doc.state().sizeLimit, "under");
    const step = typeInto(doc, window, 400, 2);
    assert.isTrue(step.stateChanged);
    assert.strictEqual(doc.state().sizeLimit, "near");
    assert.isTrue(doc.state().canEdit);
  });

  it("warns when the room's edits bring the copy near the limit", () => {
    const doc = workbook(1);
    doc.receive(helloWithLimit(1_000));
    const update = typed(new Y.Doc(), "y".repeat(900));
    const step = doc.receive(frame({ kind: "Update", clientSeq: 0, update }));
    assert.isTrue(step.stateChanged);
    assert.strictEqual(doc.state().sizeLimit, "near");
  });

  it("sends a workbook's edits past the limit while live, and drops only what the room refuses", () => {
    const doc = workbook(1);
    doc.receive(helloWithLimit(1_000));
    const window = new Y.Doc();
    typeInto(doc, window, 300, 1);
    assert.lengthOf(doc.flush().frames, 1);
    doc.receive(frame({ kind: "Ack", clientSeq: 1 }));
    typeInto(doc, window, 100, 2);
    assert.lengthOf(doc.flush().frames, 1);
    // Past the limit here, yet still sent: the room decides.
    typeInto(doc, window, 1_200, 3);
    assert.include(doc.state(), { unsentConflict: null, unsentCount: 2 });
    assert.lengthOf(doc.flush().frames, 1);
    // The room took the edit that fit, and refused the one past the limit.
    assert.deepStrictEqual(doc.receive(frame({ kind: "Ack", clientSeq: 2 })).removed, [2]);
    const refused = doc.receive(
      frame({ kind: "Error", code: "doc_too_large", message: "No.", clientSeq: 3 }),
    );
    assert.isTrue(refused.dropRefused);
    assert.isTrue(doc.dropsRefusedEdits());
    assert.deepStrictEqual(
      doc.pending().map((each) => each.seq),
      [3],
    );
    assert.include(doc.state(), {
      sizeLimit: "reached",
      canEdit: false,
      problem: null,
      unsentConflict: null,
    });
    // Dropped, the copy starts over from the room's, whose edits it keeps.
    doc.reset();
    assert.strictEqual(doc.state().unsentCount, 0);
    doc.connecting();
    doc.receive(helloWithLimit(1_000));
    const room = new Y.Doc();
    Y.applyUpdate(room, typed(new Y.Doc(), "x".repeat(900)));
    doc.receive(frame({ kind: "SyncStep2", update: Y.encodeStateAsUpdate(room) }));
    // Still at its limit: no edit is taken, so none is refused (and dropped) again.
    assert.include(doc.state(), { sizeLimit: "reached", canEdit: false });
    assert.strictEqual(doc.applyLocal(typed(window, "z")), "refused");
  });

  it("takes a workbook's edits again once the room's copy is clear of the limit", () => {
    const doc = workbook(1);
    doc.receive(helloWithLimit(1_000));
    typeInto(doc, new Y.Doc(), 1_200, 1);
    doc.flush();
    doc.receive(frame({ kind: "Error", code: "doc_too_large", message: "No.", clientSeq: 1 }));
    doc.reset();
    doc.connecting();
    doc.receive(helloWithLimit(1_000));
    // Before the room's copy arrives, an empty copy says nothing.
    assert.isFalse(doc.state().canEdit);
    doc.receive(frame({ kind: "SyncStep2", update: typed(new Y.Doc(), "small") }));
    assert.include(doc.state(), { sizeLimit: "under", canEdit: true });
  });

  it("takes a workbook's edits again once a collaborator clears the room's copy under the warning", () => {
    const doc = workbook(1);
    doc.receive(helloWithLimit(100_000));
    const room = new Y.Doc();
    typed(room, "x".repeat(95_000));
    doc.receive(frame({ kind: "SyncStep2", update: Y.encodeStateAsUpdate(room) }));
    typeInto(doc, new Y.Doc(), 100, 1);
    doc.flush();
    doc.receive(frame({ kind: "Error", code: "doc_too_large", message: "No.", clientSeq: 1 }));
    doc.reset();
    doc.connecting();
    doc.receive(helloWithLimit(100_000));
    doc.receive(frame({ kind: "SyncStep2", update: Y.encodeStateAsUpdate(room) }));
    assert.include(doc.state(), { sizeLimit: "reached", canEdit: false });
    // A small delete: the rough size never shrinks, yet the copy is measured again.
    const before = Y.encodeStateVector(room);
    room.getText("t").delete(0, 90_000);
    const step = doc.receive(
      frame({ kind: "Update", clientSeq: 0, update: Y.encodeStateAsUpdate(room, before) }),
    );
    assert.isTrue(step.stateChanged);
    assert.include(doc.state(), { sizeLimit: "under", canEdit: true });
  });

  it("ignores a second refusal that answers edits already dropped, so the fresh copy stays editable", () => {
    const doc = workbook(1);
    doc.receive(helloWithLimit(1_000));
    const window = new Y.Doc();
    // Two frames in flight on the same connection, each too large for the room.
    typeInto(doc, window, 1_200, 1);
    assert.lengthOf(doc.flush().frames, 1);
    typeInto(doc, window, 1_200, 2);
    assert.lengthOf(doc.flush().frames, 1);
    const first = doc.receive(
      frame({ kind: "Error", code: "doc_too_large", message: "No.", clientSeq: 1 }),
    );
    assert.isTrue(first.dropRefused);
    // The caller drops both and asks the room again on the same connection.
    doc.reset();
    assert.strictEqual(decoded(doc.opened().frames)[0]?.kind, "SyncStep1");
    const second = doc.receive(
      frame({ kind: "Error", code: "doc_too_large", message: "No.", clientSeq: 2 }),
    );
    assert.isFalse(second.dropRefused);
    assert.isFalse(second.stateChanged);
    assert.include(doc.state(), { problem: null, unsentConflict: null });
    // The room's copy is small: the sheet is editable again.
    doc.receive(frame({ kind: "SyncStep2", update: typed(new Y.Doc(), "small") }));
    assert.include(doc.state(), { sizeLimit: "under", canEdit: true, problem: null });
    assert.strictEqual(doc.applyLocal(typed(window, "z")), "applied");
  });

  it("still locks on a refusal that names no frame (the room refused the whole copy)", () => {
    const doc = workbook(1);
    doc.receive(helloWithLimit(1_000));
    doc.receive(frame({ kind: "Error", code: "doc_too_large", message: "No." }));
    assert.include(doc.state(), { sizeLimit: "reached", canEdit: false });
  });

  it("stops warning once the window deletes the copy back under 80%", () => {
    const doc = workbook(1);
    doc.receive(helloWithLimit(10_000));
    const window = new Y.Doc();
    typeInto(doc, window, 8_500, 1);
    assert.strictEqual(doc.state().sizeLimit, "near");
    const before = Y.encodeStateVector(window);
    window.getText("t").delete(0, 8_000);
    const update = Y.encodeStateAsUpdate(window, before);
    assert.strictEqual(doc.applyLocal(update), "applied");
    const step = doc.addPending(update, 2);
    assert.isTrue(step.stateChanged);
    assert.include(doc.state(), { sizeLimit: "under", canEdit: true });
  });

  it("stops warning once a collaborator deletes the copy back under 80%", () => {
    const doc = workbook(1);
    doc.receive(helloWithLimit(10_000));
    const room = new Y.Doc();
    typed(room, "x".repeat(8_500));
    doc.receive(frame({ kind: "SyncStep2", update: Y.encodeStateAsUpdate(room) }));
    assert.strictEqual(doc.state().sizeLimit, "near");
    const before = Y.encodeStateVector(room);
    room.getText("t").delete(0, 8_000);
    const step = doc.receive(
      frame({ kind: "Update", clientSeq: 0, update: Y.encodeStateAsUpdate(room, before) }),
    );
    assert.isTrue(step.stateChanged);
    assert.include(doc.state(), { sizeLimit: "under", canEdit: true });
  });

  it("stops warning once a collaborator clears one large cell (a single Yjs unit)", () => {
    const doc = workbook(1);
    doc.receive(helloWithLimit(10_000));
    const room = new Y.Doc();
    room.getMap("cells").set("A1", "x".repeat(8_500));
    doc.receive(frame({ kind: "SyncStep2", update: Y.encodeStateAsUpdate(room) }));
    assert.strictEqual(doc.state().sizeLimit, "near");
    const before = Y.encodeStateVector(room);
    room.getMap("cells").delete("A1");
    const update = Y.encodeStateAsUpdate(room, before);
    const step = doc.receive(frame({ kind: "Update", clientSeq: 0, update }));
    assert.isTrue(step.stateChanged);
    assert.include(doc.state(), { sizeLimit: "under", canEdit: true });
  });

  it("keeps a workbook's edits made offline past the limit for a rescue, never dropping them", () => {
    const doc = workbook(1);
    doc.receive(helloWithLimit(1_000));
    doc.offline();
    typeInto(doc, new Y.Doc(), 1_200, 1);
    assert.include(doc.state(), {
      sizeLimit: "reached",
      unsentConflict: "too-large",
      canEdit: false,
      problem: "This sheet has reached its size limit. New edits can't be saved.",
    });
    // Reconnecting, they still do not fit: kept, never sent nor dropped.
    doc.connecting();
    const back = doc.receive(helloWithLimit(1_000));
    assert.isFalse(back.dropRefused);
    assert.deepStrictEqual(back.frames, []);
    assert.isFalse(doc.dropsRefusedEdits());
    assert.include(doc.state(), { unsentConflict: "too-large", unsentCount: 1 });
  });

  it("keeps a workbook's offline edits for a rescue when the room refuses them as too large", () => {
    const doc = workbook(1);
    const window = new Y.Doc();
    typeInto(doc, window, 10, 1);
    doc.receive(helloWithLimit(1_000));
    // Made live, after the offline one: still kept with it.
    typeInto(doc, window, 10, 2);
    assert.lengthOf(doc.flush().frames, 1);
    const refused = doc.receive(
      frame({ kind: "Error", code: "doc_too_large", message: "No.", clientSeq: 2 }),
    );
    assert.isFalse(refused.dropRefused);
    assert.isFalse(doc.dropsRefusedEdits());
    assert.include(doc.state(), {
      sizeLimit: "reached",
      unsentConflict: "too-large",
      unsentCount: 2,
    });
  });

  it("stops saying a workbook reached its limit once the room takes an edit", () => {
    const fits = workbook(1);
    const window = new Y.Doc();
    typeInto(fits, window, 10, 1);
    fits.receive(helloWithLimit(1_000));
    fits.flush();
    fits.receive(frame({ kind: "Error", code: "doc_too_large", message: "No.", clientSeq: 1 }));
    assert.strictEqual(fits.state().sizeLimit, "reached");
    fits.connecting();
    fits.receive(helloWithLimit(1_000));
    fits.flush();
    fits.receive(frame({ kind: "Ack", clientSeq: 1 }));
    assert.include(fits.state(), { sizeLimit: "under", canEdit: true, unsentConflict: null });
  });

  it("keeps a prose doc's words", () => {
    const doc = session();
    doc.receive(frame({ kind: "Error", code: "doc_too_large", message: "No." }));
    assert.strictEqual(doc.state().problem, docSyncNotices.tooLarge);
    assert.include(docSyncNotices.tooLarge, "This doc");
  });
});

/** A deck's session, listed at the first format. */
const deck = () => ofKind("slides", 1);

describe("a deck losing access, a lowered role, and the size limit", () => {
  it("drops a deck's edits the room refuses as read_only once, so none stays on screen", () => {
    const doc = deck();
    doc.receive(hello("edit"));
    const update = typed(new Y.Doc(), "Mine");
    doc.applyLocal(update);
    doc.addPending(update, 1);
    assert.lengthOf(doc.flush().frames, 1);
    const refused = doc.receive(
      frame({ kind: "Error", code: "read_only", message: "No.", clientSeq: 1 }),
    );
    assert.isTrue(refused.dropRefused);
    assert.include(doc.state(), { canEdit: false, unsentConflict: null, problem: null });
    assert.strictEqual(doc.applyLocal(typed(new Y.Doc(), "More")), "refused");
    // The caller starts over from the room's copy: nothing of the edit is left.
    const fresh = new Y.Doc();
    Y.applyUpdate(fresh, doc.reset());
    assert.strictEqual(fresh.getText("t").length, 0);
    assert.isFalse(doc.dropsRefusedEdits());
    assert.strictEqual(doc.state().unsentCount, 0);
  });

  it("ignores a second refusal for deck edits a reset already dropped", () => {
    const doc = deck();
    doc.receive(hello("edit"));
    const window = new Y.Doc();
    typeInto(doc, window, 4, 1);
    assert.lengthOf(doc.flush().frames, 1);
    typeInto(doc, window, 4, 2);
    assert.lengthOf(doc.flush().frames, 1);
    assert.isTrue(doc.receive(hello("view")).dropRefused);
    doc.reset();
    const second = doc.receive(
      frame({ kind: "Error", code: "read_only", message: "No.", clientSeq: 2 }),
    );
    assert.isFalse(second.dropRefused);
    assert.include(doc.state(), { problem: null, unsentConflict: null, unsentCount: 0 });
  });

  it("keeps a deck's edits made offline for a rescue when its role goes down", () => {
    const doc = deck();
    typeInto(doc, new Y.Doc(), 4, 1);
    assert.isFalse(doc.receive(hello("view")).dropRefused);
    assert.isFalse(doc.dropsRefusedEdits());
    assert.include(doc.state(), { unsentConflict: "read-only", unsentCount: 1 });
  });

  it("keeps a deck's unsent edits for a rescue when access is removed, as a deck copy", () => {
    const doc = deck();
    doc.receive(hello("edit"));
    typeInto(doc, new Y.Doc(), 4, 1);
    assert.isTrue(doc.end("access-ended"));
    assert.isFalse(doc.dropsRefusedEdits());
    assert.include(doc.state(), { status: "access-ended", hasUnsentRescue: true, unsentCount: 1 });
    assert.strictEqual(doc.kind(), "slides");
  });

  it("keeps a deck's offline edits past the limit for a rescue, in deck words", () => {
    const doc = deck();
    doc.receive(helloWithLimit(1_000));
    doc.offline();
    typeInto(doc, new Y.Doc(), 1_200, 1);
    assert.include(doc.state(), {
      sizeLimit: "reached",
      unsentConflict: "too-large",
      canEdit: false,
      problem: "This deck has reached its size limit. New edits can't be saved.",
    });
  });

  it("measures a deck at its limit again on each room update, so a collaborator's delete unlocks it", () => {
    const doc = deck();
    doc.receive(helloWithLimit(10_000));
    const room = new Y.Doc();
    typed(room, "x".repeat(9_500));
    doc.receive(frame({ kind: "SyncStep2", update: Y.encodeStateAsUpdate(room) }));
    typeInto(doc, new Y.Doc(), 1_000, 1);
    doc.flush();
    doc.receive(frame({ kind: "Error", code: "doc_too_large", message: "No.", clientSeq: 1 }));
    doc.reset();
    doc.connecting();
    doc.receive(helloWithLimit(10_000));
    doc.receive(frame({ kind: "SyncStep2", update: Y.encodeStateAsUpdate(room) }));
    assert.include(doc.state(), { sizeLimit: "reached", canEdit: false });
    const before = Y.encodeStateVector(room);
    room.getText("t").delete(0, 9_000);
    const step = doc.receive(
      frame({ kind: "Update", clientSeq: 0, update: Y.encodeStateAsUpdate(room, before) }),
    );
    assert.isTrue(step.stateChanged);
    assert.include(doc.state(), { sizeLimit: "under", canEdit: true });
  });
});
