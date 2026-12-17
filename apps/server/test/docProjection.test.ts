import { assert, describe, it } from "@effect/vitest";
import {
  findDocAccess,
  findWorkspaceMember,
  getDocVersion,
  listDocBlocks,
  listDocChanges,
  listDocVersions,
} from "@zeke/db";
import { docVersionMinIntervalMs } from "@zeke/shared/docRules";
import { docYjsFragmentName } from "@zeke/doc-format";
import { encodeDocSyncFrame } from "@zeke/shared/docSyncProtocol";
import { Effect, Predicate } from "effect";
import * as Y from "yjs";
import type { DocProjectionJob } from "../src/docs/docProjectionJobs.ts";
import {
  type DocProjectionOutcome,
  runDocProjectionBatch,
} from "../src/docs/docProjectionQueue.ts";
import type { QueueJobMessage } from "../src/queueBatch.ts";
import { makeRecordingDocRooms } from "./testDocRooms.ts";
import { makeDocProjection } from "../src/docs/docProjectionService.ts";
import { type DocRoomSnapshot, type DocSocket, makeDocRoomCore } from "../src/docs/docRoomCore.ts";
import type { DocRoomAttachment } from "../src/docs/docRoomProtocol.ts";
import { makeDocRoomStorage } from "../src/docs/docRoomStorage.ts";
import { createDoc, detailsOf, listOf, shared, user } from "./testDocRoutes.ts";
import { makeSql } from "./testDocRoomSql.ts";
import { onDatabase, type Team, timeout, withTeam } from "./testRoutes.ts";

/**
 * The doc projection end to end: real Yjs updates in a doc room's core
 * (over `node:sqlite`), its read-only snapshot, the queue's consumer, and
 * the readable copy in the real local Postgres.
 */

/** A socket that takes every frame and keeps its attachment. */
const makeSocket = (): DocSocket => {
  let attachment: DocRoomAttachment | undefined;
  return {
    send: () => undefined,
    close: () => undefined,
    attachment: () => attachment,
    setAttachment: (next) => {
      attachment = next;
    },
    lastPingAt: () => null,
  };
};

const start = 1_800_000_000_000;

/** A block element as the editor writes it: a `blockId`, text, and a heading's level. */
const element = (name: string, blockId: string, text: string, level?: number) => {
  const node = new Y.XmlElement(name);
  node.setAttribute("blockId", blockId);
  if (level !== undefined) {
    // y-tiptap keeps attributes as JSON values, so a heading's level is a
    // number, which `Y.XmlElement`'s default typing (strings) does not allow.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above
    node.setAttribute("level", level as unknown as string);
  }
  node.insert(0, [new Y.XmlText(text)]);
  return node;
};

