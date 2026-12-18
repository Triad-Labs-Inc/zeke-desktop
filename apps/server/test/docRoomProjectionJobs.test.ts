import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { makeDocRoomCore } from "../src/docs/docRoomCore.ts";
import {
  projectionDebounceMs,
  projectionMaxWaitMs,
  projectionRetryDelayMs,
} from "../src/docs/docProjectionSchedule.ts";
import { makeDocRoomStorage } from "../src/docs/docRoomStorage.ts";
import {
  docId,
  type FakeSocket,
  frame,
  makeRoom,
  sendProjection,
  start,
  textOf,
  typed,
  workspaceId,
} from "./testDocRoom.ts";
import { makeSql } from "./testDocRoomSql.ts";

/**
 * The jobs a doc's room sends so the readable copy in Postgres catches up
 * (`docProjectionSchedule.ts`), driven through the room's core
 * (`testDocRoom.ts`).
 */

/** One edit from `socket`: `word` typed into `doc`. */
const editOnce = (
  room: ReturnType<typeof makeRoom>,
  socket: FakeSocket,
  doc: Y.Doc,
  word: string,
  now: number,
) =>
  room.core.receive(
    socket,
    frame({ kind: "Update", clientSeq: 0, update: typed(word, doc).update }),
    now,
  );

