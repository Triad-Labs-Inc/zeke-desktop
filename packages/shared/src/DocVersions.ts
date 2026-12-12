import { Schema } from "effect";
import { DocId, docPath } from "./Docs.ts";

/**
 * The wire contracts of a doc's older versions. The server keeps a copy of
 * the doc's Yjs state now and then as the doc's readable copy is projected
 * (`projectDocBlocks` in `packages/db`). Only editors (`edit` role) may
 * list its versions, read one, and open one as a new Private doc of their
 * own: an older version may hold text from before the doc was shared. A
 * version never replaces the live doc.
 */

/** `GET` lists the doc's versions, newest first ({@link DocVersionList}). */
export const docVersionsPath = (workspaceId: string, docId: string) =>
  `${docPath(workspaceId, docId)}/versions`;

/** `GET` reads one version with its Yjs state ({@link DocVersionDetail}). */
export const docVersionPath = (workspaceId: string, docId: string, versionId: string) =>
  `${docVersionsPath(workspaceId, docId)}/${encodeURIComponent(versionId)}`;

/** `POST` with `{}` opens the version as a new Private doc of the caller's own; answers its `Doc`. */
export const docVersionCopyPath = (workspaceId: string, docId: string, versionId: string) =>
  `${docVersionPath(workspaceId, docId, versionId)}/copy`;

export const DocVersionId = Schema.String.check(Schema.isUUID());

export type DocVersionId = typeof DocVersionId.Type;

const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

const summaryFields = {
  id: DocVersionId,
  docId: DocId,
  versionNumber: PositiveInt,
  /** The doc's title when the version was kept. */
  title: Schema.String,
  formatVersion: PositiveInt,
  createdAt: Schema.DateTimeUtcFromString,
};

/** One version in a list, without its Yjs state. */
export const DocVersionSummary = Schema.TaggedStruct("DocVersionSummary", summaryFields);

export type DocVersionSummary = typeof DocVersionSummary.Type;

/** `GET` {@link docVersionsPath}: the doc's versions, newest first. */
export const DocVersionList = Schema.TaggedStruct("DocVersionList", {
  versions: Schema.Array(DocVersionSummary),
});

export type DocVersionList = typeof DocVersionList.Type;

/**
 * `GET` {@link docVersionPath}: one version with its Yjs state, a whole
 * `Y.encodeStateAsUpdate` in base64.
 */
export const DocVersionDetail = Schema.TaggedStruct("DocVersionDetail", {
  ...summaryFields,
  snapshot: Schema.String,
});

export type DocVersionDetail = typeof DocVersionDetail.Type;

/** The version does not exist on this doc: one answer for every case. */
export class DocVersionNotFound extends Schema.TaggedError<
  DocVersionNotFound,
  { readonly brand: unique symbol }
>()("DocVersionNotFound", { message: Schema.String }) {}