/** A doc of Ada's, its room with Ada connected to edit, and a Y.Doc to type in. */
const makeEditedDoc = (team: Team) =>
  Effect.gen(function* () {
    const doc = yield* createDoc(team, team.ada, { title: "Plan" });
    const { sql, statements } = makeSql();
    const storage = makeDocRoomStorage(sql);
    const sockets: Array<DocSocket> = [];
    const core = makeDocRoomCore({ storage, sockets: () => sockets });
    const request = {
      workspaceId: team.workspaceId,
      docId: doc.id,
      userId: team.ada.user.id,
      userName: "Ada",
      sessionId: "session-ada",
      sessionExpiresAt: start + 24 * 60 * 60_000,
      role: "edit" as const,
      formatVersion: 1,
      readAtMicros: start * 1000,
      spaceId: null,
    };
    assert.deepStrictEqual(core.admit(request, start), { kind: "admitted" });
    const socket = makeSocket();
    sockets.push(socket);
    core.open(socket, request, start);

    const ydoc = new Y.Doc();
    const fragment = ydoc.getXmlFragment(docYjsFragmentName);
    /** Changes the Y.Doc with `change`, and sends the room the update it made. */
    const edit = (change: () => void, now = start + 1) => {
      const before = Y.encodeStateVector(ydoc);
      change();
      const update = Y.encodeStateAsUpdate(ydoc, before);
      core.receive(socket, encodeDocSyncFrame({ kind: "Update", clientSeq: 0, update }), now);
    };

    const accessOf = Effect.flatMap(
      findWorkspaceMember({ workspaceId: team.workspaceId, userId: team.ada.user.id }),
      (member) => findDocAccess(member, doc.id),
    );
    const blocks = onDatabase(team.database, Effect.flatMap(accessOf, listDocBlocks));
    const changes = onDatabase(team.database, Effect.flatMap(accessOf, listDocChanges));
    const versions = onDatabase(team.database, Effect.flatMap(accessOf, listDocVersions));
    const versionBytes = (versionId: string) =>
      onDatabase(
        team.database,
        Effect.flatMap(accessOf, (access) => getDocVersion(access, versionId)),
      ).pipe(Effect.map((version) => version.snapshot));

    const job: DocProjectionJob = { kind: "project", workspaceId: team.workspaceId, docId: doc.id };
    /** Each `DocsChanged` the projection told: the workspace and who. */
    const told: Array<{ workspaceId: string; userIds: ReadonlyArray<string> }> = [];
    const projectionWith = (
      read: (docId: string) => Effect.Effect<DocRoomSnapshot | null, unknown>,
    ) =>
      makeDocProjection({
        readSnapshot: read,
        docDeleted: () => Effect.void,
        run: (query) => onDatabase(team.database, query),
        docsChanged: (workspaceId, userIds) =>
          Effect.sync(() => void told.push({ workspaceId, userIds })),
      });
    const projection = projectionWith((docId) =>
      Effect.sync(() => (docId === doc.id ? core.readSnapshot() : null)),
    );
    /** Connects `session` to the room to edit; what it returns types as them. */
    const connect = (session: Team["ada"], name: string) => {
      const other = { ...request, userId: session.user.id, userName: name, sessionId: name };
      assert.deepStrictEqual(core.admit(other, start), { kind: "admitted" });
      const otherSocket = makeSocket();
      sockets.push(otherSocket);
      core.open(otherSocket, other, start);
      return (change: () => void, now: number) => {
        const before = Y.encodeStateVector(ydoc);
        change();
        const update = Y.encodeStateAsUpdate(ydoc, before);
        core.receive(
          otherSocket,
          encodeDocSyncFrame({ kind: "Update", clientSeq: 0, update }),
          now,
        );
      };
    };
    return {
      doc,
      core,
      storage,
      connect,
      told,
      statements,
      fragment,
      edit,
      blocks,
      changes,
      versions,
      versionBytes,
      job,
      projection,
      projectionWith,
    };
  });

