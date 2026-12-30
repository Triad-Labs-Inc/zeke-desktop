import type { DocAgentOp } from "@zeke/shared";
import { newestDocFormatVersionOf } from "@zeke/shared/docRules";
import { describe, expect, it } from "vitest";
import {
  type DocAgentCallAnswer,
  type DocAgentCallRequest,
  type DocAgentUndoRequest,
} from "../src/docs/docRoomAgentRuns.ts";
import { keepSettledMs, maxClients } from "../src/docs/docRoomAgentRows.ts";
import { makeDocRoomCore } from "../src/docs/docRoomCore.ts";
import { makeDocRoomStorage } from "../src/docs/docRoomStorage.ts";
import { openCopy, readAs } from "./testDocAgents.ts";
import { docId, makeRoom, start, workspaceId } from "./testDocRoom.ts";

/** Agents' calls and Undos in a doc's room, without the Worker and Postgres around it. */

const title = "Plan";
const doc = { workspaceId, docId, formatVersion: 1, title, readAtMicros: start * 1000 };

const replace = (id: string | undefined, markdown: string): DocAgentOp => ({
  op: "replace_blocks",
  blocks: [id ?? ""],
  markdown,
});

const makeAgentRoom = (texts: ReadonlyArray<string> = ["one", "two", "three"]) => {
  const room = makeRoom();
  let now = start;
  const tick = () => (now += 1);
  const open = (userId: string) =>
    openCopy(room.core, room.connect("edit", { userId, sessionId: `s-${userId}` }), tick);
  const jonah = open("jonah");
  jonah.write(...texts);
  const read = () => readAs(title, room.storage.readSnapshot());
  const call = (
    ops: ReadonlyArray<DocAgentOp>,
    options: Partial<DocAgentCallRequest> = {},
  ): DocAgentCallAnswer =>
    room.core.agentRuns.applyCall(
      { doc, callId: "call-1", runId: "run-1", userId: "maya", ops, seen: read(), ...options },
      tick(),
    );
  const undo = (options: Partial<DocAgentUndoRequest> = {}) =>
    room.core.agentRuns.undoRun(
      { doc, runId: "run-1", userId: "priya", calls: [], undoneRunIds: [], ...options },
      tick(),
    );
  return { ...room, jonah, open, read, call, undo, tick };
};

const doneCall = (answer: DocAgentCallAnswer) => {
  if (answer.kind !== "done") throw new Error(`It was ${answer.kind}.`);
  return answer.call;
};

