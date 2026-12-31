import type { DocAccessRole, DocKind } from "@zeke/shared/docRules";
import { and, count, desc, eq, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import type { AgentWorkspace } from "./agentConnections.ts";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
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
  workspaceMembers,
} from "./schema.ts";
import type { SpaceAccess } from "./spaces.ts";
import { activeMember } from "./workspaces.ts";

/**
 * What a connected agent reaches of its person's documents: those in Spaces
 * the person is in, and those in Personal, which are the person's own in no
 * Space. What others shared with them and what has a public link is left out
 * inside each statement, so none is ever read, counted or paged over.
 * `findDocAccess` alone says what the person may open, which is more.
 */

/** A Space, or the Personal of the person whose agent it is. */
export type AgentDocPlace = SpaceAccess | "personal";

/** A doc of any kind an agent reaches, with what names its place. */
export interface AgentSpaceDoc {
  readonly id: string;
  readonly kind: DocKind;
  readonly title: string;
  readonly formatVersion: number;
  /** To the millisecond, as {@link listSpaceDocsForAgent} pages by it. */
  readonly editedAt: Date;
  /** The person's in the Space; `edit` in Personal. */
  readonly role: DocAccessRole;
  /** Both `null` in Personal. */
  readonly spaceId: string | null;
  readonly spaceName: string | null;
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

type Db = ReturnType<typeof drizzleOf> | Transaction;

/** Exported for its plan test. */
export const spaceDocsQuery = (
  db: Db,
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

/** The docs in the person's Personal, while they are a member of the workspace. */
const inTheirPersonal = ({ member }: AgentWorkspace, more: SQL | undefined) =>
  and(
    eq(docs.workspaceId, member.workspaceId),
    eq(docs.ownerId, member.userId),
    isNull(docs.spaceId),
    activeMember,
    more,
  );

const theOwner = and(
  eq(workspaceMembers.workspaceId, docs.workspaceId),
  eq(workspaceMembers.userId, docs.ownerId),
);

/** Exported for its plan test. */
export const personalDocsQuery = (
  db: Db,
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
    })
    .from(docs)
    .innerJoin(workspaceMembers, theOwner)
    .where(inTheirPersonal(workspace, more))
    .orderBy(desc(editedAtMs), desc(docs.id))
    .limit(limit);

type PersonalRow = Effect.Success<ReturnType<typeof personalDocsQuery>>[number];

const inPersonal = (row: PersonalRow): AgentSpaceDoc => ({
  ...row,
  role: "edit",
  spaceId: null,
  spaceName: null,
  folder: null,
});

/** Those `more` leaves of one place, or of all Spaces when `place` is `spaces`. */
const readDocsIn = (
  db: Db,
  workspace: AgentWorkspace,
  place: AgentDocPlace | "spaces",
  more: SQL | undefined,
  limit: number,
): Effect.Effect<ReadonlyArray<AgentSpaceDoc>, DatabaseError> =>
  place === "personal"
    ? personalDocsQuery(db, workspace, more, limit).pipe(
        Effect.map((rows) => rows.map(inPersonal)),
        Effect.mapError(toDatabaseError),
      )
    : spaceDocsQuery(
        db,
        workspace,
        and(place === "spaces" ? undefined : eq(spaceMembers.spaceId, place.spaceId), more),
        limit,
      ).pipe(Effect.mapError(toDatabaseError));

/**
 * The doc `docId`, if the agent reaches it. `spaceId` is where it was a moment ago: it is looked
 * for there first, and in the other place only when it is not there, as it may have been moved.
 */
export const readDocForAgent = (
  db: Db,
  workspace: AgentWorkspace,
  { docId, spaceId }: { readonly docId: string; readonly spaceId: string | null },
): Effect.Effect<AgentSpaceDoc | undefined, DatabaseError> => {
  const readIn = (place: "personal" | "spaces") =>
    readDocsIn(db, workspace, place, eq(docs.id, docId), 1).pipe(Effect.map(([doc]) => doc));
  return readIn(spaceId === null ? "personal" : "spaces").pipe(
    Effect.flatMap((doc) =>
      doc === undefined ? readIn(spaceId === null ? "spaces" : "personal") : Effect.succeed(doc),
    ),
  );
};

/** As both queries order them: the last edited first, then by id. */
const lastEditedFirst = (a: AgentSpaceDoc, b: AgentSpaceDoc) =>
  b.editedAt.getTime() - a.editedAt.getTime() || (a.id < b.id ? 1 : -1);

/** The last edited first, in Personal and all of the person's Spaces or in `place`. */
export const listSpaceDocsForAgent = (
  workspace: AgentWorkspace,
  page: {
    readonly place?: AgentDocPlace | undefined;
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
    const { place, limit, after } = page;
    const drizzle = drizzleOf(yield* Database);
    const more =
      after === undefined
        ? undefined
        : sql`(${editedAtMs}, ${docs.id}) < (${after.editedAt.toISOString()}::timestamptz, ${after.id}::uuid)`;
    const read = (db: Db, from: AgentDocPlace | "spaces") =>
      readDocsIn(db, workspace, from, more, limit + 1);
    const rows =
      place === undefined
        ? // Two queries, as one over both could use the index of neither; in one snapshot, so a
          // doc that is being moved is in one of them.
          yield* inTransaction(
            drizzle,
            (tx) =>
              Effect.gen(function* () {
                const inSpaces = yield* read(tx, "spaces");
                return [...inSpaces, ...(yield* read(tx, "personal"))].toSorted(lastEditedFirst);
              }),
            { isolationLevel: "repeatable read", accessMode: "read only" },
          )
        : yield* read(drizzle, place);
    return { docs: rows.slice(0, limit), hasMore: rows.length > limit };
  }).pipe(Effect.withSpan("listSpaceDocsForAgent"));

/** The one of `access`, while it is in Personal or in a Space the person is in. */
export const getSpaceDocForAgent = (
  workspace: AgentWorkspace,
  access: DocAccess,
): Effect.Effect<AgentSpaceDoc, NoDocAccess | DatabaseError, Database> =>
  Effect.gen(function* () {
    const doc = yield* readDocForAgent(drizzleOf(yield* Database), workspace, access);
    return doc ?? (yield* new NoDocAccess());
  }).pipe(Effect.withSpan("getSpaceDocForAgent"));

/** How many docs each of the person's Spaces holds, by its id, and Personal; one with none is not in `spaces`. */
export const countSpaceDocsForAgent = (
  workspace: AgentWorkspace,
): Effect.Effect<
  { readonly spaces: ReadonlyMap<string, number>; readonly personal: number },
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({ spaceId: spaceMembers.spaceId, docs: count() })
      .from(spaceMembers)
      .innerJoin(docs, eq(docs.spaceId, spaceMembers.spaceId))
      .where(inTheirSpaces(workspace, undefined))
      .groupBy(spaceMembers.spaceId)
      .pipe(Effect.mapError(toDatabaseError));
    const [own] = yield* drizzle
      .select({ docs: count() })
      .from(docs)
      .innerJoin(workspaceMembers, theOwner)
      .where(inTheirPersonal(workspace, undefined))
      .pipe(Effect.mapError(toDatabaseError));
    return {
      spaces: new Map(rows.map((row) => [row.spaceId, row.docs])),
      personal: own?.docs ?? 0,
    };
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
