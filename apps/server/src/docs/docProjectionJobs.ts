import { Schema } from "effect";

/**
 * The doc projection queue's jobs (`docProjectionQueue.ts`): ids only,
 * never a doc's text. The consumer (`docProjectionService.ts`) reads the
 * doc from its room again, so a job sent twice, late, or after more edits
 * projects the doc as it is when the job runs.
 *
 * - `project`: bring the doc's readable copy up to date (a doc room sends it).
 * - `delete`: wipe the room of a deleted doc whose room a delete could not
 *   reach at once (`tellDocRooms.ts`); retried until the room confirms.
 */
export const DocProjectionJob = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("project"),
    workspaceId: Schema.String,
    docId: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("delete"),
    docId: Schema.String,
  }),
]);

export type DocProjectionJob = typeof DocProjectionJob.Type;

export const decodeDocProjectionJob = Schema.decodeUnknownOption(DocProjectionJob);

/**
 * The key a doc's jobs of one kind share in a batch: one projection reads
 * the doc as it is now, and one wipe empties its room, which covers every
 * job of that kind for it.
 */
export const docProjectionRepeatKey = (job: DocProjectionJob): string =>
  job.kind === "project" ? `project/${job.workspaceId}/${job.docId}` : `delete/${job.docId}`;
