import { assert, describe, it } from "@effect/vitest";
import {
  findDocAccess,
  getDocVersion,
  findWorkspaceMember,
  listDocBlocks,
  listDocChanges,
  listDocVersions,
} from "@zeke/db";
import { applyWorkbookPatchOpsToYDoc, workbookFromYjsUpdate } from "@zeke/doc-format/workbook";
import type { DocKind } from "@zeke/shared/docRules";
import type { StudioSheetPatchOp } from "@zeke/shared/studioSheets";
import { encodeDocSyncFrame } from "@zeke/shared/docSyncProtocol";
import { Effect } from "effect";
import * as Y from "yjs";
import type { DocProjectionJob } from "../src/docs/docProjectionJobs.ts";
import { makeDocProjection } from "../src/docs/docProjectionService.ts";
import { makeDocRoomCore } from "../src/docs/docRoomCore.ts";
import { makeDocRoomStorage } from "../src/docs/docRoomStorage.ts";
import { makeSocket } from "./testDocRoom.ts";
import { createDoc } from "./testDocRoutes.ts";
import { makeSql } from "./testDocRoomSql.ts";
import { onDatabase, type Team, timeout, withTeam } from "./testRoutes.ts";

/**
 * The doc projection consumer for a workbook: its room (`docRoomCore.ts`
 * over `node:sqlite`) edited with plain Yjs updates in the workbook layout
 * (`workbookYjsLayout.ts` in `@zeke/doc-format`), its snapshot, and the consumer
 * against the real local Postgres.
 */

const start = 1_800_000_000_000;

/** Ada's workbook, and a room for it that holds `roomKind`, with Ada connected to edit. */
const workbookWithRoom = (team: Team, roomKind: DocKind) =>
  Effect.gen(function* () {
    const doc = yield* createDoc(team, team.ada, { title: "Budget", kind: "sheets" });
    const storage = makeDocRoomStorage(makeSql().sql);
    const socket = makeSocket();
    const core = makeDocRoomCore({ storage, sockets: () => [socket] });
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
      kind: roomKind,
    };
    assert.deepStrictEqual(core.admit(request, start), { kind: "admitted" });
    core.open(socket, request, start);
    const ydoc = new Y.Doc();
    const setCell = (key: string, value: string, now: number) => {
      const before = Y.encodeStateVector(ydoc);
      const ops: ReadonlyArray<StudioSheetPatchOp> =
        ydoc.getArray("sheetOrder").length === 0
          ? [{ op: "add_sheet", sheetId: "sheet-1", name: "Budget" }]
          : [];
      const applied = applyWorkbookPatchOpsToYDoc(ydoc, [
        ...ops,
        { op: "set_cell", sheetId: "sheet-1", cell: key, input: value },
      ]);
      assert.isTrue(applied.ok);
      const update = Y.encodeStateAsUpdate(ydoc, before);
      core.receive(socket, encodeDocSyncFrame({ kind: "Update", clientSeq: 0, update }), now);
    };
    const projection = makeDocProjection({
      readSnapshot: () => Effect.sync(() => core.readSnapshot()),
      docDeleted: () => Effect.void,
      run: (query) => onDatabase(team.database, query),
      docsChanged: () => Effect.void,
    });
    const job: DocProjectionJob = { kind: "project", workspaceId: team.workspaceId, docId: doc.id };
    const accessOf = Effect.flatMap(
      findWorkspaceMember({ workspaceId: team.workspaceId, userId: team.ada.user.id }),
      (member) => findDocAccess(member, doc.id),
    );
    const readable = onDatabase(
      team.database,
      Effect.gen(function* () {
        const access = yield* accessOf;
        return {
          blocks: (yield* listDocBlocks(access)).map(({ blockId, kind, text }) => ({
            blockId,
            kind,
            text,
          })),
          changes: (yield* listDocChanges(access)).length,
          versions: (yield* listDocVersions(access)).length,
        };
      }),
    );
    /** The workbook each kept version holds, newest first. */
    const versionWorkbooks = onDatabase(
      team.database,
      Effect.gen(function* () {
        const access = yield* accessOf;
        const versions = yield* listDocVersions(access);
        const workbooks = [];
        for (const version of versions) {
          const found = yield* getDocVersion(access, version.id);
          workbooks.push(workbookFromYjsUpdate(found.snapshot).sheets[0]?.cells);
        }
        return workbooks;
      }),
    );
    return { core, setCell, projection, job, readable, versionWorkbooks };
  });

describe("projecting a workbook", () => {
  it.live(
    "reads its cell text into blocks and keeps a version of each edit, acknowledging every job once",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const room = yield* workbookWithRoom(team, "sheets");
          room.setCell("A1", "Revenue", start + 1);
          assert.strictEqual(yield* room.projection.handle(room.job), "ack");
          const first = { blockId: "sheet-1", kind: "table", text: "Budget\nRevenue" };
          assert.deepStrictEqual(yield* room.readable, {
            blocks: [first],
            changes: 1,
            versions: 1,
          });
          // The same job again is done at once: nothing new to keep.
          assert.strictEqual(yield* room.projection.handle(room.job), "ack");
          assert.deepStrictEqual(yield* room.readable, {
            blocks: [first],
            changes: 1,
            versions: 1,
          });
          // A later edit, past the versions' interval, keeps one more.
          room.setCell("A2", "Costs", start + 120_000);
          assert.strictEqual(yield* room.projection.handle(room.job), "ack");
          assert.deepStrictEqual(yield* room.readable, {
            blocks: [{ ...first, text: "Budget\nRevenue\nCosts" }],
            changes: 2,
            versions: 2,
          });
          assert.deepStrictEqual(yield* room.versionWorkbooks, [
            { A1: { input: "Revenue" }, A2: { input: "Costs" } },
            { A1: { input: "Revenue" } },
          ]);
        }),
      ),
    timeout,
  );

  it.live(
    "skips a room that holds another kind than the doc's, writing nothing",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const room = yield* workbookWithRoom(team, "doc");
          room.setCell("A1", "Revenue", start + 1);
          assert.strictEqual(yield* room.projection.handle(room.job), "ack");
          assert.deepStrictEqual(yield* room.readable, { blocks: [], changes: 0, versions: 0 });
        }),
      ),
    timeout,
  );
});