describe("an agent's call in the doc's room", () => {
  it("changes the doc for everyone who has it open, owes a projection, and is done once", () => {
    const room = makeAgentRoom();
    const [one] = room.read().ids;
    const first = room.call([replace(one, "ONE")]);
    expect(doneCall(first)).toMatchObject({ callId: "call-1", runId: "run-1" });
    room.jonah.receive();
    expect(room.jonah.texts()).toEqual(["ONE", "two", "three"]);
    expect(room.storage.readMeta()?.lastEditedBy).toBe("maya");
    expect(room.core.takeProjection(start + 60 * 60_000)).toMatchObject({ docId });

    const again = room.call([replace(one, "ONE")]);
    expect(again).toEqual(first);
    expect(room.read().texts).toEqual(["ONE", "two", "three"]);
  });

  it("answers the same after the room slept, and after Postgres has it", () => {
    const room = makeAgentRoom();
    const [one] = room.read().ids;
    const first = room.call([replace(one, "ONE")]);
    const woken = makeDocRoomCore({ storage: makeDocRoomStorage(room.sql), sockets: () => [] });
    const request = {
      doc,
      callId: "call-1",
      runId: "run-1",
      userId: "maya",
      ops: [replace(one, "ONE")],
      seen: room.read(),
    };
    expect(woken.agentRuns.applyCall(request, room.tick())).toEqual(first);
    const settledAt = room.tick();
    woken.agentRuns.settled({ callIds: ["call-1"], runIds: [] }, settledAt);
    expect(woken.agentRuns.applyCall(request, room.tick())).toEqual(first);
    woken.agentRuns.settled({ callIds: [], runIds: [] }, settledAt + keepSettledMs);
    expect(woken.agentRuns.applyCall(request, room.tick())).toEqual({ kind: "doneBefore" });
    expect(woken.agentRuns.callsDone(["call-1", "call-2"])).toEqual({
      done: [],
      never: ["call-2"],
    });
  });

  it("refuses all of it when a block changed since, and says who changed it", () => {
    const room = makeAgentRoom();
    const seen = room.read();
    room.jonah.textAt(1).insert(3, " more");
    room.jonah.send();
    const answer = room.call([replace(seen.ids[0], "ONE"), replace(seen.ids[1], "TWO")], {
      seen,
    });
    expect(answer).toMatchObject({
      kind: "refused",
      problems: [{ index: 1, code: "version_conflict" }],
      blocks: [{ id: seen.ids[1], markdown: "two more" }],
      changedBy: ["jonah"],
    });
    expect(room.read().texts).toEqual(["one", "two more", "three"]);
    expect(room.core.agentRuns.callsDone(["call-1"]).never).toEqual(["call-1"]);

    // The same call sent twice at once is refused twice, though it would do now.
    room.jonah.textAt(1).delete(3, 5);
    room.jonah.send();
    expect(room.call([replace(room.read().ids[1], "TWO")])).toEqual(answer);
    expect(room.read().texts).toEqual(["one", "two", "three"]);
  });

  it("names nobody when the agent did not say what it read, or a copy is unknown", () => {
    const room = makeAgentRoom();
    const seen = room.read();
    room.jonah.textAt(1).insert(3, " more");
    room.jonah.send();
    const ops = [replace(seen.ids[1], "TWO")];
    expect(room.call(ops, { seen: { ...seen, stateVector: null } })).toMatchObject({
      changedBy: [],
    });
    expect(
      room.call(ops, { callId: "call-2", seen: { ...seen, stateVector: new Uint8Array([255]) } }),
    ).toMatchObject({ changedBy: [] });
    room.sql.exec("delete from doc_clients");
    const woken = makeDocRoomCore({ storage: makeDocRoomStorage(room.sql), sockets: () => [] });
    expect(
      woken.agentRuns.applyCall(
        { doc, callId: "call-9", runId: "run-1", userId: "maya", ops, seen },
        room.tick(),
      ),
    ).toMatchObject({ kind: "refused", changedBy: [] });
  });

  it("does nothing for another doc, a deleted one, a role that changed since, or a newer format", () => {
    const room = makeAgentRoom();
    const before = room.read();
    const ops = [replace(before.ids[0], "ONE")];
    const other = "99999999-9999-4999-8999-999999999999";
    expect(room.call(ops, { doc: { ...doc, docId: other } })).toEqual({ kind: "gone" });
    expect(room.call(ops, { doc: { ...doc, workspaceId: other } })).toEqual({ kind: "gone" });

    const heardAt = doc.readAtMicros + 5;
    room.core.accessChanged(
      { roles: [{ userId: "maya", role: "view" }], readAtMicros: heardAt },
      room.tick(),
    );
    expect(room.call(ops)).toEqual({ kind: "checkAgain" });
    expect(room.undo({ userId: "maya" })).toEqual({ kind: "checkAgain" });
    expect(room.read()).toEqual(before);
    expect(room.call(ops, { doc: { ...doc, readAtMicros: heardAt + 1 } }).kind).toBe("done");

    const formatVersion = newestDocFormatVersionOf("doc") + 1;
    room.core.formatVersionChanged({ workspaceId, docId, formatVersion });
    expect(room.undo()).toEqual({ kind: "unreadable" });
    room.core.docDeleted();
    expect(room.undo()).toEqual({ kind: "gone" });
    for (const table of ["doc_clients", "agent_calls", "agent_undos"]) {
      expect(room.sql.exec(`select * from ${table}`)).toEqual([]);
    }
  });

  it("keeps the change and its record in one transaction, and refuses one too large to undo", () => {
    const room = makeAgentRoom();
    const [one] = room.read().ids;
    room.statements.length = 0;
    room.call([replace(one, "ONE")]);
    const writes = room.statements.filter(({ query }) =>
      /insert into (doc_updates|agent_calls)/.test(query),
    );
    expect(writes).toHaveLength(2);
    expect(writes.every(({ inTransaction }) => inTransaction)).toBe(true);

    // As JSON, each quotation mark takes two bytes.
    const large = makeAgentRoom(Array.from({ length: 50 }, () => '"'.repeat(20_000)));
    const before = large.read().blocks;
    const answer = large.call([{ op: "delete_blocks", blocks: large.read().ids }]);
    expect(answer).toMatchObject({ kind: "refused", problems: [{ code: "limit_exceeded" }] });
    expect(large.read().blocks).toEqual(before);
  });

  it("sends a call whose run was undone meanwhile to another run", () => {
    const room = makeAgentRoom();
    const { ids } = room.read();
    room.call([replace(ids[0], "ONE")]);
    expect(room.undo().kind).toBe("undone");
    const answer = room.call([replace(ids[1], "TWO")], { callId: "call-2" });
    expect(answer).toMatchObject({ kind: "runUndone", work: { undos: [{ runId: "run-1" }] } });
    expect(room.read().texts).toEqual(["one", "two", "three"]);
  });
});