describe("projecting a doc from its room", () => {
  it.live(
    "writes the readable copy from the room's Yjs updates and never writes to the room",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const room = yield* makeEditedDoc(team);
          room.edit(() =>
            room.fragment.insert(0, [
              element("heading", "h1", "Kestrel Freight", 1),
              element("paragraph", "p1", "Beta activation is 62%."),
            ]),
          );
          const before = room.storage.readSnapshot();
          room.statements.length = 0;

          assert.strictEqual(yield* room.projection.handle(room.job), "ack");

          assert.deepStrictEqual(yield* room.blocks, [
            { blockId: "h1", kind: "heading1", position: 0, text: "Kestrel Freight" },
            { blockId: "p1", kind: "paragraph", position: 1, text: "Beta activation is 62%." },
          ]);
          assert.deepStrictEqual(
            (yield* room.changes).map((change) => [change.seq, change.kind, change.blocksAdded]),
            [[1, "updated", 2]],
          );
          // The room's bytes are as they were, and it ran only reads.
          assert.deepStrictEqual(room.storage.readSnapshot(), before);
          assert.isTrue(
            room.statements.every((statement) => statement.query.trim().startsWith("select")),
          );

          // An edit, then the same job again: one more change.
          room.edit(() => room.fragment.insert(2, [element("paragraph", "p2", "Next step")]));
          assert.strictEqual(yield* room.projection.handle(room.job), "ack");
          assert.strictEqual((yield* room.blocks).length, 3);
          assert.strictEqual((yield* room.changes).length, 2);
          // Nothing new: no change row.
          assert.strictEqual(yield* room.projection.handle(room.job), "ack");
          assert.strictEqual((yield* room.changes).length, 2);
        }),
      ),
    timeout,
  );

  it.live(
    "keeps a new version at most once per interval, and the latest state within it",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const room = yield* makeEditedDoc(team);
          room.edit(() => room.fragment.insert(0, [element("paragraph", "p1", "One")]));
          assert.strictEqual(yield* room.projection.handle(room.job), "ack");
          const [first] = yield* room.versions;
          if (first === undefined) {
            throw new Error("the first projection kept no version");
          }
          assert.strictEqual(first.versionNumber, 1);
          assert.strictEqual(first.title, "Plan");
          assert.deepStrictEqual(
            yield* room.versionBytes(first.id),
            room.core.readSnapshot()?.update,
          );

          // Sooner than the interval: version 1 is replaced, under a new id, with the end state.
          room.edit(() => room.fragment.insert(1, [element("paragraph", "p2", "Two")]), start + 2);
          assert.strictEqual(yield* room.projection.handle(room.job), "ack");
          assert.strictEqual((yield* room.changes).length, 2);
          const [replaced, ...others] = yield* room.versions;
          if (replaced === undefined) {
            throw new Error("version 1 was not replaced");
          }
          assert.deepStrictEqual(others, []);
          assert.strictEqual(replaced.versionNumber, 1);
          assert.notStrictEqual(replaced.id, first.id);
          assert.deepStrictEqual(
            yield* room.versionBytes(replaced.id),
            room.core.readSnapshot()?.update,
          );

          room.edit(
            () => room.fragment.insert(2, [element("paragraph", "p3", "Three")]),
            start + 2 + docVersionMinIntervalMs,
          );
          assert.strictEqual(yield* room.projection.handle(room.job), "ack");
          assert.deepStrictEqual(
            (yield* room.versions).map((version) => version.versionNumber),
            [2, 1],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "keeps a version for a formatting-only edit, with no change row",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const room = yield* makeEditedDoc(team);
          const paragraph = element("paragraph", "p1", "Launch plan");
          room.edit(() => room.fragment.insert(0, [paragraph]));
          assert.strictEqual(yield* room.projection.handle(room.job), "ack");
          const blocksBefore = yield* room.blocks;

          // "plan" made bold: every block reads as before.
          room.edit(
            () => {
              const text = paragraph.get(0);
              if (!(text instanceof Y.XmlText)) {
                throw new Error("the paragraph lost its text");
              }
              text.format(7, 4, { bold: true });
            },
            start + 2 + docVersionMinIntervalMs,
          );
          assert.strictEqual(yield* room.projection.handle(room.job), "ack");

          assert.deepStrictEqual(yield* room.blocks, blocksBefore);
          assert.strictEqual((yield* room.changes).length, 1);
          const [newest] = yield* room.versions;
          assert.deepStrictEqual(
            (yield* room.versions).map((version) => version.versionNumber),
            [2, 1],
          );
          const bytes = yield* room.versionBytes(newest?.id ?? "");
          assert.deepStrictEqual(bytes, room.core.readSnapshot()?.update);
          const check = new Y.Doc();
          Y.applyUpdate(check, bytes);
          const kept = check.getXmlFragment(docYjsFragmentName).get(0);
          const keptText = kept instanceof Y.XmlElement ? kept.get(0) : undefined;
          if (!(keptText instanceof Y.XmlText)) {
            throw new Error("the kept version lost its text");
          }
          // `toDelta` is typed `any`.
          const delta: unknown = keptText.toDelta();
          assert.deepStrictEqual(delta, [
            { insert: "Launch " },
            { insert: "plan", attributes: { bold: true } },
          ]);
          check.destroy();
        }),
      ),
    timeout,
  );

  it.live(
    "leaves Postgres untouched for a newer format, another doc's snapshot, or no room",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const room = yield* makeEditedDoc(team);
          room.edit(() => room.fragment.insert(0, [element("paragraph", "p1", "One")]));
          assert.strictEqual(yield* room.projection.handle(room.job), "ack");

          room.edit(() => room.fragment.insert(1, [element("paragraph", "p2", "Two")]));
          const future = room.projectionWith(() =>
            Effect.sync(() => {
              const snapshot = room.core.readSnapshot();
              return snapshot === null ? null : { ...snapshot, formatVersion: 99 };
            }),
          );
          assert.strictEqual(yield* future.handle(room.job), "ack");

          const crossed = room.projectionWith(() =>
            Effect.sync(() => {
              const snapshot = room.core.readSnapshot();
              return snapshot === null
                ? null
                : { ...snapshot, workspaceId: "33333333-3333-4333-8333-333333333333" };
            }),
          );
          assert.strictEqual(yield* crossed.handle(room.job), "ack");

          const empty = room.projectionWith(() => Effect.succeed(null));
          assert.strictEqual(yield* empty.handle(room.job), "ack");

          assert.deepStrictEqual(
            (yield* room.blocks).map((block) => block.blockId),
            ["p1"],
          );
          assert.strictEqual((yield* room.changes).length, 1);
        }),
      ),
    timeout,
  );

  it.live(
    "skips content the doc format cannot read, keeping the copy and the room as they are",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const room = yield* makeEditedDoc(team);
          room.edit(() => room.fragment.insert(0, [element("paragraph", "p1", "Kept")]));
          assert.strictEqual(yield* room.projection.handle(room.job), "ack");

          // A readable paragraph rides along: were the unknown node skipped
          // rather than refused, it would reach Postgres.
          room.edit(() =>
            room.fragment.insert(1, [
              element("mysteryNode", "m1", "Unknown"),
              element("paragraph", "p2", "Never projected"),
            ]),
          );
          const before = room.storage.readSnapshot();
          assert.strictEqual(yield* room.projection.handle(room.job), "ack");

          assert.deepStrictEqual(
            (yield* room.blocks).map((block) => block.text),
            ["Kept"],
          );
          assert.strictEqual((yield* room.changes).length, 1);
          assert.deepStrictEqual(room.storage.readSnapshot(), before);
          // The unknown content is still in the room.
          const check = new Y.Doc();
          Y.applyUpdate(check, room.storage.readSnapshot());
          assert.strictEqual(check.getXmlFragment(docYjsFragmentName).length, 3);
          check.destroy();
        }),
      ),
    timeout,
  );

  it.live(
    "retries when the room cannot be reached",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const room = yield* makeEditedDoc(team);
          const unreachable = room.projectionWith(() => Effect.fail("unreachable"));
          assert.strictEqual(yield* unreachable.handle(room.job), "retry");
        }),
      ),
    timeout,
  );
});

