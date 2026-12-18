import { Schema } from "effect";
import { DocKind, DocSeed } from "./Docs.ts";
import { spacePath } from "./Spaces.ts";

/**
 * Publishing a copy of a document into a Space, for any kind (a workbook
 * from Studio now; decks and prose docs reuse it). The server answers the
 * new document (`Doc`) once it is whole: seeded, searchable and in the
 * Space. Until then nothing of it shows in the Space, and a publish that
 * fails leaves nothing behind.
 *
 * `requestId` is made by the client, once per publish the person starts,
 * and sent again unchanged on every retry of it: a retry answers the same
 * document instead of making a second one. It belongs to the person who
 * sent it, in that workspace; sent again for another Space or another
 * kind it is refused, never answered with the first document.
 */

/** `POST` with {@link PublishToSpaceRequest} publishes a document into the Space (editors). */
export const spacePublishPath = (workspaceId: string, spaceId: string) =>
  `${spacePath(workspaceId, spaceId)}/publish`;

/**
 * `POST` to {@link spacePublishPath}: the document's whole state as a seed
 * (`DocSeed`), at most `docMaxEncodedBytes` once decoded; a missing title
 * is an empty one.
 */
export const PublishToSpaceRequest = Schema.Struct({
  requestId: Schema.String.check(Schema.isUUID()),
  kind: DocKind,
  title: Schema.optionalKey(Schema.String),
  seed: DocSeed,
});

export type PublishToSpaceRequest = typeof PublishToSpaceRequest.Type;

/**
 * `POST` an image's raw bytes (`application/octet-stream`, at most
 * `docImageMaxBytes`) to stage it for the publish of `requestId`, before
 * the seed that names it is sent (editors). `slotId` is the client's own
 * uuid for the image in this publish, the same on every retry, so the
 * same slot sent again answers the image already stored; it says nothing
 * of where the image came from. Nobody can read a staged image: it
 * becomes the new document's when the publish finishes, if the seed
 * names it, and is removed otherwise.
 */
export const spacePublishImagePath = (
  workspaceId: string,
  spaceId: string,
  requestId: string,
  slotId: string,
  kind: DocKind,
) =>
  `${spacePublishPath(workspaceId, spaceId)}/${encodeURIComponent(requestId)}/images/${encodeURIComponent(slotId)}?kind=${encodeURIComponent(kind)}`;

/**
 * What staging an image answers: the id the seed names it by, or that the
 * publish already finished (an earlier try's), so nothing was stored and
 * the seed is to be sent as it is to collect the document.
 */
export const SpacePublishImageResult = Schema.Union([
  Schema.TaggedStruct("SpacePublishImageStaged", { imageId: Schema.String }),
  Schema.TaggedStruct("SpacePublishImageFinished", {}),
]);

export type SpacePublishImageResult = typeof SpacePublishImageResult.Type;

/**
 * `DELETE` drops the caller's own unfinished publish of `requestId` in the
 * Space, with every image staged for it, so they stop counting toward the
 * workspace's storage at once: for a client that stops before sending the
 * seed. A finished publish is never touched. Answers 204 either way.
 */
export const spacePublishRequestPath = (workspaceId: string, spaceId: string, requestId: string) =>
  `${spacePublishPath(workspaceId, spaceId)}/${encodeURIComponent(requestId)}`;
