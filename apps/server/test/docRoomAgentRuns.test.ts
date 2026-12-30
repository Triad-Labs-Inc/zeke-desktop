import type { DocAgentOp } from "@zeke/shared";
import { newestDocFormatVersionOf } from "@zeke/shared/docRules";
import { describe, expect, it } from "vitest";
import {
  type DocAgentCallAnswer,
  type DocAgentCallRequest,
  type DocAgentUndoRequest,
} from "../src/docs/docRoomAgentRuns.ts";
import { keepSettledMs, maxClients, maxDoneRows } from "../src/docs/docRoomAgentRows.ts";
import { makeDocRoomCore } from "../src/docs/docRoomCore.ts";
import { makeDocRoomStorage } from "../src/docs/docRoomStorage.ts";
import { openBoardCopy, openCopy, readAs, readBoardAs } from "./testDocAgents.ts";
import { docId, makeRoom, start, workspaceId } from "./testDocRoom.ts";

/** Agents' calls and Undos in a doc's room, without the Worker and Postgres around it. */

const title = "Plan";
const doc = {
  workspaceId,
  docId,
  kind: "doc" as const,
  formatVersion: 1,
  title,
  readAtMicros: start * 1000,
};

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
    options: Partial<Extract<DocAgentCallRequest, { readonly ops: unknown }>> = {},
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
    // Done, though nothing of it is left to tell Postgres.
    expect(woken.agentRuns.callsDone(["call-1", "call-2"])).toEqual([]);
    expect(woken.agentRuns.callState("call-1", "maya")).toBe("applied");
    expect(woken.agentRuns.callState("call-1", "jonah")).toBe("absent");
    expect(woken.agentRuns.callState("call-2", "maya")).toBe("absent");
  });

  it("tells of lost calls in the order it did them", () => {
    const room = makeAgentRoom();
    const { ids } = room.read();
    for (const [at, id] of ids.entries()) {
      room.call([replace(id, `new ${at}`)], { callId: `call-${at}` });
    }
    const done = room.core.agentRuns.callsDone(["call-2", "call-0", "call-9", "call-1"]);
    expect(done.map(({ callId }) => callId)).toEqual(["call-0", "call-1", "call-2"]);
  });

  it("no longer says that a call never came once it forgot some", () => {
    const room = makeAgentRoom();
    const { agentRows } = room.storage;
    for (let at = 0; at <= maxDoneRows; at += 1) {
      agentRows.addCall({
        callId: `old-${at}`,
        runId: "run-0",
        userId: "maya",
        body: "{}",
        stateVector: new Uint8Array(),
        clientIds: [],
      });
    }
    const all = Array.from({ length: maxDoneRows + 1 }, (_, at) => `old-${at}`);
    agentRows.settled(all, [], start);
    expect(room.core.agentRuns.callState("call-1", "maya")).toBe("absent");
    agentRows.settled([], [], start + keepSettledMs);
    expect(agentRows.call("old-0")).toBeUndefined();
    expect(room.core.agentRuns.callState("old-0", "maya")).toBe("unknown");
    expect(room.core.agentRuns.callState("call-1", "maya")).toBe("unknown");
    expect(room.core.agentRuns.callState("old-9", "maya")).toBe("applied");
    // One it refused it still knows of.
    room.call([replace("gone.1", "X")], { callId: "call-2" });
    expect(room.core.agentRuns.callState("call-2", "maya")).toBe("refused");
    expect(room.core.agentRuns.callState("call-2", "jonah")).toBe("unknown");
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
    expect(room.core.agentRuns.callState("call-1", "maya")).toBe("refused");

    // The same call sent twice at once is refused twice, though it would do now.
    room.jonah.textAt(1).delete(3, 5);
    room.jonah.send();
    expect(room.call([replace(room.read().ids[1], "TWO")])).toEqual(answer);
    expect(room.read().texts).toEqual(["one", "two", "three"]);

    // And after the room slept in between.
    const woken = makeDocRoomCore({ storage: makeDocRoomStorage(room.sql), sockets: () => [] });
    const request = { doc, runId: "run-1", userId: "maya", seen: room.read() };
    expect(
      woken.agentRuns.applyCall(
        { ...request, callId: "call-1", ops: [replace(room.read().ids[1], "TWO")] },
        room.tick(),
      ),
    ).toEqual(answer);
    expect(room.read().texts).toEqual(["one", "two", "three"]);
  });

  it("does not do a call later that it could not read the doc for", () => {
    const room = makeAgentRoom();
    const ops = [replace(room.read().ids[0], "ONE")];
    const formatVersion = newestDocFormatVersionOf("doc");
    room.core.formatVersionChanged({ workspaceId, docId, formatVersion: formatVersion + 1 });
    expect(room.call(ops)).toEqual({ kind: "unreadable" });
    room.sql.exec("update doc_meta set format_version = ?", formatVersion);
    const woken = makeDocRoomCore({ storage: makeDocRoomStorage(room.sql), sockets: () => [] });
    const request = { doc, callId: "call-1", runId: "run-1", userId: "maya", ops };
    expect(woken.agentRuns.applyCall({ ...request, seen: room.read() }, room.tick())).toEqual({
      kind: "unreadable",
    });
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
    for (const table of [
      "doc_clients",
      "agent_calls",
      "agent_undos",
      "undo_clients",
      "refused_calls",
    ]) {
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

  it("goes by what Postgres settled of a title, not by its own copy of the call", () => {
    const room = makeAgentRoom();
    const { ids } = room.read();
    const { seq, body } = doneCall(
      room.call([replace(ids[0], "ONE"), { op: "set_title", title: "Agent's" }]),
    );
    expect(body.changes.title).toEqual({ before: title, after: "Agent's" });
    // Jonah renamed the doc first, so the agent's title was never the doc's.
    const calls = [
      { callId: "call-1", runId: "run-1", seq, changes: { ...body.changes, title: null } },
    ].map((call) => ({ ...call, changes: JSON.stringify(call.changes) }));
    expect(room.undo({ doc: { ...doc, title: "Jonah's" }, calls })).toMatchObject({
      kind: "undone",
      work: { undos: [{ body: { title: null, counts: { restored: 1, title: null } } }] },
    });
    expect(room.read().texts).toEqual(["one", "two", "three"]);
  });

  it("goes by the title the doc has once Postgres has the calls it lacks", () => {
    const rename = (
      room: ReturnType<typeof makeAgentRoom>,
      [callId, runId]: readonly [string, string],
      from: string,
      to: string,
    ) =>
      doneCall(
        room.call([{ op: "set_title", title: to }], {
          callId,
          runId,
          doc: { ...doc, title: from },
          seen: { ...room.read(), title: from },
        }),
      );
    const undone = (answer: ReturnType<ReturnType<typeof makeAgentRoom>["undo"]>) =>
      answer.kind === "undone" ? answer.work.undos.at(-1)?.body : answer.kind;

    const own = makeAgentRoom();
    rename(own, ["call-1", "run-1"], "Plan", "Proposal");
    expect(undone(own.undo())).toMatchObject({
      title: { read: "Proposal", back: "Plan" },
      counts: { title: "restored" },
    });
    // And by the Undos it lacks.
    rename(own, ["call-2", "run-2"], "Plan", "Final");
    expect(undone(own.undo({ runId: "run-2" }))).toMatchObject({ title: null });

    const both = makeAgentRoom();
    rename(both, ["call-1", "run-1"], "Plan", "Proposal");
    rename(both, ["call-2", "run-2"], "Proposal", "Final");
    expect(undone(both.undo())).toMatchObject({ title: null, counts: { title: "kept" } });

    // Someone gave it the agent's title themselves: the run never did.
    const theirs = makeAgentRoom();
    rename(theirs, ["call-1", "run-1"], "Plan", "Proposal");
    expect(undone(theirs.undo({ doc: { ...doc, title: "Proposal" } }))).toMatchObject({
      title: null,
      counts: { title: null },
    });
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

const say = (item: string, text: string) => ({ op: "set_text", item, text });

describe("a whiteboard's room", () => {
  const board = { ...doc, kind: "whiteboard" as const };
  const makeBoardRoom = () => {
    const room = makeRoom();
    let now = start;
    const tick = () => (now += 1);
    const socket = room.connect("edit", { userId: "jonah", kind: "whiteboard" });
    const jonah = openBoardCopy(room.core, socket, tick);
    jonah.add("one", "one");
    jonah.add("two", "two", 300);
    jonah.send();
    // Afresh, since a core that woke has a storage of its own.
    const read = () => readBoardAs(title, makeDocRoomStorage(room.sql).readSnapshot());
    const callWith = (
      core: Pick<typeof room.core, "agentRuns">,
      callId: string,
      boardOps: ReadonlyArray<Readonly<Record<string, unknown>>>,
      runId = "run-1",
    ) =>
      core.agentRuns.applyCall(
        { doc: board, callId, runId, userId: "maya", boardOps, seen: read() },
        tick(),
      );
    const undo = (core: Pick<typeof room.core, "agentRuns"> = room.core, runId = "run-1") =>
      core.agentRuns.undoRun(
        { doc: board, runId, userId: "priya", calls: [], undoneRunIds: [] },
        tick(),
      );
    return { ...room, jonah, read, callWith, undo };
  };
  it("keeps a call, its refusal and its Undo over a sleep, and does each once", () => {
    const room = makeBoardRoom();
    const wake = () =>
      makeDocRoomCore({ storage: makeDocRoomStorage(room.sql), sockets: () => [] });
    const done = room.callWith(room.core, "call-1", [say("one", "ONE")]);
    expect(done).toMatchObject({ kind: "done", call: { callId: "call-1" } });
    expect(room.storage.readMeta()?.lastEditedBy).toBe("maya");
    expect(room.core.takeProjection(start + 60 * 60_000)).toMatchObject({ docId });
    const refused = room.callWith(room.core, "call-2", [say("gone", "x")]);
    expect(refused).toMatchObject({ kind: "refused", problems: [{ code: "not_found" }] });

    expect(room.callWith(wake(), "call-1", [say("one", "ONE")])).toEqual(done);
    expect(room.callWith(wake(), "call-2", [say("one", "x")])).toEqual(refused);
    const undone = room.undo(wake());
    expect(undone).toMatchObject({ kind: "undone", work: { undos: [{ userId: "priya" }] } });
    expect(room.undo(wake())).toEqual(undone);
    expect(room.read().texts).toEqual({ one: "one", two: "two" });
    // The run is undone: what its agent does next is of another one.
    expect(room.callWith(room.core, "call-3", [say("two", "TWO")])).toMatchObject({
      kind: "runUndone",
    });
  });

  it("undoes one run after another, the last first, and takes no Undo for someone's edit", () => {
    const room = makeBoardRoom();
    const wake = () =>
      makeDocRoomCore({ storage: makeDocRoomStorage(room.sql), sockets: () => [] });
    room.callWith(room.core, "call-1", [say("one", "ONE"), { op: "add_sticky", text: "extra" }]);
    const extra = Object.keys(room.read().texts).find((id) => id !== "one" && id !== "two")!;
    room.callWith(room.core, "call-2", [say("one", "Uno"), say(extra, "más")], "run-2");
    expect(room.undo(wake(), "run-2")).toMatchObject({ kind: "undone" });
    expect(room.read().texts).toEqual({ one: "ONE", two: "two", [extra]: "extra" });
    const last = room.undo(wake());
    if (last.kind !== "undone") throw new Error(last.kind);
    expect(last.work.undos.at(-1)?.body.counts).toMatchObject({
      restored: 1,
      removed: 1,
      edited: 0,
    });
    expect(room.read().texts).toEqual({ one: "one", two: "two" });
  });

  it("names nobody for a copy it does not know, and refuses what is too large to undo", () => {
    const room = makeBoardRoom();
    room.callWith(room.core, "call-1", [say("one", "ONE")]);
    room.jonah.receive();
    room.jonah.say("one", "ONE by Jonah");
    room.jonah.send();
    room.sql.exec("delete from doc_clients");
    const woken = makeDocRoomCore({ storage: makeDocRoomStorage(room.sql), sockets: () => [] });
    expect(room.undo(woken)).toMatchObject({
      work: { undos: [{ body: { counts: { edited: 1 }, editorIds: [], isEditorUnknown: true } }] },
    });

    const large = makeBoardRoom();
    const text = "x".repeat(9_500);
    const many = Array.from({ length: 170 }, () => ({ op: "add_sticky", text }));
    expect(large.callWith(large.core, "call-1", many)).toMatchObject({
      kind: "refused",
      problems: [{ index: null, code: "limit_exceeded" }],
    });
    expect(large.read().texts).toEqual({ one: "one", two: "two" });
  });

  it("does nothing for an agent that takes it for a doc of another kind, or in a newer format", () => {
    const room = makeBoardRoom();
    const request = { doc, callId: "call-1", runId: "run-1", userId: "maya" };
    const seen = { title, blocks: [], stateVector: null };
    const ops = [{ op: "insert_blocks" as const, after: null, markdown: "Hi" }];
    expect(room.core.agentRuns.applyCall({ ...request, ops, seen }, start)).toEqual({
      kind: "gone",
    });
    const formatVersion = newestDocFormatVersionOf("whiteboard") + 1;
    room.core.formatVersionChanged({ workspaceId, docId, formatVersion });
    expect(room.callWith(room.core, "call-1", [say("one", "ONE")])).toEqual({
      kind: "unreadable",
    });
    expect(room.read().texts).toEqual({ one: "one", two: "two" });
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
