import { Effect } from "effect";
import type * as Headers from "effect/http/Headers";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type { DocRoleNow, DocRolesRead } from "@zeke/db";
import type {
  DocCommentMarkRequest,
  DocFormatChange,
  DocRoomSnapshot,
  DocSeedRequest,
} from "../src/docs/docRoomCore.ts";
import type { DocRoomCheck } from "../src/docs/docRoomProtocol.ts";
import { DocRooms, type DocRoomTransport } from "../src/DocRooms.ts";
import { fakeRoomStatus } from "./testRooms.ts";

/**
 * A `DocRooms` for route tests: the real `DocRooms.make` over a transport
 * that records what reaches it. Background work runs inline, so a test
 * sees what a route told the doc rooms as soon as the route has answered.
 */

export interface RecordedDocRooms {
  readonly docRooms: DocRooms["Service"];
  /** The doc and headers of every upgrade forwarded to a doc's room. */
  readonly connects: Array<{ readonly docId: string; readonly headers: Headers.Headers }>;
  readonly checks: Array<{ readonly docId: string; readonly input: DocRoomCheck }>;
  readonly accessChanges: Array<{
    readonly docId: string;
    readonly changes: DocRolesRead<DocRoleNow>;
  }>;
  readonly deleted: Array<string>;
  readonly formatChanges: Array<DocFormatChange>;
  readonly commentMarks: Array<DocCommentMarkRequest>;
  readonly seeds: Array<DocSeedRequest>;
  /** How the next seeds are answered: taken (`true`), refused (`false`), or the room unreachable. */
  readonly seedAnswer: { current: boolean | "unreachable" };
  /** What each doc's room answers `readSnapshot` with: `null` (no copy) when a doc is not here. */
  readonly snapshots: Map<string, DocRoomSnapshot | "unreachable">;
}

export const makeRecordingDocRooms = (
  transport: Partial<DocRoomTransport> = {},
  retryDocDeleted?: (docId: string) => Effect.Effect<void>,
): RecordedDocRooms => {
  const connects: RecordedDocRooms["connects"] = [];
  const checks: RecordedDocRooms["checks"] = [];
  const accessChanges: RecordedDocRooms["accessChanges"] = [];
  const deleted: Array<string> = [];
  const formatChanges: Array<DocFormatChange> = [];
  const commentMarks: Array<DocCommentMarkRequest> = [];
  const seeds: Array<DocSeedRequest> = [];
  const seedAnswer: RecordedDocRooms["seedAnswer"] = { current: true };
  const snapshots: RecordedDocRooms["snapshots"] = new Map();
  const docRooms = DocRooms.make(
    {
      forward: (docId, request) =>
        Effect.sync(() => {
          connects.push({ docId, headers: request.headers });
          return HttpServerResponse.text("doc room", { status: fakeRoomStatus });
        }),
      check: (docId, input) => Effect.sync(() => void checks.push({ docId, input })),
      accessChanged: (docId, changes) =>
        Effect.sync(() => void accessChanges.push({ docId, changes })),
      docDeleted: (docId) => Effect.sync(() => void deleted.push(docId)),
      formatVersionChanged: (change) => Effect.sync(() => formatChanges.push(change) > 0),
      addCommentMark: (input) => Effect.sync(() => commentMarks.push(input) > 0),
      seedSnapshot: (input) =>
        Effect.suspend(() => {
          seeds.push(input);
          const answer = seedAnswer.current;
          return answer === "unreachable" ? Effect.fail("down") : Effect.succeed(answer);
        }),
      readSnapshot: (docId) =>
        Effect.suspend(() => {
          const snapshot = snapshots.get(docId) ?? null;
          return snapshot === "unreachable" ? Effect.fail("down") : Effect.succeed(snapshot);
        }),
      inBackground: (effect) => effect,
      ...transport,
    },
    retryDocDeleted,
  );
  return {
    docRooms,
    connects,
    checks,
    accessChanges,
    deleted,
    formatChanges,
    commentMarks,
    seeds,
    seedAnswer,
    snapshots,
  };
};
