import {
  type DocBoardCursor,
  type DocSyncFrame,
  docMaxCursorBoardItems,
  docMaxCursorConnections,
  docMaxCursorStrokePoints,
  docSyncCloseCodes,
} from "@zeke/shared/docSyncProtocol";
import { describe, expect, it } from "vitest";
import { makeDocRoomCore, maxCursorFrameBytes } from "../src/docs/docRoomCore.ts";
import { maxCursorFramesPerWindow } from "../src/docs/docRoomPresence.ts";
import { type FakeSocket, frame, makeRoom, start, typed } from "./testDocRoom.ts";

/**
 * Who is in a doc and their cursors (`docRoomPresence.ts`): the room's
 * memory only, relayed to the others, never stored.
 */

const people = (socket: FakeSocket) =>
  socket.presence.flatMap((sent) => (sent.kind === "Presence" ? [sent.people] : []));

const lastPeople = (socket: FakeSocket) => people(socket).at(-1);

const lastCursorConnections = (socket: FakeSocket) =>
  socket.presence
    .flatMap((sent) => (sent.kind === "Presence" ? [sent.cursorConnections] : []))
    .at(-1);

const idOf = (socket: FakeSocket) => socket.current()?.connectionId;

/** A wake from hibernation: a new core over the same storage and open sockets. */
const wake = (room: ReturnType<typeof makeRoom>) =>
  makeDocRoomCore({
    storage: room.storage,
    sockets: () => room.sockets.filter((socket) => socket.closedWith === undefined),
  });

const remoteCursors = (socket: FakeSocket) =>
  socket.presence.filter((sent) => sent.kind === "RemoteCursor");

const cursor = (anchor: string | null, head: string | null = anchor) =>
  frame({ kind: "Cursor", anchor, head });

const onlyReads = (room: ReturnType<typeof makeRoom>) =>
  room.statements.every((statement) => statement.query.trim().startsWith("select"));

describe("who is in a doc", () => {
  it("tells everyone who is here whenever someone joins, earliest first", () => {
    const room = makeRoom();
    const priya = room.connect("edit", { userId: "priya", userName: "Priya" });
    expect(lastPeople(priya)).toEqual([{ userId: "priya", name: "Priya" }]);
    const jonah = room.connect("view", { userId: "jonah", userName: "Jonah", now: start + 1 });
    const both = [
      { userId: "priya", name: "Priya" },
      { userId: "jonah", name: "Jonah" },
    ];
    expect(lastPeople(priya)).toEqual(both);
    expect(lastPeople(jonah)).toEqual(both);
  });

  it("lists a person with two windows once, and tells only the new window", () => {
    const room = makeRoom();
    const first = room.connect("view", { userId: "priya", userName: "Priya", sessionId: "a" });
    const told = people(first).length;
    const second = room.connect("view", {
      userId: "priya",
      userName: "Priya",
      sessionId: "b",
      now: start + 1,
    });
    expect(people(first)).toHaveLength(told);
    expect(lastPeople(second)).toEqual([{ userId: "priya", name: "Priya" }]);
  });

  it("drops someone who closed or lost the doc", () => {
    const room = makeRoom();
    const priya = room.connect("edit", { userId: "priya", userName: "Priya" });
    const jonah = room.connect("edit", { userId: "jonah", userName: "Jonah" });
    const alex = room.connect("comment", { userId: "alex", userName: "Alex" });

    jonah.close(1000, "bye");
    room.core.socketClosed(jonah, start + 1);
    expect(lastPeople(priya)?.map((person) => person.userId)).toEqual(["priya", "alex"]);

    room.core.accessChanged(
      { readAtMicros: start + 10, roles: [{ userId: "alex", role: null }] },
      start + 2,
    );
    expect(alex.closedWith?.code).toBe(docSyncCloseCodes.accessEnded);
    expect(lastPeople(priya)).toEqual([{ userId: "priya", name: "Priya" }]);
  });

  it("closes everyone when the doc is deleted, telling nobody about anybody", () => {
    const room = makeRoom();
    const priya = room.connect("edit", { userId: "priya" });
    const told = priya.presence.length;
    room.core.docDeleted();
    expect(priya.closedWith?.code).toBe(docSyncCloseCodes.docDeleted);
    expect(priya.presence).toHaveLength(told);
  });

  it("rebuilds who is here after hibernation from the sockets alone, storing nothing", () => {
    const room = makeRoom();
    const priya = room.connect("edit", { userId: "priya", userName: "Priya" });
    const jonah = room.connect("edit", { userId: "jonah", userName: "Jonah" });
    room.statements.length = 0;
    const woken = wake(room);
    jonah.close(1000, "bye");
    woken.socketClosed(jonah, start + 1);
    expect(lastPeople(priya)).toEqual([{ userId: "priya", name: "Priya" }]);
    expect(onlyReads(room)).toBe(true);
  });
});

