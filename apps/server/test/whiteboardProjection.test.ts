import { assert, describe, it } from "@effect/vitest";
import {
  addWhiteboardItems,
  deleteWhiteboardItems,
  whiteboardItemText,
  whiteboardRootNames,
  writeWhiteboardText,
} from "@zeke/doc-format/whiteboard";
import { SearchResults, workspaceSearchPath } from "@zeke/shared";
import { encodeDocSyncFrame } from "@zeke/shared/docSyncProtocol";
import { Effect, Predicate } from "effect";
import * as Y from "yjs";
import type { DocProjectionJob } from "../src/docs/docProjectionJobs.ts";
import { makeDocProjection } from "../src/docs/docProjectionService.ts";
import { makeDocRoomCore } from "../src/docs/docRoomCore.ts";
import { makeDocRoomStorage } from "../src/docs/docRoomStorage.ts";
import { makeSocket } from "./testDocRoom.ts";
import { makeSql } from "./testDocRoomSql.ts";
import { createDoc, get } from "./testDocRoutes.ts";
import { expectJson, onDatabase, type Team, timeout, withTeam } from "./testRoutes.ts";
import { withAllKinds } from "./testSpaceRoutes.ts";

/**
 * A whiteboard from an edit to a search hit: its room (`docRoomCore.ts`
 * over `node:sqlite`) edited with plain Yjs updates, the projection
 * consumer against the real local Postgres, and the search route.
 */

const start = 1_800_000_000_000;

/** Ada's whiteboard, and its room with Ada connected to edit. */
const boardWithRoom = (team: Team) =>
  Effect.gen(function* () {
    const doc = yield* createDoc(team, team.ada, { title: "Ideas", kind: "whiteboard" });
    const socket = makeSocket();
    const core = makeDocRoomCore({
      storage: makeDocRoomStorage(makeSql().sql),
      sockets: () => [socket],
    });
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
      kind: "whiteboard" as const,
    };
    assert.deepStrictEqual(core.admit(request, start), { kind: "admitted" });
    core.open(socket, request, start);
    const projection = makeDocProjection({
      readSnapshot: () => Effect.sync(() => core.readSnapshot()),
      docDeleted: () => Effect.void,
      run: (query) => onDatabase(team.database, query),
      docsChanged: () => Effect.void,
    });
    const job: DocProjectionJob = { kind: "project", workspaceId: team.workspaceId, docId: doc.id };
    const ydoc = new Y.Doc();
    let now = start;
    /** Sends what `change` does to the board as Ada's app would, then projects it. */
    const edit = (change: (board: Y.Doc) => void) =>
      Effect.gen(function* () {
        const before = Y.encodeStateVector(ydoc);
        change(ydoc);
        const update = Y.encodeStateAsUpdate(ydoc, before);
        now += 1_000;
        core.receive(socket, encodeDocSyncFrame({ kind: "Update", clientSeq: 0, update }), now);
        assert.strictEqual(yield* projection.handle(job), "ack");
      });
    /** The docs Ada finds for `q`, as a client that opens whiteboards. */
    const found = (q: string) =>
      Effect.gen(function* () {
        const path = withAllKinds(workspaceSearchPath(team.workspaceId, { q, tab: "docs" }));
        const { hits } = yield* expectJson(yield* get(team, team.ada, path), 200, SearchResults);
        return hits.flatMap((hit) => (Predicate.isTagged(hit, "SearchDocHit") ? [hit.docId] : []));
      });
    return { docId: doc.id, edit, found };
  });

const sticky = { type: "sticky", box: [0, 0, 160, 160], color: "yellow" } as const;

describe("a whiteboard edited in its room", () => {
  it.live(
    "is found by the words on it now, and no longer once it is cleared",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const { docId, edit, found } = yield* boardWithRoom(team);
          const notes = Array.from({ length: 12 }, (_, index) => `note${index}`);
          yield* edit((board) => {
            addWhiteboardItems(board, [
              ...notes.map((id) => ({ ...sticky, id, text: `Filler ${id}` })),
              { ...sticky, id: "bird", text: "Quarterly kestrel" },
            ]);
          });
          assert.deepStrictEqual(yield* found("kestrel"), [docId]);

          yield* edit((board) => {
            writeWhiteboardText(whiteboardItemText(board, "bird")!, "Quarterly osprey");
          });
          assert.deepStrictEqual(yield* found("kestrel"), []);
          assert.deepStrictEqual(yield* found("osprey"), [docId]);

          yield* edit((board) => {
            deleteWhiteboardItems(board, [...notes, "bird"]);
          });
          assert.deepStrictEqual(yield* found("osprey"), []);
        }),
      ),
    timeout,
  );

  it.live(
    "stays findable when hardly anything on it reads any more",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const { docId, edit, found } = yield* boardWithRoom(team);
          const ids = Array.from({ length: 12 }, (_, index) => `note${index}`);
          yield* edit((board) => {
            addWhiteboardItems(
              board,
              ids.map((id) => ({ ...sticky, id, text: "Quarterly kestrel" })),
            );
          });
          yield* edit((board) => {
            const items = board.getMap<Y.Map<unknown>>(whiteboardRootNames.items);
            for (const id of ids.slice(1)) items.get(id)!.set("text", "a plain string");
            writeWhiteboardText(whiteboardItemText(board, ids[0]!)!, "Something else");
          });
          assert.deepStrictEqual(yield* found("kestrel"), [docId]);
        }),
      ),
    timeout,
  );
});
