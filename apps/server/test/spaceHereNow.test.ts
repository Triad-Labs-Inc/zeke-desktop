import { assert, describe, it } from "@effect/vitest";
import type { LiveNotice } from "@zeke/shared";
import type { RoomCommand, RoomConnection, RoomMember } from "../src/live/roomProtocol.ts";
import {
  applyCommand,
  check,
  connect,
  type Delivery,
  emptyRoom,
  expire,
  type RoomState,
} from "../src/live/roomRouting.ts";
import { spaceDocCountRepeatMs, spaceDocCountStaleMs } from "../src/live/roomSpacePresence.ts";
import { spaceCountCoalesceMs } from "../src/docs/docRoomSpaceCount.ts";
import { docId, type FakeSocket, makeRoom, makeSocket, start, workspaceId } from "./testDocRoom.ts";

/**
 * "Here now" end to end on the real cores: a doc's room
 * (`docRoomCore.ts`, over `node:sqlite`) reports its head count as
 * `DocRoom.ts` does, and the workspace's room (`roomRouting.ts`) routes it
 * as `Room.ts` does. Ada and Bob are in the Space; Olive owns the
 * workspace and is not in it, so she must never hear a thing.
 */

const spaceA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const spaceB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const readAtMicros = (start - 1000) * 1000;

const noteOf = (
  userId: string,
  role: RoomMember["role"],
  spaceIds: ReadonlyArray<string>,
  readAt = readAtMicros,
): RoomMember => ({
  userId,
  role,
  accessEndsAt: null,
  channelIds: [],
  conversationIds: [],
  spaceIds,
  readAtMicros: readAt,
});

const connectionOf = (userId: string, at = start): RoomConnection => ({
  connectionId: `${userId}-1`,
  userId,
  sessionId: `session-${userId}`,
  sessionExpiresAt: start + 24 * 60 * 60_000,
  connectedAt: at,
  checkedAt: at,
  viewing: null,
  presence: "online",
  client: "desktop",
});

/** The workspace room with its connections, and every Space notice each connection heard. */
const makeWorkspace = (notes: ReadonlyArray<RoomMember>) => {
  let state: RoomState = emptyRoom;
  const heard = new Map<string, Array<LiveNotice>>();
  const deliver = (deliveries: ReadonlyArray<Delivery>) => {
    for (const delivery of deliveries) {
      const list = heard.get(delivery.connectionId) ?? [];
      list.push(delivery.notice);
      heard.set(delivery.connectionId, list);
    }
  };
  for (const note of notes) {
    const outcome = connect(state, { connection: connectionOf(note.userId), member: note }, start);
    state = outcome.state;
    deliver(outcome.deliveries);
  }
  heard.clear();
  return {
    get state() {
      return state;
    },
    set state(next: RoomState) {
      state = next;
    },
    tell: (command: RoomCommand, now: number) => {
      const outcome = applyCommand(state, command, now);
      state = outcome.state;
      deliver(outcome.deliveries);
    },
    deliver,
    /** The Space notices a person heard, as "spaceId:count" for brevity. */
    counts: (userId: string) =>
      (heard.get(`${userId}-1`) ?? []).flatMap((notice) =>
        notice["_tag"] === "SpaceDocHereNow"
          ? [`${notice.spaceId === spaceA ? "A" : "B"}:${notice.count}`]
          : [],
      ),
    /** Everything a person heard. */
    all: (userId: string) => heard.get(`${userId}-1`) ?? [],
    forget: () => heard.clear(),
  };
};

type Workspace = ReturnType<typeof makeWorkspace>;

/** Sends what the doc's room has due at `now` to the workspace room, as `DocRoom.ts` does. */
const pump = (
  room: ReturnType<typeof makeRoom>,
  workspace: Workspace,
  now: number,
  immediate = false,
) => {
  const due = room.core.takeSpaceCount(now, immediate);
  if (due === null) {
    return false;
  }
  workspace.tell(
    {
      kind: "SpaceDocPresence",
      docId: due.docId,
      spaceId: due.spaceId,
      previousSpaceId: due.previousSpaceId,
      count: due.count,
    },
    now,
  );
  room.core.spaceCountDone(due, true, now);
  return true;
};