describe("cursors in a doc", () => {
  it("lists the connections that may show a cursor, never a viewer's", () => {
    const room = makeRoom();
    const priya = room.connect("edit", { userId: "priya" });
    const jonah = room.connect("view", { userId: "jonah" });
    const tab = room.connect("comment", { userId: "priya", sessionId: "tab" });
    expect(lastCursorConnections(jonah)).toEqual([idOf(priya), idOf(tab)]);
  });

  it("tells everyone when a second window of someone already here closes", () => {
    const room = makeRoom();
    const priya = room.connect("edit", { userId: "priya", userName: "Priya" });
    const tab = room.connect("edit", { userId: "priya", userName: "Priya", sessionId: "tab" });
    const jonah = room.connect("edit", { userId: "jonah", userName: "Jonah" });
    const told = people(jonah).length;
    tab.close(1000, "bye");
    room.core.socketClosed(tab, start + 1);
    expect(people(jonah)).toHaveLength(told + 1);
    expect(lastPeople(jonah)).toEqual([
      { userId: "priya", name: "Priya" },
      { userId: "jonah", name: "Jonah" },
    ]);
    expect(lastCursorConnections(jonah)).toEqual([idOf(priya), idOf(jonah)]);
  });

  it("after hibernation, lists who closed or may only view no more, so peers drop their cursors", () => {
    const room = makeRoom();
    const priya = room.connect("edit", { userId: "priya" });
    const jonah = room.connect("edit", { userId: "jonah" });
    const alex = room.connect("edit", { userId: "alex" });
    room.core.receive(jonah, cursor("AQID"), start + 1);
    room.core.receive(alex, cursor("AQIE"), start + 1);
    expect(remoteCursors(priya)).toHaveLength(2);
    // The woken room has forgotten every cursor: a close is told by the list alone.
    const woken = wake(room);
    const relayed = remoteCursors(priya).length;

    jonah.close(1000, "bye");
    woken.socketClosed(jonah, start + 2);
    expect(lastCursorConnections(priya)).toEqual([idOf(priya), idOf(alex)]);

    woken.accessChanged(
      { readAtMicros: start + 10, roles: [{ userId: "alex", role: "view" }] },
      start + 3,
    );
    expect(alex.closedWith).toBeUndefined();
    expect(lastCursorConnections(priya)).toEqual([idOf(priya)]);
    expect(remoteCursors(priya).slice(relayed)).toMatchObject([
      { connectionId: idOf(alex), anchor: null },
    ]);
  });

  it("after hibernation, relays a blur so peers drop a cursor the room forgot", () => {
    const room = makeRoom();
    const priya = room.connect("edit", { userId: "priya" });
    const jonah = room.connect("edit", { userId: "jonah" });
    room.core.receive(jonah, cursor("AQID"), start + 1);
    const woken = wake(room);
    woken.receive(jonah, cursor(null), start + 2);
    expect(remoteCursors(priya).at(-1)).toMatchObject({
      connectionId: idOf(jonah),
      anchor: null,
      head: null,
    });
    expect(remoteCursors(jonah)).toEqual([]);
  });

  it("keeps no cursor from a connection past the listed ones until it is listed", () => {
    const room = makeRoom();
    const editors = Array.from({ length: docMaxCursorConnections + 1 }, (_, index) =>
      room.connect("edit", { userId: `editor-${index}`, now: start + index }),
    );
    const first = editors[0]!;
    const last = editors.at(-1)!;
    expect(lastCursorConnections(first)).not.toContain(idOf(last));
    const now = start + docMaxCursorConnections + 1;

    room.core.receive(last, cursor("AQID"), now);
    expect(remoteCursors(first)).toEqual([]);
    const late = room.connect("view", { userId: "late", now });
    expect(remoteCursors(late)).toEqual([]);

    const second = editors[1]!;
    second.close(1000, "bye");
    room.core.socketClosed(second, now + 1);
    expect(lastCursorConnections(first)).toContain(idOf(last));
    room.core.receive(last, cursor("AQIE"), now + 2);
    expect(remoteCursors(first)).toMatchObject([{ connectionId: idOf(last), anchor: "AQIE" }]);
  });

  it("relays a cursor to the others with who sent it, never back to its sender", () => {
    const room = makeRoom();
    const priya = room.connect("edit", { userId: "priya", userName: "Priya" });
    const jonah = room.connect("view", { userId: "jonah", userName: "Jonah" });
    room.statements.length = 0;
    room.core.receive(priya, cursor("AQID", "AQIE"), start + 1);
    const priyaId = priya.current()?.connectionId;
    expect(remoteCursors(jonah)).toEqual([
      {
        kind: "RemoteCursor",
        connectionId: priyaId,
        userId: "priya",
        name: "Priya",
        anchor: "AQID",
        head: "AQIE",
      },
    ]);
    expect(remoteCursors(priya)).toEqual([]);
    expect(priya.frames.filter((sent) => sent.kind === "Error")).toEqual([]);
    expect(onlyReads(room)).toBe(true);
  });

  it("ignores a viewer's cursor without closing it", () => {
    const room = makeRoom();
    const priya = room.connect("edit", { userId: "priya" });
    const jonah = room.connect("view", { userId: "jonah" });
    room.core.receive(jonah, cursor("AQID"), start + 1);
    expect(remoteCursors(priya)).toEqual([]);
    expect(jonah.closedWith).toBeUndefined();
    expect(jonah.frames.filter((sent) => sent.kind === "Error")).toEqual([]);
  });

  it("refuses a client's frame that names someone", () => {
    const room = makeRoom();
    const priya = room.connect("edit", { userId: "priya" });
    const jonah = room.connect("edit", { userId: "jonah" });
    const forged: DocSyncFrame = {
      kind: "RemoteCursor",
      connectionId: "x",
      userId: "jonah",
      name: "Jonah",
      anchor: "AQID",
      head: "AQID",
    };
    room.core.receive(priya, frame(forged), start + 1);
    expect(priya.frames.at(-1)).toMatchObject({ kind: "Error", code: "invalid_frame" });
    expect(remoteCursors(jonah)).toEqual([]);
  });

  it("sends a late joiner the cursors already there, but not its own", () => {
    const room = makeRoom();
    const priya = room.connect("edit", { userId: "priya", userName: "Priya" });
    room.core.receive(priya, cursor("AQID"), start + 1);
    const jonah = room.connect("comment", { userId: "jonah", now: start + 2 });
    expect(remoteCursors(jonah)).toMatchObject([{ userId: "priya", anchor: "AQID" }]);
    expect(jonah.presence[0]?.kind).toBe("Presence");
  });

  it("clears a cursor on blur, on close, and when its person may only view", () => {
    const room = makeRoom();
    const priya = room.connect("edit", { userId: "priya" });
    const jonah = room.connect("edit", { userId: "jonah" });
    const alex = room.connect("edit", { userId: "alex" });

    room.core.receive(priya, cursor("AQID"), start + 1);
    room.core.receive(priya, cursor(null), start + 2);
    expect(remoteCursors(jonah).at(-1)).toMatchObject({ userId: "priya", anchor: null });

    room.core.receive(jonah, cursor("AQID"), start + 3);
    jonah.close(1000, "bye");
    room.core.socketClosed(jonah, start + 4);
    expect(remoteCursors(alex).at(-1)).toMatchObject({ userId: "jonah", anchor: null });

    room.core.receive(alex, cursor("AQID"), start + 5);
    room.core.accessChanged(
      { readAtMicros: start + 10, roles: [{ userId: "alex", role: "view" }] },
      start + 6,
    );
    expect(remoteCursors(priya).at(-1)).toMatchObject({ userId: "alex", anchor: null });
    // A late joiner sees none of them.
    const late = room.connect("view", { userId: "late", now: start + 7 });
    expect(remoteCursors(late)).toEqual([]);
  });

  it("counts cursors apart from edits, so typing with a moving cursor stays open", () => {
    const room = makeRoom();
    const priya = room.connect("edit", { userId: "priya" });
    const doc = typed("a").doc;
    for (let index = 0; index < 100; index += 1) {
      room.core.receive(
        priya,
        frame({ kind: "Update", clientSeq: 0, update: typed("b", doc).update }),
        start + index,
      );
      room.core.receive(priya, cursor("AQID"), start + index);
    }
    expect(priya.closedWith).toBeUndefined();
  });

  it("closes a connection that floods cursors", () => {
    const room = makeRoom();
    const priya = room.connect("edit", { userId: "priya" });
    for (let index = 0; index <= maxCursorFramesPerWindow; index += 1) {
      room.core.receive(priya, cursor("AQID"), start + 1);
    }
    expect(priya.closedWith?.code).toBe(docSyncCloseCodes.policyViolation);
  });
});