describe("the readable copy's projection jobs", () => {
  it("marks the doc dirty in the edit's own transaction", () => {
    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada" });
    expect(room.storage.projection()).toEqual({
      edits: 0,
      enqueued: 0,
      lastEditAt: null,
      firstUncoveredAt: null,
    });
    room.statements.length = 0;
    editOnce(room, ada, new Y.Doc(), "a", start + 5);
    expect(room.storage.projection()).toEqual({
      edits: 1,
      enqueued: 0,
      lastEditAt: start + 5,
      firstUncoveredAt: start + 5,
    });
    const projectionWrites = room.statements.filter(
      (statement) =>
        statement.query.includes("doc_projection") && !statement.query.startsWith("select"),
    );
    expect(projectionWrites).toHaveLength(1);
    expect(projectionWrites[0]?.inTransaction).toBe(true);
    // A fresh storage over the same SQLite (a wake) reads the same state.
    expect(makeDocRoomStorage(room.sql).projection()).toEqual(room.storage.projection());
  });

  it("sends one job once the edits went quiet, none while typing goes on", () => {
    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada" });
    const doc = new Y.Doc();
    editOnce(room, ada, doc, "a", start);
    editOnce(room, ada, doc, "b", start + 2_000);
    expect(room.core.takeProjection(start + projectionDebounceMs)).toBeNull();
    expect(room.core.nextAlarmAt()).toBe(start + 2_000 + projectionDebounceMs);

    const due = room.core.takeProjection(start + 2_000 + projectionDebounceMs);
    expect(due).toEqual({ workspaceId, docId, edits: 2 });
    // While it is being sent, no second job.
    expect(room.core.takeProjection(start + 9_000)).toBeNull();
    if (due !== null) {
      room.core.projectionDone(due, true, start + 2_000 + projectionDebounceMs);
    }
    expect(room.storage.projection()).toEqual({
      edits: 2,
      enqueued: 2,
      lastEditAt: start + 2_000,
      firstUncoveredAt: null,
    });
    expect(room.core.takeProjection(start + 60_000)).toBeNull();
  });

  it("keeps an edit made while a job was being sent uncovered", () => {
    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada" });
    const doc = new Y.Doc();
    editOnce(room, ada, doc, "a", start);
    const due = room.core.takeProjection(start + projectionDebounceMs);
    editOnce(room, ada, doc, "b", start + projectionDebounceMs + 1);
    if (due !== null) {
      room.core.projectionDone(due, true, start + projectionDebounceMs + 2);
    }
    expect(room.storage.projection()).toMatchObject({
      edits: 2,
      enqueued: 1,
      firstUncoveredAt: start + projectionDebounceMs + 1,
    });
    expect(room.core.nextAlarmAt()).toBe(start + 2 * projectionDebounceMs + 1);
  });

  it("keeps the doc dirty when a send fails, and backs off before each retry", () => {
    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada" });
    editOnce(room, ada, new Y.Doc(), "a", start);
    let now = start + projectionDebounceMs;
    const delays: Array<number> = [];
    for (let failure = 1; failure <= 4; failure += 1) {
      const due = room.core.takeProjection(now);
      expect(due).not.toBeNull();
      if (due !== null) {
        room.core.projectionDone(due, false, now);
      }
      expect(room.storage.projection()).toMatchObject({ edits: 1, enqueued: 0 });
      const retryAt = now + projectionRetryDelayMs(failure);
      // Never before the retry time, so a failing queue never spins the alarm.
      expect(room.core.takeProjection(retryAt - 1)).toBeNull();
      delays.push(retryAt - now);
      now = retryAt;
    }
    expect(delays).toEqual([5_000, 10_000, 20_000, 40_000]);
    expect(projectionRetryDelayMs(30)).toBe(10 * 60_000);
    sendProjection(room, now);
    expect(room.storage.projection()).toMatchObject({ edits: 1, enqueued: 1 });
  });

  it("sends every 30 seconds while typing never pauses for the debounce", () => {
    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada" });
    const doc = new Y.Doc();
    // A keystroke every second: never 3 quiet seconds.
    for (let second = 0; second < projectionMaxWaitMs / 1_000; second += 1) {
      editOnce(room, ada, doc, "x", start + second * 1_000);
      expect(room.core.takeProjection(start + second * 1_000)).toBeNull();
    }
    expect(room.core.nextAlarmAt()).toBe(start + projectionMaxWaitMs);
    sendProjection(room, start + projectionMaxWaitMs);
    // The next window starts at the next uncovered edit.
    editOnce(room, ada, doc, "y", start + projectionMaxWaitMs + 500);
    for (let second = 1; second < projectionMaxWaitMs / 1_000; second += 1) {
      editOnce(room, ada, doc, "z", start + projectionMaxWaitMs + 500 + second * 1_000);
    }
    expect(room.core.nextAlarmAt()).toBe(start + 2 * projectionMaxWaitMs + 500);
  });

  it("sends at once when the last connection closes, not while another stays", () => {
    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada", sessionId: "s-ada" });
    const bram = room.connect("edit", { userId: "bram", sessionId: "s-bram" });
    editOnce(room, ada, new Y.Doc(), "a", start);
    ada.close(1000, "bye");
    room.core.socketClosed(ada, start + 1);
    expect(room.core.takeProjection(start + 1)).toBeNull();
    bram.close(1000, "bye");
    room.core.socketClosed(bram, start + 2);
    sendProjection(room, start + 2);
  });

  it("projects a room that stored edits before projection jobs existed", () => {
    const { sql } = makeSql();
    const before = makeDocRoomStorage(sql);
    before.writeMeta({ workspaceId, docId, formatVersion: 1, updatedAt: start, kind: "doc" });
    expect(before.append(typed("old").update, start + 5)).toEqual({ kind: "stored" });
    // As such a room was: `doc_meta` and `doc_updates`, no `doc_projection` row.
    sql.exec("delete from doc_projection");

    const storage = makeDocRoomStorage(sql);
    expect(storage.projection()).toEqual({
      edits: 1,
      enqueued: 0,
      lastEditAt: start + 5,
      firstUncoveredAt: start + 5,
    });
    const core = makeDocRoomCore({ storage, sockets: () => [] });
    const wake = start + 60_000;
    expect(core.nextAlarmAt()).not.toBeNull();
    const due = core.takeProjection(wake);
    expect(due).toEqual({ workspaceId, docId, edits: 1 });
    if (due !== null) {
      core.projectionDone(due, true, wake);
    }
    // Seeded once: the next wake finds the edit covered.
    expect(makeDocRoomStorage(sql).projection()).toMatchObject({ edits: 1, enqueued: 1 });
  });

  it("moves updatedAt forward with every edit, even when the clock does not", () => {
    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada" });
    const doc = new Y.Doc();
    editOnce(room, ada, doc, "a", start + 10);
    editOnce(room, ada, doc, "b", start + 10);
    editOnce(room, ada, doc, "c", start + 3);
    expect(room.core.readSnapshot()?.updatedAt).toBe(start + 12);
  });

  it("reads the snapshot without writing, and none for a deleted doc", () => {
    const room = makeRoom();
    expect(room.core.readSnapshot()).toBeNull();
    const ada = room.connect("edit", { userId: "ada" });
    editOnce(room, ada, new Y.Doc(), "hello", start + 1);
    room.statements.length = 0;
    const snapshot = room.core.readSnapshot();
    expect(snapshot).toMatchObject({ workspaceId, docId, formatVersion: 1, updatedAt: start + 1 });
    expect(textOf(snapshot?.update ?? new Uint8Array())).toBe("hello");
    expect(room.statements.every((statement) => statement.query.trim().startsWith("select"))).toBe(
      true,
    );
    room.core.docDeleted();
    expect(room.core.readSnapshot()).toBeNull();
    expect(room.core.takeProjection(start + 60_000)).toBeNull();
    expect(room.core.nextAlarmAt()).toBeNull();
  });
});
