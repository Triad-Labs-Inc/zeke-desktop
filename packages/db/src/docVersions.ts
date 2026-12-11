import { canEditWithDocRole } from "@zeke/shared/docRules";
import { and, desc, eq } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { Database, type DatabaseError, drizzleOf, toDatabaseError } from "./Database.ts";
import { type DocAccess, DocRoleNotAllowed } from "./docs.ts";
import { docVersions } from "./schema.ts";
import { uuidShape } from "./workspaces.ts";

/**
 * The versions kept of a doc, read only by those who may edit it: an
 * older version can hold text removed before the doc was shared, which a
 * viewer or commenter must not see (`DocRoleNotAllowed`).
 * `projectDocBlocks` writes them; nothing here
 * writes, and no operation puts a version back over the live doc: opening
 * one as a new doc creates a new doc (`createDoc`) whose room the server
 * seeds with the version's state.
 */

/** The version does not exist on this doc: an id that is not a uuid, or one of another doc or workspace. */
export class DocVersionNotFound extends Schema.TaggedError<
  DocVersionNotFound,
  { readonly brand: unique symbol }
>()("DocVersionNotFound", {}) {}

/** One kept version, without its state. */
export interface DocVersionSummaryRow {
  readonly id: string;
  readonly docId: string;
  readonly versionNumber: number;
  readonly title: string;
  readonly formatVersion: number;
  readonly byteLength: number;
  readonly createdAt: Date;
}

/** One kept version with its whole Yjs state. */
export interface DocVersionDetailRow extends DocVersionSummaryRow {
  readonly snapshot: Uint8Array;
}

const requireEditRole = (access: DocAccess) =>
  canEditWithDocRole(access.docRole) ? Effect.void : Effect.fail(new DocRoleNotAllowed());

const summaryColumns = {
  id: docVersions.id,
  docId: docVersions.docId,
  versionNumber: docVersions.versionNumber,
  title: docVersions.title,
  formatVersion: docVersions.formatVersion,
  byteLength: docVersions.byteLength,
  createdAt: docVersions.createdAt,
};

/** The versions of the doc `access` names, newest first, without their state; editors only. */
export const listDocVersions = (
  access: DocAccess,
): Effect.Effect<
  ReadonlyArray<DocVersionSummaryRow>,
  DocRoleNotAllowed | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    yield* requireEditRole(access);
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .select(summaryColumns)
      .from(docVersions)
      .where(
        and(eq(docVersions.workspaceId, access.workspaceId), eq(docVersions.docId, access.docId)),
      )
      .orderBy(desc(docVersions.versionNumber))
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("listDocVersions"));

/** One version of the doc `access` names, with its state; {@link DocVersionNotFound} for any other id. */
export const getDocVersion = (
  access: DocAccess,
  versionId: string,
): Effect.Effect<
  DocVersionDetailRow,
  DocVersionNotFound | DocRoleNotAllowed | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    yield* requireEditRole(access);
    if (!uuidShape.test(versionId)) {
      return yield* new DocVersionNotFound();
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({ ...summaryColumns, snapshot: docVersions.snapshot })
      .from(docVersions)
      .where(
        and(
          eq(docVersions.workspaceId, access.workspaceId),
          eq(docVersions.docId, access.docId),
          eq(docVersions.id, versionId),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return yield* new DocVersionNotFound();
    }
    // `pg` answers a `Buffer`; hand out plain bytes.
    return { ...row, snapshot: new Uint8Array(row.snapshot) };
  }).pipe(Effect.withSpan("getDocVersion"));