// B2:B4, or B2 while typing in it.
const cells = (editing: string | null = null, endRow = editing === null ? 4 : 2) => ({
  sheetId: "s-model",
  startRow: 2,
  startCol: 2,
  endRow,
  endCol: 2,
  editing,
});

const cellsCursor = (editing: string | null = null) =>
  frame({ kind: "Cursor", anchor: null, head: null, cells: cells(editing) });

describe("people's cells in a workbook", () => {
  it("relays an editor's selection and what they type, stamped with who they are", () => {
    const room = makeRoom();
    const priya = room.connect("edit", { userId: "priya", userName: "Priya" });
    const jonah = room.connect("edit", { userId: "jonah", userName: "Jonah" });
    room.core.receive(jonah, cellsCursor("1.65"), start + 1);
    expect(remoteCursors(priya)).toEqual([
      {
        kind: "RemoteCursor",
        connectionId: idOf(jonah),
        userId: "jonah",
        name: "Jonah",
        anchor: null,
        head: null,
        cells: cells("1.65"),
      },
    ]);
    expect(remoteCursors(jonah)).toEqual([]);
    // A late joiner sees where they are.
    const late = room.connect("view", { userId: "late", now: start + 2 });
    expect(remoteCursors(late)).toMatchObject([{ userId: "jonah", cells: cells("1.65") }]);
  });

  it("never relays a viewer's cells", () => {
    const room = makeRoom();
    const priya = room.connect("edit", { userId: "priya" });
    const viewer = room.connect("view", { userId: "jonah" });
    room.core.receive(viewer, cellsCursor(), start + 1);
    room.core.receive(viewer, cellsCursor("typed"), start + 2);
    expect(remoteCursors(priya)).toEqual([]);
    const late = room.connect("edit", { userId: "late", now: start + 3 });
    expect(remoteCursors(late)).toEqual([]);
  });

  it("relays a commenter's selection without a typed value", () => {
    const room = makeRoom();
    const priya = room.connect("edit", { userId: "priya" });
    const alex = room.connect("comment", { userId: "alex" });
    room.core.receive(alex, cellsCursor("not saved"), start + 1);
    expect(remoteCursors(priya)).toMatchObject([{ userId: "alex", cells: cells(null, 2) }]);
    expect(remoteCursors(priya)[0]).toMatchObject({ cells: { editing: null } });
  });

  it("takes a downgraded editor's selection and typed value off everyone's screen at once", () => {
    const room = makeRoom();
    const priya = room.connect("edit", { userId: "priya" });
    const jonah = room.connect("edit", { userId: "jonah" });
    const alex = room.connect("edit", { userId: "alex" });

    room.core.receive(jonah, cellsCursor("1.65"), start + 1);
    room.core.accessChanged(
      { readAtMicros: start + 10, roles: [{ userId: "jonah", role: "view" }] },
      start + 2,
    );
    expect(remoteCursors(priya).at(-1)).toEqual({
      kind: "RemoteCursor",
      connectionId: idOf(jonah),
      userId: "jonah",
      name: "Name jonah",
      anchor: null,
      head: null,
    });
    // A viewer's cells sent after are ignored.
    room.core.receive(jonah, cellsCursor(), start + 3);
    expect(remoteCursors(priya).at(-1)).toMatchObject({ userId: "jonah", anchor: null });
    expect(remoteCursors(priya).at(-1)).not.toHaveProperty("cells");

    // Down to comment: the typed value goes at once; the selection may come back without it.
    room.core.receive(alex, cellsCursor("draft"), start + 4);
    room.core.accessChanged(
      { readAtMicros: start + 20, roles: [{ userId: "alex", role: "comment" }] },
      start + 5,
    );
    expect(remoteCursors(priya).at(-1)).toMatchObject({ userId: "alex", anchor: null });
    expect(remoteCursors(priya).at(-1)).not.toHaveProperty("cells");
    room.core.receive(alex, cellsCursor("draft"), start + 6);
    expect(remoteCursors(priya).at(-1)).toMatchObject({ userId: "alex", cells: cells(null, 2) });

    // Access removed: gone too.
    room.core.accessChanged(
      { readAtMicros: start + 30, roles: [{ userId: "alex", role: null }] },
      start + 7,
    );
    expect(remoteCursors(priya).at(-1)).toMatchObject({ userId: "alex", anchor: null });
    const late = room.connect("edit", { userId: "late", now: start + 8 });
    expect(remoteCursors(late)).toEqual([]);
  });

  it("refuses cells that are not a range", () => {
    const room = makeRoom();
    const priya = room.connect("edit", { userId: "priya" });
    const jonah = room.connect("edit", { userId: "jonah" });
    room.core.receive(
      jonah,
      frame({
        kind: "Cursor",
        anchor: null,
        head: null,
        cells: { ...cells(), startRow: 5, endRow: 1 },
      }),
      start + 1,
    );
    expect(jonah.frames.at(-1)).toMatchObject({ kind: "Error", code: "invalid_frame" });
    expect(remoteCursors(priya)).toEqual([]);
  });
});

