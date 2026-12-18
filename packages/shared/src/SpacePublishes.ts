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
