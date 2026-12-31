import type { DocAccessRole, DocKind } from "@zeke/shared/docRules";
import { and, count, desc, eq, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import type { AgentWorkspace } from "./agentConnections.ts";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  toDatabaseError,
  type Transaction,
} from "./Database.ts";
import { type DocAccess, NoDocAccess } from "./docs.ts";
import {
  docBlocks,
  docComments,
  docs,
  docVersions,
  spaceFolders,
  spaceMembers,
  spaces,
} from "./schema.ts";
import type { SpaceAccess } from "./spaces.ts";

/**
 * What a connected agent reaches of its person's documents: those in Spaces
 * the person is in. Their own private ones, those shared with them and those
 * with a public link are left out inside each statement, so none is ever
 * read, counted or paged over. `findDocAccess` alone says what the person may
 * open, which is more.
 */

/** A doc of any kind in a Space, with what names its place. */
export interface AgentSpaceDoc {
  readonly id: string;
  readonly kind: DocKind;
  readonly title: string;
  readonly formatVersion: number;
  /** To the millisecond, as {@link listSpaceDocsForAgent} pages by it. */
  readonly editedAt: Date;
  /** The person's in the Space. */
  readonly role: DocAccessRole;
  readonly spaceId: string;
  readonly spaceName: string;
  readonly folder: { readonly id: string; readonly name: string } | null;
}

const editedAtMs = sql<Date>`date_trunc('milliseconds', ${docs.editedAt})`.mapWith(docs.editedAt);

/** The docs of the Spaces the person is in; `is not null` is for the partial index on `space_id`. */
const inTheirSpaces = ({ member }: AgentWorkspace, more: SQL | undefined) =>
  and(
    eq(spaceMembers.workspaceId, member.workspaceId),
    eq(spaceMembers.userId, member.userId),
    eq(docs.workspaceId, member.workspaceId),
    isNotNull(docs.spaceId),
    more,
  );

/** Exported for its plan test. */
export const spaceDocsQuery = (
  db: ReturnType<typeof drizzleOf> | Transaction,
  workspace: AgentWorkspace,
  more: SQL | undefined,
  limit: number,
) =>
  db
    .select({
      id: docs.id,
      kind: docs.kind,
      title: docs.title,
      formatVersion: docs.formatVersion,
      editedAt: editedAtMs,
      role: spaceMembers.role,
      spaceId: spaces.id,
      spaceName: spaces.name,
      folder: { id: spaceFolders.id, name: spaceFolders.name },
    })
    .from(spaceMembers)
    .innerJoin(spaces, eq(spaces.id, spaceMembers.spaceId))
    .innerJoin(docs, eq(docs.spaceId, spaceMembers.spaceId))
    .leftJoin(spaceFolders, eq(spaceFolders.id, docs.spaceFolderId))
    .where(inTheirSpaces(workspace, more))
    .orderBy(desc(editedAtMs), desc(docs.id))
    .limit(limit);

/** The last edited first, in all of the person's Spaces or in `space`. */
export const listSpaceDocsForAgent = (
  workspace: AgentWorkspace,
  page: {
    readonly space?: SpaceAccess | undefined;
    readonly limit: number;
    /** The last one of the page before. */
    readonly after?: Pick<AgentSpaceDoc, "id" | "editedAt"> | undefined;
  },
): Effect.Effect<
  { readonly docs: ReadonlyArray<AgentSpaceDoc>; readonly hasMore: boolean },
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const { space, limit, after } = page;
    const rows = yield* spaceDocsQuery(
      drizzleOf(yield* Database),
      workspace,
      and(
        space === undefined ? undefined : eq(spaceMembers.spaceId, space.spaceId),
        after === undefined
          ? undefined
          : sql`(${editedAtMs}, ${docs.id}) < (${after.editedAt.toISOString()}::timestamptz, ${after.id}::uuid)`,
      ),
      limit + 1,
    ).pipe(Effect.mapError(toDatabaseError));
    return { docs: rows.slice(0, limit), hasMore: rows.length > limit };
  }).pipe(Effect.withSpan("listSpaceDocsForAgent"));

/** The one of `access`, while it is in a Space the person is in. */
export const getSpaceDocForAgent = (
  workspace: AgentWorkspace,
  access: DocAccess,
): Effect.Effect<AgentSpaceDoc, NoDocAccess | DatabaseError, Database> =>
  Effect.gen(function* () {
    const [row] = yield* spaceDocsQuery(
      drizzleOf(yield* Database),
      workspace,
      eq(docs.id, access.docId),
      1,
    ).pipe(Effect.mapError(toDatabaseError));
    return row ?? (yield* new NoDocAccess());
  }).pipe(Effect.withSpan("getSpaceDocForAgent"));

/** How many docs each of the person's Spaces holds, by its id; one that holds none is not there. */
export const countSpaceDocsForAgent = (
  workspace: AgentWorkspace,
): Effect.Effect<ReadonlyMap<string, number>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const rows = yield* drizzleOf(yield* Database)
      .select({ spaceId: spaceMembers.spaceId, docs: count() })
      .from(spaceMembers)
      .innerJoin(docs, eq(docs.spaceId, spaceMembers.spaceId))
      .where(inTheirSpaces(workspace, undefined))
      .groupBy(spaceMembers.spaceId)
      .pipe(Effect.mapError(toDatabaseError));
    return new Map(rows.map((row) => [row.spaceId, row.docs]));
  }).pipe(Effect.withSpan("countSpaceDocsForAgent"));

/**
 * Whether anything of the doc was ever copied from its room. A version tells it where no text
 * does: of a board with only drawings, or a doc someone cleared.
 */
export const hasDocCopy = (access: DocAccess): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [block, version] = yield* Effect.all(
      [docBlocks, docVersions].map((copied) =>
        drizzle
          .select({ id: copied.id })
          .from(copied)
          .where(and(eq(copied.workspaceId, access.workspaceId), eq(copied.docId, access.docId)))
          .limit(1)
          .pipe(Effect.mapError(toDatabaseError)),
      ),
    );
    return block?.[0] !== undefined || version?.[0] !== undefined;
  }).pipe(Effect.withSpan("hasDocCopy"));

/** The ids of the doc's comments nobody resolved, as the marks in its text carry them. */
export const listOpenDocCommentIds = (
  access: DocAccess,
): Effect.Effect<ReadonlyArray<string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const rows = yield* drizzleOf(yield* Database)
      .select({ id: docComments.id })
      .from(docComments)
      .where(
        and(
          eq(docComments.workspaceId, access.workspaceId),
          eq(docComments.docId, access.docId),
          isNull(docComments.resolvedAt),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map(({ id }) => id);
  }).pipe(Effect.withSpan("listOpenDocCommentIds"));