// On the revenue slide with the chart selected, or typing in the side text.
const slides = (typing = false) => ({
  slideId: "slide-revenue",
  objectIds: typing ? ["el-side"] : ["el-chart"],
  text: typing ? { objectId: "el-side", anchor: 24, head: 31 } : null,
});

const slidesCursor = (typing = false) =>
  frame({ kind: "Cursor", anchor: null, head: null, slides: slides(typing) });

describe("people's places in a deck", () => {
  it("relays an editor's slide, selection and caret, stamped with who they are", () => {
    const room = makeRoom();
    const priya = room.connect("edit", { userId: "priya", userName: "Priya" });
    const jonah = room.connect("edit", { userId: "jonah", userName: "Jonah" });
    room.core.receive(jonah, slidesCursor(true), start + 1);
    expect(remoteCursors(priya)).toEqual([
      {
        kind: "RemoteCursor",
        connectionId: idOf(jonah),
        userId: "jonah",
        name: "Jonah",
        anchor: null,
        head: null,
        slides: slides(true),
      },
    ]);
    expect(remoteCursors(jonah)).toEqual([]);
    // A late joiner sees where they are; moving to another slide replaces it.
    const late = room.connect("view", { userId: "late", now: start + 2 });
    expect(remoteCursors(late)).toMatchObject([{ userId: "jonah", slides: slides(true) }]);
    room.core.receive(
      jonah,
      frame({
        kind: "Cursor",
        anchor: null,
        head: null,
        slides: { slideId: "slide-close", objectIds: [], text: null },
      }),
      start + 3,
    );
    expect(remoteCursors(priya).at(-1)).toMatchObject({
      userId: "jonah",
      slides: { slideId: "slide-close", objectIds: [], text: null },
    });
    // Leaving the deck clears it.
    room.core.receive(jonah, cursor(null), start + 4);
    expect(remoteCursors(priya).at(-1)).not.toHaveProperty("slides");
    const later = room.connect("edit", { userId: "later", now: start + 5 });
    expect(remoteCursors(later)).toEqual([]);
  });

  it("never relays a viewer's slide", () => {
    const room = makeRoom();
    const priya = room.connect("edit", { userId: "priya" });
    const viewer = room.connect("view", { userId: "jonah" });
    room.core.receive(viewer, slidesCursor(), start + 1);
    room.core.receive(viewer, slidesCursor(true), start + 2);
    expect(remoteCursors(priya)).toEqual([]);
    const late = room.connect("edit", { userId: "late", now: start + 3 });
    expect(remoteCursors(late)).toEqual([]);
  });

  it("relays a commenter's slide and selection without a caret", () => {
    const room = makeRoom();
    const priya = room.connect("edit", { userId: "priya" });
    const alex = room.connect("comment", { userId: "alex" });
    room.core.receive(alex, slidesCursor(true), start + 1);
    expect(remoteCursors(priya)).toMatchObject([
      { userId: "alex", slides: { ...slides(true), text: null } },
    ]);
  });

  it("takes a downgraded editor's place off everyone's screen at once", () => {
    const room = makeRoom();
    const priya = room.connect("edit", { userId: "priya" });
    const jonah = room.connect("edit", { userId: "jonah" });
    const alex = room.connect("edit", { userId: "alex" });

    room.core.receive(jonah, slidesCursor(true), start + 1);
    room.core.accessChanged(
      { readAtMicros: start + 10, roles: [{ userId: "jonah", role: "view" }] },
      start + 2,
    );
    expect(remoteCursors(priya).at(-1)).toEqual({
      kind: "RemoteCursor",
      connectionId: idOf(jonah),
      userId: "jonah",
      name: "Name jonah",
      anchor: null,
      head: null,
    });
    expect(lastCursorConnections(priya)).not.toContain(idOf(jonah));
    // A viewer's place sent after is ignored.
    room.core.receive(jonah, slidesCursor(), start + 3);
    expect(remoteCursors(priya).at(-1)).not.toHaveProperty("slides");

    // Access removed: gone too, and a late joiner sees nobody.
    room.core.receive(alex, slidesCursor(), start + 4);
    expect(remoteCursors(priya).at(-1)).toMatchObject({ userId: "alex", slides: slides() });
    room.core.accessChanged(
      { readAtMicros: start + 20, roles: [{ userId: "alex", role: null }] },
      start + 5,
    );
    expect(remoteCursors(priya).at(-1)).toMatchObject({ userId: "alex", anchor: null });
    expect(remoteCursors(priya).at(-1)).not.toHaveProperty("slides");
    const late = room.connect("edit", { userId: "late", now: start + 6 });
    expect(remoteCursors(late)).toEqual([]);
  });

  it("refuses a slide place that is not exactly one", () => {
    const room = makeRoom();
    const priya = room.connect("edit", { userId: "priya" });
    const jonah = room.connect("edit", { userId: "jonah" });
    room.core.receive(
      jonah,
      frame({
        kind: "Cursor",
        anchor: null,
        head: null,
        slides: { ...slides(), slideId: "" },
      }),
      start + 1,
    );
    expect(jonah.frames.at(-1)).toMatchObject({ kind: "Error", code: "invalid_frame" });
    expect(remoteCursors(priya)).toEqual([]);
  });
});