describe("undoing a run in the doc's room", () => {
  it("undoes once, with calls Postgres never heard of, and answers a repeat the same", () => {
    const room = makeAgentRoom();
    const { ids } = room.read();
    room.call([replace(ids[0], "ONE")]);
    room.call([replace(ids[1], "TWO"), { op: "insert_blocks", after: null, markdown: "new" }], {
      callId: "call-2",
    });
    const first = room.undo();
    expect(first).toMatchObject({
      kind: "undone",
      work: {
        calls: [{ callId: "call-1" }, { callId: "call-2" }],
        undos: [{ runId: "run-1", userId: "priya", body: { counts: { restored: 2, removed: 1 } } }],
      },
    });
    expect(room.read().texts).toEqual(["one", "two", "three"]);
    // Jonah writes the agent's words by hand: a second Undo must not touch them.
    room.jonah.receive();
    room.jonah.textAt(0).insert(0, "ONE ");
    room.jonah.send();
    expect(room.undo({ userId: "jonah" })).toEqual(first);
    expect(room.read().texts).toEqual(["ONE one", "two", "three"]);
    expect(room.undo({ undoneRunIds: ["run-1"] })).toMatchObject({
      kind: "undone",
      work: { undos: [] },
    });
    expect(room.undo({ runId: "run-2" })).toEqual({ kind: "noRun" });
  });

  it("keeps what someone edited since and names them, or says that it does not know", () => {
    const room = makeAgentRoom();
    const { ids } = room.read();
    room.call([replace(ids[0], "ONE"), replace(ids[1], "TWO")]);
    room.jonah.receive();
    room.jonah.textAt(1).insert(3, "!");
    room.jonah.send();
    const known = room.undo();
    expect(known).toMatchObject({
      work: {
        undos: [
          {
            body: {
              counts: { restored: 1, edited: 1 },
              editorIds: ["jonah"],
              isEditorUnknown: false,
              marks: [{ kind: "changed" }],
            },
          },
        ],
      },
    });
    expect(room.read().texts).toEqual(["one", "TWO!", "three"]);

    // Yjs does not say who took words out.
    const cut = makeAgentRoom();
    cut.call([replace(cut.read().ids[0], "ONE")]);
    cut.jonah.receive();
    cut.jonah.textAt(0).delete(0, 1);
    cut.jonah.send();
    expect(cut.undo()).toMatchObject({
      work: { undos: [{ body: { editorIds: [], isEditorUnknown: true } }] },
    });
  });

  it("brings the other runs along when it makes a block anew", () => {
    const room = makeAgentRoom();
    const { ids } = room.read();
    room.call([replace(ids[1], "TWO")]);
    room.call([{ op: "delete_blocks", blocks: [ids[1] ?? ""] }], {
      callId: "call-2",
      runId: "run-2",
    });
    expect(room.read().texts).toEqual(["one", "three"]);
    expect(room.undo({ runId: "run-2" }).kind).toBe("undone");
    expect(room.read().texts).toEqual(["one", "TWO", "three"]);
    expect(room.undo()).toMatchObject({ kind: "undone" });
    expect(room.read().texts).toEqual(["one", "two", "three"]);
  });
});

describe("who each open copy was", () => {
  it("writes nothing more for a copy it knows, and keeps no more than the newest", () => {
    const room = makeAgentRoom();
    const noted = () =>
      room.statements.filter(({ query }) => query.includes("into doc_clients")).length;
    const before = noted();
    for (let at = 0; at < 20; at += 1) {
      room.jonah.textAt(0).insert(0, "x");
      room.jonah.send();
    }
    expect(noted()).toBe(before);
    expect(room.storage.agentRows.userOfClient(room.jonah.clientId)).toBe("jonah");
    // The first person to send something of a copy has it.
    room.storage.agentRows.noteClients([room.jonah.clientId], "cleo", start);
    expect(room.storage.agentRows.userOfClient(room.jonah.clientId)).toBe("jonah");

    const many = Array.from({ length: maxClients + 501 }, (_, at) => at + 1);
    room.sql.transaction(() => room.storage.agentRows.noteClients(many, "cleo", start + 10_000));
    expect(room.sql.exec("select count(*) as n from doc_clients")[0]?.["n"]).toBe(maxClients);
  });
});