const close = (room: ReturnType<typeof makeRoom>, socket: FakeSocket, now: number) =>
  room.core.socketClosed(socket, now);

const team = () =>
  makeWorkspace([
    noteOf("ada", "member", [spaceA]),
    noteOf("bob", "member", [spaceA]),
    noteOf("olive", "owner", []),
  ]);

describe("here now on Space lists", () => {
  it("tells a Space's members 1, 2, 1, 0, and a non-member nothing at all", () => {
    const workspace = team();
    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada", spaceId: spaceA });
    assert.isTrue(pump(room, workspace, start));
    // A second window of the same person is not a second person.
    const adaAgain = room.connect("edit", {
      userId: "ada",
      sessionId: "other",
      spaceId: spaceA,
      now: start + 10,
    });
    assert.isFalse(pump(room, workspace, start + spaceCountCoalesceMs));
    const bob = room.connect("view", { userId: "bob", spaceId: spaceA, now: start + 20 });
    assert.isTrue(pump(room, workspace, start + spaceCountCoalesceMs));
    close(room, bob, start + 3 * spaceCountCoalesceMs);
    assert.isTrue(pump(room, workspace, start + 3 * spaceCountCoalesceMs));
    close(room, ada, start + 4 * spaceCountCoalesceMs);
    close(room, adaAgain, start + 4 * spaceCountCoalesceMs);
    // The drop to 0 waits out its window, then always goes out.
    assert.strictEqual(room.core.nextAlarmAt(), start + 4 * spaceCountCoalesceMs);
    assert.isTrue(pump(room, workspace, start + 4 * spaceCountCoalesceMs));

    assert.deepStrictEqual(workspace.counts("ada"), ["A:1", "A:2", "A:1", "A:0"]);
    assert.deepStrictEqual(workspace.counts("bob"), ["A:1", "A:2", "A:1", "A:0"]);
    assert.deepStrictEqual(workspace.all("olive"), []);
    // Nobody here: nothing more is due, and the room may sleep.
    assert.isFalse(pump(room, workspace, start + 60 * spaceDocCountRepeatMs));
    assert.isNull(room.core.nextAlarmAt());
  });

  it("says nothing for a private doc or a channel doc", () => {
    const workspace = team();
    const room = makeRoom();
    // A doc in no Space: private, or shared with a channel or people.
    const ada = room.connect("edit", { userId: "ada", spaceId: null });
    const bob = room.connect("comment", { userId: "bob", spaceId: null, now: start + 5 });
    for (const at of [start, start + spaceCountCoalesceMs, start + spaceDocCountRepeatMs]) {
      assert.isFalse(pump(room, workspace, at));
    }
    close(room, bob, start + spaceDocCountRepeatMs);
    close(room, ada, start + spaceDocCountRepeatMs);
    assert.isFalse(pump(room, workspace, start + 2 * spaceDocCountRepeatMs));
    assert.isNull(room.core.nextAlarmAt());
    for (const userId of ["ada", "bob", "olive"]) {
      assert.deepStrictEqual(workspace.all(userId), []);
    }
  });

  it("coalesces a burst of joins and leaves, and the final 0 arrives", () => {
    const workspace = team();
    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada", spaceId: spaceA });
    pump(room, workspace, start);
    let at = start;
    for (let round = 0; round < 15; round += 1) {
      at += 50;
      const bob = room.connect("view", { userId: "bob", spaceId: spaceA, now: at });
      pump(room, workspace, at);
      at += 50;
      close(room, bob, at);
      pump(room, workspace, at);
    }
    close(room, ada, at);
    pump(room, workspace, at);
    // Thirty changes within a window: the first count alone so far.
    assert.deepStrictEqual(workspace.counts("ada"), ["A:1"]);
    const flushAt = start + spaceCountCoalesceMs;
    assert.isTrue(pump(room, workspace, Math.max(flushAt, at)));
    assert.deepStrictEqual(workspace.counts("ada"), ["A:1", "A:0"]);
    assert.deepStrictEqual(workspace.counts("bob"), ["A:1", "A:0"]);
    assert.deepStrictEqual(workspace.all("olive"), []);
  });

  it("stops telling a member taken out of the Space", () => {
    const workspace = team();
    const room = makeRoom();
    room.connect("edit", { userId: "ada", spaceId: spaceA });
    pump(room, workspace, start);
    assert.deepStrictEqual(workspace.counts("bob"), ["A:1"]);
    // Bob is removed: the Worker reads his note again after the write.
    workspace.tell(
      {
        kind: "SpacesChanged",
        userIds: ["bob"],
        read: {
          readAtMicros: start * 1000,
          notes: [noteOf("bob", "member", [], start * 1000)],
          withoutNote: [],
        },
      },
      start + 100,
    );
    workspace.forget();
    room.connect("edit", { userId: "carol", spaceId: spaceA, now: start + spaceCountCoalesceMs });
    pump(room, workspace, start + spaceCountCoalesceMs);
    assert.deepStrictEqual(workspace.counts("ada"), ["A:2"]);
    assert.deepStrictEqual(workspace.all("bob"), []);
    assert.deepStrictEqual(workspace.all("olive"), []);
    // An older read of his note, arriving late, never puts him back.
    workspace.tell(
      {
        kind: "SpacesChanged",
        userIds: ["bob"],
        read: {
          readAtMicros,
          notes: [noteOf("bob", "member", [spaceA])],
          withoutNote: [],
        },
      },
      start + 2 * spaceCountCoalesceMs,
    );
    workspace.forget();
    pump(room, workspace, start + spaceDocCountRepeatMs + spaceCountCoalesceMs);
    assert.deepStrictEqual(workspace.counts("bob"), []);
  });

  it("never lets an older note bring back a Space someone offline was taken out of", () => {
    const workspace = makeWorkspace([noteOf("ada", "member", [spaceA])]);
    const room = makeRoom();
    room.connect("edit", { userId: "ada", spaceId: spaceA });
    pump(room, workspace, start);
    // Bob, not connected, is taken out of the Space.
    workspace.tell(
      {
        kind: "SpacesChanged",
        userIds: ["bob"],
        read: {
          readAtMicros: start * 1000,
          notes: [noteOf("bob", "member", [], start * 1000)],
          withoutNote: [],
        },
      },
      start + 100,
    );
    // His upgrade read his note before that, and arrives after it.
    const outcome = connect(
      workspace.state,
      { connection: connectionOf("bob", start + 200), member: noteOf("bob", "member", [spaceA]) },
      start + 200,
    );
    workspace.state = outcome.state;
    workspace.deliver(outcome.deliveries);
    assert.deepStrictEqual(workspace.all("bob"), []);
    assert.deepStrictEqual(
      outcome.closings.map((closing) => closing.connectionId),
      ["bob-1"],
    );
    room.connect("view", { userId: "cyd", spaceId: spaceA, now: start + spaceCountCoalesceMs });
    pump(room, workspace, start + spaceCountCoalesceMs);
    assert.deepStrictEqual(workspace.all("bob"), []);
  });

  it("tells someone just added to a Space the counts already held for it, and nobody else", () => {
    const workspace = makeWorkspace([
      noteOf("ada", "member", [spaceA]),
      noteOf("bob", "member", [spaceB]),
      noteOf("olive", "owner", []),
    ]);
    const room = makeRoom();
    room.connect("edit", { userId: "ada", spaceId: spaceA });
    pump(room, workspace, start);
    const roomB = makeRoom({ docId: "33333333-3333-4333-8333-333333333333" });
    roomB.connect("edit", { userId: "bob", spaceId: spaceB });
    pump(roomB, workspace, start);
    workspace.forget();
    // Bob is added to Space A.
    workspace.tell(
      {
        kind: "SpacesChanged",
        userIds: ["ada", "bob"],
        read: {
          readAtMicros: start * 1000,
          notes: [noteOf("bob", "member", [spaceA, spaceB], start * 1000)],
          withoutNote: [],
        },
      },
      start + 100,
    );
    assert.deepStrictEqual(workspace.counts("bob"), ["A:1"]);
    assert.deepStrictEqual(workspace.counts("ada"), []);
    assert.deepStrictEqual(workspace.all("olive"), []);
    // The same read again adds nothing new.
    workspace.forget();
    workspace.tell(
      {
        kind: "SpacesChanged",
        userIds: ["bob"],
        read: {
          readAtMicros: start * 1000,
          notes: [noteOf("bob", "member", [spaceA, spaceB], start * 1000)],
          withoutNote: [],
        },
      },
      start + 200,
    );
    assert.deepStrictEqual(workspace.counts("bob"), []);
  });

  it("clears the old Space's count when the doc moves to another Space or out of one", () => {
    const workspace = makeWorkspace([
      noteOf("ada", "member", [spaceA, spaceB]),
      noteOf("bob", "member", [spaceA]),
      noteOf("cyd", "member", [spaceB]),
      noteOf("olive", "owner", []),
    ]);
    const room = makeRoom();
    room.connect("edit", { userId: "ada", spaceId: spaceA });
    pump(room, workspace, start);
    // Moved to Space B: the Worker reads roles and the Space after the write.
    room.core.accessChanged({ readAtMicros: start * 1000 + 1, roles: [], spaceId: spaceB }, start);
    pump(room, workspace, start + spaceCountCoalesceMs);
    assert.deepStrictEqual(workspace.counts("bob"), ["A:1", "A:0"]);
    assert.deepStrictEqual(workspace.counts("cyd"), ["B:1"]);
    assert.deepStrictEqual(workspace.counts("ada"), ["A:1", "A:0", "B:1"]);
    // Bob hears nothing of the doc's people from now on.
    room.connect("view", { userId: "cyd", spaceId: spaceB, now: start + 3 * spaceCountCoalesceMs });
    pump(room, workspace, start + 3 * spaceCountCoalesceMs);
    assert.deepStrictEqual(workspace.counts("bob"), ["A:1", "A:0"]);
    assert.deepStrictEqual(workspace.counts("cyd"), ["B:1", "B:2"]);
    // Made private: Space B's members hear 0, then nothing.
    room.core.accessChanged(
      { readAtMicros: start * 1000 + 2, roles: [{ userId: "cyd", role: null }], spaceId: null },
      start + 4 * spaceCountCoalesceMs,
    );
    pump(room, workspace, start + 4 * spaceCountCoalesceMs);
    assert.deepStrictEqual(workspace.counts("cyd"), ["B:1", "B:2", "B:0"]);
    room.connect("edit", {
      userId: "ada",
      sessionId: "two",
      now: start + 5 * spaceCountCoalesceMs,
    });
    assert.isFalse(pump(room, workspace, start + 6 * spaceCountCoalesceMs));
    assert.isFalse(pump(room, workspace, start + 6 * spaceCountCoalesceMs + spaceDocCountRepeatMs));
    assert.deepStrictEqual(workspace.counts("cyd"), ["B:1", "B:2", "B:0"]);
    assert.deepStrictEqual(workspace.all("olive"), []);
  });

  it("never tells a Space the doc left while empty that the doc exists", () => {
    for (const nextSpace of [null, spaceB]) {
      const workspace = makeWorkspace([
        noteOf("ada", "member", [spaceA, spaceB]),
        noteOf("bob", "member", [spaceA]),
        noteOf("olive", "owner", []),
      ]);
      const room = makeRoom();
      const ada = room.connect("edit", { userId: "ada", spaceId: spaceA });
      pump(room, workspace, start);
      close(room, ada, start + spaceCountCoalesceMs);
      assert.isTrue(pump(room, workspace, start + spaceCountCoalesceMs));
      assert.deepStrictEqual(workspace.counts("bob"), ["A:1", "A:0"]);
      workspace.forget();
      // Made private, or moved to Space B, while nobody has it open.
      room.core.accessChanged(
        { readAtMicros: start * 1000 + 1, roles: [], spaceId: nextSpace },
        start + 2 * spaceCountCoalesceMs,
      );
      room.connect("edit", {
        userId: "ada",
        sessionId: "again",
        spaceId: nextSpace,
        now: start + 3 * spaceCountCoalesceMs,
      });
      for (const at of [3, 4, 30].map((windows) => start + windows * spaceCountCoalesceMs)) {
        pump(room, workspace, at);
      }
      assert.deepStrictEqual(workspace.all("bob"), []);
      assert.deepStrictEqual(workspace.all("olive"), []);
      assert.deepStrictEqual(workspace.counts("ada"), nextSpace === null ? [] : ["B:1"]);
    }
  });

  it("keeps one report on its way at a time, and the final 0 goes out last", () => {
    const workspace = team();
    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada", spaceId: spaceA });
    const bob = room.connect("view", { userId: "bob", spaceId: spaceA, now: start + 1 });
    const first = room.core.takeSpaceCount(start + 1);
    assert.strictEqual(first?.count, 2);
    // Bob, then Ada, leave while the 2 is still on its way: nothing else may go yet.
    close(room, bob, start + 2);
    for (const at of [start + 2, start + spaceCountCoalesceMs, start + spaceDocCountRepeatMs]) {
      assert.isNull(room.core.takeSpaceCount(at));
      assert.isNull(room.core.takeSpaceCount(at, true));
    }
    close(room, ada, start + 3);
    assert.isNull(room.core.takeSpaceCount(start + 3, true));
    assert.isNull(room.core.nextAlarmAt());
    if (first === null) return;
    workspace.tell({ kind: "SpaceDocPresence", ...first }, start + 1);
    room.core.spaceCountDone(first, true, start + 10);
    // The follow-up waits out its window after the one that was on its way.
    assert.strictEqual(room.core.nextAlarmAt(), start + 10 + spaceCountCoalesceMs);
    assert.isTrue(pump(room, workspace, start + 10 + spaceCountCoalesceMs));
    assert.deepStrictEqual(workspace.counts("bob"), ["A:2", "A:0"]);
    assert.isNull(room.core.nextAlarmAt());
  });

  it("tells a deleted doc's 0 at once, inside the wait between reports", () => {
    const workspace = team();
    const room = makeRoom();
    room.connect("edit", { userId: "ada", spaceId: spaceA });
    pump(room, workspace, start);
    room.core.docDeleted();
    assert.isFalse(pump(room, workspace, start + 10));
    assert.isTrue(pump(room, workspace, start + 10, true));
    assert.deepStrictEqual(workspace.counts("bob"), ["A:1", "A:0"]);
    assert.deepStrictEqual(workspace.all("olive"), []);
  });

  it("leaves a count past its time out of Hello, before the sweep drops it", () => {
    const workspace = makeWorkspace([noteOf("ada", "member", [spaceA])]);
    const room = makeRoom();
    room.connect("edit", { userId: "ada", spaceId: spaceA });
    pump(room, workspace, start);
    const helloAt = (at: number) => {
      const outcome = connect(
        workspace.state,
        { connection: connectionOf("bob", at), member: noteOf("bob", "member", [spaceA]) },
        at,
      );
      const hello = outcome.deliveries.find(
        (delivery) => delivery.connectionId === "bob-1",
      )?.notice;
      return hello?.["_tag"] === "Hello" ? hello.hereNow?.length : undefined;
    };
    assert.strictEqual(helloAt(start + spaceDocCountStaleMs - 1), 1);
    assert.strictEqual(helloAt(start + spaceDocCountStaleMs), 0);
  });

  it("says the counts in Hello to a member who connects later, and to nobody else", () => {
    const workspace = makeWorkspace([noteOf("ada", "member", [spaceA])]);
    const room = makeRoom();
    room.connect("edit", { userId: "ada", spaceId: spaceA });
    pump(room, workspace, start);
    const helloOf = (userId: string, spaceIds: ReadonlyArray<string>, role: RoomMember["role"]) => {
      const outcome = connect(
        workspace.state,
        { connection: connectionOf(userId, start + 10), member: noteOf(userId, role, spaceIds) },
        start + 10,
      );
      workspace.state = outcome.state;
      const hello = outcome.deliveries.find(
        (delivery) => delivery.connectionId === `${userId}-1`,
      )?.notice;
      return hello?.["_tag"] === "Hello" ? hello.hereNow : undefined;
    };
    const room2 = makeRoom({ docId: "33333333-3333-4333-8333-333333333333" });
    assert.deepStrictEqual(helloOf("bob", [spaceA], "member"), [
      { spaceId: spaceA, docId: "22222222-2222-4222-8222-222222222222", count: 1 },
    ]);
    assert.deepStrictEqual(helloOf("olive", [], "owner"), []);
    assert.isNull(room2.core.takeSpaceCount(start));
  });

  it("starts with no counts after the workspace room restarts, and learns them again", () => {
    const workspace = team();
    const room = makeRoom();
    room.connect("edit", { userId: "ada", spaceId: spaceA });
    pump(room, workspace, start);
    // Restarted, or woke from hibernation: memory is gone, connections stay.
    workspace.state = { ...workspace.state, spaceDocs: new Map() };
    workspace.forget();
    // A passed check sends a fresh Hello, which says no counts.
    const checked = check(
      workspace.state,
      {
        note: noteOf("bob", "member", [spaceA]),
        sessionId: "session-bob",
        sessionExpiresAt: start + 24 * 60 * 60_000,
      },
      start + 1000,
    );
    const hello = checked.deliveries.find((delivery) => delivery.connectionId === "bob-1")?.notice;
    assert.deepStrictEqual(hello?.["_tag"] === "Hello" ? hello.hereNow : undefined, []);
    // The doc's room repeats its count, and the members hear it again.
    assert.isFalse(pump(room, workspace, start + spaceDocCountRepeatMs - 1));
    assert.isTrue(pump(room, workspace, start + spaceDocCountRepeatMs));
    assert.deepStrictEqual(workspace.counts("bob"), ["A:1"]);
    assert.deepStrictEqual(workspace.all("olive"), []);
    // A repeat of a count already held tells nobody.
    assert.isTrue(pump(room, workspace, start + 2 * spaceDocCountRepeatMs));
    assert.deepStrictEqual(workspace.counts("bob"), ["A:1"]);
  });

  it("drops a count its doc's room stopped repeating, and the members hear 0", () => {
    const workspace = team();
    const room = makeRoom();
    room.connect("edit", { userId: "ada", spaceId: spaceA });
    pump(room, workspace, start);
    // The doc's room went away without telling 0; the sweep finds it stale.
    const swept = expire(
      workspace.state,
      new Map([
        ["ada-1", start + spaceDocCountStaleMs],
        ["bob-1", start + spaceDocCountStaleMs],
        ["olive-1", start + spaceDocCountStaleMs],
      ]),
      start + spaceDocCountStaleMs,
    );
    workspace.state = swept.state;
    workspace.deliver(swept.deliveries);
    assert.deepStrictEqual(workspace.counts("bob"), ["A:1", "A:0"]);
    assert.deepStrictEqual(workspace.all("olive"), []);
    assert.strictEqual(workspace.state.spaceDocs.size, 0);
  });

  it("tells the count again from a doc room that woke from hibernation with people in it", () => {
    const workspace = team();
    const room = makeRoom();
    room.connect("edit", { userId: "ada", spaceId: spaceA });
    pump(room, workspace, start);
    // The same sockets, a new core: what it told is forgotten.
    const woke = makeRoom({ woke: room.sockets });
    assert.isTrue(pump(woke, workspace, start + 10));
    // The workspace room already holds 1: nobody hears it twice.
    assert.deepStrictEqual(workspace.counts("ada"), ["A:1"]);
  });

  it("tells 0 at once when the last person leaves as the first event after a wake", () => {
    const workspace = team();
    const room = makeRoom();
    const ada = room.connect("edit", { userId: "ada", spaceId: spaceA });
    pump(room, workspace, start);
    assert.deepStrictEqual(workspace.counts("bob"), ["A:1"]);
    // Evicted while Ada stays: a new core over her socket.
    const woke = makeRoom({ woke: room.sockets });
    close(woke, ada, start + 10);
    assert.isTrue(pump(woke, workspace, start + 10));
    assert.deepStrictEqual(workspace.counts("bob"), ["A:1", "A:0"]);
    assert.deepStrictEqual(workspace.counts("ada"), ["A:1", "A:0"]);
    assert.deepStrictEqual(workspace.all("olive"), []);
    assert.strictEqual(workspace.state.spaceDocs.size, 0);
    assert.isNull(woke.core.nextAlarmAt());
  });

  it("never lets a connect from a Worker before Spaces take the doc out of its Space", () => {
    const workspace = team();
    const room = makeRoom();
    room.connect("edit", { userId: "ada", spaceId: spaceA });
    pump(room, workspace, start);
    // A newer role read, but no Space in it: that Worker knows of none.
    const request = {
      workspaceId,
      docId,
      userId: "bob",
      userName: "Bob",
      sessionId: "session-bob",
      sessionExpiresAt: start + 24 * 60 * 60_000,
      role: "view",
      formatVersion: 1,
      readAtMicros: start * 1000 + 5,
    } as const;
    assert.deepStrictEqual(room.core.admit(request, start + 10), { kind: "admitted" });
    const socket = makeSocket();
    room.sockets.push(socket);
    room.core.open(socket, request, start + 10);
    // It takes the Space Ada's connect read, so it can never stand for an older one.
    assert.strictEqual(socket.current()?.spaceId, spaceA);
    assert.notStrictEqual(socket.current()?.spaceReadAtMicros, 0);
    assert.isTrue(pump(room, workspace, start + spaceCountCoalesceMs));
    assert.deepStrictEqual(workspace.counts("bob"), ["A:1", "A:2"]);
  });

  it("never brings back the old Space when a connect after a missed move closes", () => {
    const workspace = makeWorkspace([
      noteOf("ada", "member", [spaceA, spaceB]),
      noteOf("bob", "member", [spaceA]),
      noteOf("cyd", "member", [spaceB]),
      noteOf("olive", "owner", []),
    ]);
    const room = makeRoom();
    room.connect("edit", { userId: "ada", spaceId: spaceA, readAtMicros: 100 });
    pump(room, workspace, start);
    // Moved to Space B, but the move notice never reached this room.
    const cyd = room.connect("view", {
      userId: "cyd",
      spaceId: spaceB,
      readAtMicros: 200,
      now: start + 10,
    });
    assert.isTrue(pump(room, workspace, start + spaceCountCoalesceMs));
    close(room, cyd, start + 2 * spaceCountCoalesceMs);
    assert.isTrue(pump(room, workspace, start + 2 * spaceCountCoalesceMs));
    assert.isFalse(pump(room, workspace, start + 3 * spaceCountCoalesceMs));
    assert.deepStrictEqual(workspace.counts("bob"), ["A:1", "A:0"]);
    assert.deepStrictEqual(workspace.counts("cyd"), ["B:2", "B:1"]);
    assert.deepStrictEqual(workspace.all("olive"), []);
  });

  it("never lets a connect with an older Space read bring back the old Space", () => {
    const workspace = makeWorkspace([
      noteOf("ada", "member", [spaceA, spaceB]),
      noteOf("bob", "member", [spaceA]),
      noteOf("cyd", "member", [spaceB]),
      noteOf("olive", "owner", []),
    ]);
    const room = makeRoom();
    const cyd = room.connect("edit", { userId: "cyd", spaceId: spaceB, readAtMicros: 200 });
    pump(room, workspace, start);
    // Read before the move to Space B, connected after it.
    room.connect("edit", { userId: "ada", spaceId: spaceA, readAtMicros: 100, now: start + 10 });
    assert.isTrue(pump(room, workspace, start + spaceCountCoalesceMs));
    close(room, cyd, start + 2 * spaceCountCoalesceMs);
    assert.isTrue(pump(room, workspace, start + 2 * spaceCountCoalesceMs));
    assert.isFalse(pump(room, workspace, start + 3 * spaceCountCoalesceMs));
    assert.deepStrictEqual(workspace.all("bob"), []);
    assert.deepStrictEqual(workspace.counts("cyd"), ["B:1", "B:2", "B:1"]);
    assert.deepStrictEqual(workspace.all("olive"), []);
  });

  it("tells 0 at once for a doc deleted as the first event after a wake", () => {
    const workspace = team();
    const room = makeRoom();
    room.connect("edit", { userId: "ada", spaceId: spaceA });
    pump(room, workspace, start);
    const woke = makeRoom({ woke: room.sockets });
    woke.core.docDeleted();
    assert.isTrue(pump(woke, workspace, start + 10, true));
    assert.deepStrictEqual(workspace.counts("bob"), ["A:1", "A:0"]);
  });
});
