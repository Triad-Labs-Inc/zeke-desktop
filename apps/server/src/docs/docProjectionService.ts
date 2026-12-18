import {
  type Database,
  DatabaseError,
  isDeterministicDatabaseError,
  projectDocBlocks,
} from "@zeke/db";
import { newestDocFormatVersionOf } from "@zeke/shared/docRules";
import { Effect, Result } from "effect";
import { docKindFormatOf } from "./docKindFormats.ts";
import type { DocRoomSnapshot } from "./docRoomCore.ts";
import type { DocProjectionJob } from "./docProjectionJobs.ts";
import type { DocProjectionOutcome } from "./docProjectionQueue.ts";

/**
 * The doc projection queue's consumer: brings one doc's readable copy in
 * Postgres (`doc_blocks`, `doc_changes`) up to date with its room's
 * editing copy.
 *
 * It only reads the room (`readSnapshot`) and reads the Yjs update into a
 * local `Y.Doc` of its own: the room's bytes are never written back, so
 * content the doc format cannot read stays in the room as it was, and
 * only the readable copy stays behind. The reader is the doc's kind's
 * (`docKindFormats.ts`); a kind with no reader yet projects no blocks but
 * still keeps its versions. A snapshot for another doc or kind, a newer
 * format than this server knows for the kind, or content that does not
 * read is acknowledged with a warning, never retried: it would fail again.
 * A room or a database that could not be reached is retried.
 *
 * A `delete` job wipes a deleted doc's room (`docDeleted`): acknowledged
 * once the room confirms, retried while it cannot be reached.
 *
 * It never logs a doc's content or an id.
 */

type ProjectJob = Extract<DocProjectionJob, { readonly kind: "project" }>;

export const makeDocProjection = (deps: {
  readonly readSnapshot: (docId: string) => Effect.Effect<DocRoomSnapshot | null, unknown>;
  /** Wipes a deleted doc's room; fails while the room cannot be reached. */
  readonly docDeleted: (docId: string) => Effect.Effect<void, unknown>;
  /** Runs a Postgres operation: `runOn(database)` in `Server.ts`. */
  readonly run: <A>(query: Effect.Effect<A, DatabaseError, Database>) => Effect.Effect<A, unknown>;
  /**
   * Tells `userIds`' connections `DocsChanged`; never fails. Told when a
   * projection changed who made a doc's latest edit, so everyone who has
   * it sees "Last edited by" change (not on every edit of one person).
   */
  readonly docsChanged: (
    workspaceId: string,
    userIds: ReadonlyArray<string>,
  ) => Effect.Effect<void>;
}) => {
  const wipe = (docId: string): Effect.Effect<DocProjectionOutcome> =>
    deps.docDeleted(docId).pipe(
      Effect.as<DocProjectionOutcome>("ack"),
      Effect.catchCause(() =>
        Effect.logWarning("A deleted doc's room could not be wiped; it will retry.").pipe(
          Effect.as<DocProjectionOutcome>("retry"),
        ),
      ),
    );

  const project = (job: ProjectJob): Effect.Effect<DocProjectionOutcome> =>
    Effect.gen(function* () {
      const read = yield* Effect.result(deps.readSnapshot(job.docId));
      if (Result.isFailure(read)) {
        yield* Effect.logWarning("A doc projection could not read its room; it will retry.");
        return "retry";
      }
      const snapshot = read.success;
      if (snapshot === null) {
        return "ack";
      }
      if (snapshot.workspaceId !== job.workspaceId || snapshot.docId !== job.docId) {
        yield* Effect.logWarning("A doc projection found another doc in its room; skipped.");
        return "ack";
      }
      const kind = snapshot.kind ?? "doc";
      if (snapshot.formatVersion > newestDocFormatVersionOf(kind)) {
        yield* Effect.logWarning("A doc projection met a newer doc format; skipped.");
        return "ack";
      }
      const reader = docKindFormatOf(kind).readBlocks;
      const blocks = reader === undefined ? null : reader(snapshot.update);
      if (reader !== undefined && blocks === null) {
        yield* Effect.logWarning("A doc projection could not read the doc's content; skipped.");
        return "ack";
      }
      const projected = yield* Effect.result(
        deps.run(
          projectDocBlocks({
            workspaceId: snapshot.workspaceId,
            docId: snapshot.docId,
            formatVersion: snapshot.formatVersion,
            kind,
            blocks,
            editedAt: new Date(snapshot.updatedAt),
            editedByUserId: snapshot.lastEditedBy,
            // Keeps a version of the doc when one is due.
            snapshot: snapshot.update,
          }),
        ),
      );
      if (Result.isFailure(projected)) {
        const error = projected.failure;
        if (error instanceof DatabaseError && isDeterministicDatabaseError(error)) {
          yield* Effect.logWarning("Postgres refused a doc projection; skipped.");
          return "ack";
        }
        yield* Effect.logWarning("A doc projection could not reach Postgres; it will retry.");
        return "retry";
      }
      const result = projected.success;
      if (
        (result.kind === "updated" || result.kind === "unchanged") &&
        result.editorChangedFor.length > 0
      ) {
        yield* deps.docsChanged(snapshot.workspaceId, result.editorChangedFor);
      }
      switch (result.kind) {
        case "shrink_blocked":
          yield* Effect.logWarning("The shrink guard kept a doc's readable copy.");
          break;
        case "wrong_kind":
          yield* Effect.logWarning("A doc projection found a room of another kind; skipped.");
          break;
        case "unsupported_format":
          yield* Effect.logWarning(
            "A doc projection met a format this server does not know; skipped.",
          );
          break;
        case "stale":
          // A newer snapshot was already projected; this one is done.
          break;
        default:
          break;
      }
      return "ack";
    });

  return {
    handle: (job: DocProjectionJob): Effect.Effect<DocProjectionOutcome> =>
      job.kind === "delete" ? wipe(job.docId) : project(job),
  };
};