describe("a batch of projection jobs", () => {
  it.effect("runs each doc once, and acknowledges repeats and bodies that are no job", () =>
    Effect.gen(function* () {
      const outcomes: Array<string> = [];
      const message = (body: unknown, name: string): QueueJobMessage => ({
        body,
        ack: () => void outcomes.push(`${name}:ack`),
        retry: () => void outcomes.push(`${name}:retry`),
      });
      const a = { kind: "project", workspaceId: "w1", docId: "d1" };
      const b = { kind: "project", workspaceId: "w1", docId: "d2" };
      const wipe = { kind: "delete", docId: "d1" };
      const projected: Array<string> = [];
      yield* runDocProjectionBatch(
        [
          message(a, "a1"),
          message(a, "a2"),
          message(b, "b1"),
          message(wipe, "w1"),
          message(wipe, "w2"),
          message({ text: "no" }, "junk"),
        ],
        (job): Effect.Effect<DocProjectionOutcome> =>
          Effect.sync(() => {
            projected.push(`${job.kind}:${job.docId}`);
            return job.docId === "d2" ? "retry" : "ack";
          }),
      );
      assert.deepStrictEqual(projected.toSorted(), ["delete:d1", "project:d1", "project:d2"]);
      assert.deepStrictEqual(outcomes.toSorted(), [
        "a1:ack",
        "a2:ack",
        "b1:retry",
        "junk:ack",
        "w1:ack",
        "w2:ack",
      ]);
    }),
  );
});