describe("people's places on a whiteboard", () => {
  const board: DocBoardCursor = {
    pointer: { x: 10, y: 20 },
    itemIds: ["a1"],
    drag: { dx: 5, dy: 0 },
    stroke: { points: [0, 0, 3, 4], color: "ink", width: 5 },
  };
  const boardCursor = (place: DocBoardCursor = board) =>
    frame({ kind: "Cursor", anchor: null, head: null, board: place });

  it("relays an editor's pointer, selection, drag and stroke, and stores nothing", () => {
    const room = makeRoom();
    const priya = room.connect("edit", { userId: "priya" });
    const jonah = room.connect("edit", { userId: "jonah" });
    room.statements.length = 0;
    room.core.receive(jonah, boardCursor(), start + 1);
    expect(remoteCursors(priya)).toMatchObject([{ userId: "jonah", board }]);
    expect(onlyReads(room)).toBe(true);
    room.core.receive(jonah, cursor(null), start + 2);
    expect(remoteCursors(priya).at(-1)).not.toHaveProperty("board");
  });

  it("relays a commenter's place without a drag or a stroke, and a viewer's not at all", () => {
    const room = makeRoom();
    const priya = room.connect("edit", { userId: "priya" });
    const alex = room.connect("comment", { userId: "alex" });
    const viewer = room.connect("view", { userId: "viewer" });
    room.core.receive(alex, boardCursor(), start + 1);
    room.core.receive(viewer, boardCursor(), start + 2);
    expect(remoteCursors(priya)).toMatchObject([
      { userId: "alex", board: { ...board, drag: null, stroke: null } },
    ]);
  });

  it("takes a downgraded editor's drag off everyone's screen at once", () => {
    const room = makeRoom();
    const priya = room.connect("edit", { userId: "priya" });
    const jonah = room.connect("edit", { userId: "jonah" });
    room.core.receive(jonah, boardCursor(), start + 1);
    room.core.accessChanged(
      { readAtMicros: start + 10, roles: [{ userId: "jonah", role: "comment" }] },
      start + 2,
    );
    expect(remoteCursors(priya).at(-1)).not.toHaveProperty("board");
  });

  it("after hibernation, takes a downgraded editor's drag off everyone's screen all the same", () => {
    const room = makeRoom();
    const priya = room.connect("edit", { userId: "priya" });
    const jonah = room.connect("edit", { userId: "jonah" });
    const alex = room.connect("comment", { userId: "alex" });
    room.core.receive(jonah, boardCursor(), start + 1);
    const woken = wake(room);
    const relayed = remoteCursors(priya).length;
    const lower = (userId: string, role: "comment" | "view", at: number) =>
      woken.accessChanged({ readAtMicros: start + at, roles: [{ userId, role }] }, start + at);
    // He may still comment, so he stays listed: only this frame takes the drag away.
    lower("jonah", "comment", 10);
    expect(remoteCursors(priya).slice(relayed)).toEqual([
      {
        kind: "RemoteCursor",
        connectionId: idOf(jonah),
        userId: "jonah",
        name: "Name jonah",
        anchor: null,
        head: null,
      },
    ]);
    expect(lastCursorConnections(priya)).toContain(idOf(jonah));
    // Someone who could not edit had nothing in progress to take away.
    lower("alex", "view", 20);
    expect(remoteCursors(priya)).toHaveLength(relayed + 1);
    expect(lastCursorConnections(priya)).not.toContain(idOf(alex));
  });

  it("refuses a place that is not exactly one", () => {
    const room = makeRoom();
    const priya = room.connect("edit", { userId: "priya" });
    const jonah = room.connect("edit", { userId: "jonah" });
    room.core.receive(jonah, boardCursor({ ...board, itemIds: ["a/b"] }), start + 1);
    expect(jonah.frames.at(-1)).toMatchObject({ kind: "Error", code: "invalid_frame" });
    expect(remoteCursors(priya)).toEqual([]);
  });

  it("fits the largest one a client can send in a cursor frame", () => {
    const largest = boardCursor({
      pointer: { x: -999_999.75, y: -999_999.75 },
      itemIds: Array.from({ length: docMaxCursorBoardItems }, () => "i".repeat(64)),
      drag: { dx: -1_999_999.75, dy: -1_999_999.75 },
      stroke: {
        points: Array.from({ length: docMaxCursorStrokePoints * 2 }, () => -999_999.75),
        color: "c".repeat(32),
        width: 99.75,
      },
    });
    expect(largest.byteLength).toBeLessThanOrEqual(maxCursorFrameBytes);
  });
});