describe("who made a doc's latest edit", () => {
  it.live(
    "records the editor, and an edit by a second person changes it for everyone who has the doc",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const room = yield* makeEditedDoc(team);
          yield* shared(team, team.ada, room.doc.id, user(team.linus), "edit");
          // Nobody edited it yet: no editor, never its owner.
          assert.isNull((yield* detailsOf(team, team.linus, room.doc.id)).editedBy);

          room.edit(() => room.fragment.insert(0, [element("paragraph", "p1", "One")]));
          assert.strictEqual(yield* room.projection.handle(room.job), "ack");
          const ada = { userId: team.ada.user.id, name: team.ada.user.name };
          const everyone = [team.ada.user.id, team.linus.user.id].toSorted();
          assert.deepStrictEqual((yield* detailsOf(team, team.linus, room.doc.id)).editedBy, ada);
          assert.deepStrictEqual(room.told, [{ workspaceId: team.workspaceId, userIds: everyone }]);

          // Ada again: the same editor tells nobody.
          room.edit(() => room.fragment.insert(1, [element("paragraph", "p2", "Two")]), start + 2);
          assert.strictEqual(yield* room.projection.handle(room.job), "ack");
          assert.strictEqual(room.told.length, 1);

          // Linus edits: everyone who has it reads him as the editor.
          const linusEdits = room.connect(team.linus, "Linus");
          linusEdits(
            () => room.fragment.insert(2, [element("paragraph", "p3", "Three")]),
            start + 3,
          );
          assert.strictEqual(room.core.readSnapshot()?.lastEditedBy, team.linus.user.id);
          assert.strictEqual(yield* room.projection.handle(room.job), "ack");
          const linus = { userId: team.linus.user.id, name: team.linus.user.name };
          for (const session of [team.ada, team.linus]) {
            const listed = (yield* listOf(team, session)).docs.find(
              (each) => each.id === room.doc.id,
            );
            assert.deepStrictEqual(listed?.editedBy, linus);
            assert.deepStrictEqual((yield* detailsOf(team, session, room.doc.id)).editedBy, linus);
          }
          assert.deepStrictEqual(room.told, [
            { workspaceId: team.workspaceId, userIds: everyone },
            { workspaceId: team.workspaceId, userIds: everyone },
          ]);
        }),
      ),
    timeout,
  );

  it.live(
    "a snapshot from a room from before editors were recorded leaves the editor as it was",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const room = yield* makeEditedDoc(team);
          room.edit(() => room.fragment.insert(0, [element("paragraph", "p1", "One")]));
          const older = room.projectionWith(() =>
            Effect.sync(() => {
              const snapshot = room.core.readSnapshot();
              if (snapshot === null) {
                return null;
              }
              const { lastEditedBy: _dropped, ...withoutEditor } = snapshot;
              return withoutEditor;
            }),
          );
          assert.strictEqual(yield* older.handle(room.job), "ack");
          assert.isNull((yield* detailsOf(team, team.ada, room.doc.id)).editedBy);
          assert.deepStrictEqual(room.told, []);
        }),
      ),
    timeout,
  );
});

describe("wiping a deleted doc's room", () => {
  it.effect("acknowledges a delete job once the room confirms, and retries while it cannot", () =>
    Effect.gen(function* () {
      const wiped: Array<string> = [];
      let reachable = false;
      const projection = makeDocProjection({
        readSnapshot: () => Effect.succeed(null),
        docDeleted: (docId) =>
          reachable ? Effect.sync(() => void wiped.push(docId)) : Effect.fail("unreachable"),
        run: () => Effect.die("no Postgres for a delete job"),
        docsChanged: () => Effect.die("no DocsChanged for a delete job"),
      });
      const job: DocProjectionJob = { kind: "delete", docId: "d1" };
      assert.strictEqual(yield* projection.handle(job), "retry");
      assert.deepStrictEqual(wiped, []);
      reachable = true;
      assert.strictEqual(yield* projection.handle(job), "ack");
      assert.deepStrictEqual(wiped, ["d1"]);
    }),
  );

  it.effect("leaves a delete job for the queue when the room cannot be told at once", () =>
    Effect.gen(function* () {
      const queued: Array<string> = [];
      const retry = (docId: string) => Effect.sync(() => void queued.push(docId));
      const reached = makeRecordingDocRooms({}, retry);
      yield* reached.docRooms.docDeleted("d1");
      assert.deepStrictEqual(reached.deleted, ["d1"]);
      assert.deepStrictEqual(queued, []);

      const unreachable = makeRecordingDocRooms({ docDeleted: () => Effect.fail("down") }, retry);
      yield* unreachable.docRooms.docDeleted("d2");
      assert.deepStrictEqual(queued, ["d2"]);

      const failing = makeRecordingDocRooms({ docDeleted: () => Effect.fail("down") }, retry);
      const wipe = yield* Effect.flip(failing.docRooms.wipeDeletedDoc("d3"));
      assert.isTrue(Predicate.isTagged(wipe, "WorkspacesUnavailable"));
      assert.deepStrictEqual(queued, ["d2"]);
    }),
  );
});
