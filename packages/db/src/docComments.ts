import {
  canCommentWithDocRole,
  docCommentMaxMentions,
  docCommentTargetProblem,
  docMaxCommentsPerDoc,
  normalizeDocCommentBody,
  normalizeDocCommentQuote,
} from "@zeke/shared/docRules";
import { and, asc, count, eq, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import { grantedRankOf, readAudience, roleFor } from "./docReads.ts";
import { type DocAccess, DocRoleNotAllowed, docVanished, lockDoc, NoDocAccess } from "./docs.ts";
import { docCommentReplies, docComments, docs, users, workspaceMembers } from "./schema.ts";
import { activeMember, type NotAWorkspaceMember, uuidShape } from "./workspaces.ts";

/**
 * A doc's comments and their replies. Only people with `comment` or `edit`
 * on the doc see them: every operation takes the doc's `DocAccess` and
 * refuses a viewer with `DocRoleNotAllowed`, before it reads a row. Every
 * row and query is scoped by the doc's workspace and the doc.
 *
 * The comment's text, author and replies live here only. The doc's Yjs
 * copy, which every reader syncs (viewers too), holds just an opaque mark
 * with the comment's id, which the server asks the doc's room to add. A
 * viewer never gets a comment's text, author, count or UI, and no comment
 * notice; the app hides the marks from them.
 *
 * Each write locks the doc (`lockDoc`, in the lock order at the top of
 * `docs.ts`) and reads the actor's role again under that lock, so someone
 * who just lost `comment` cannot still write. It answers who to tell
 * (`notifyUserIds`): the people with `comment` or `edit` now, never a
 * viewer, who must not learn the doc has comments. A new comment or reply
 * also answers whose Inbox it reached (`inboxUserIds`, as
 * `inboxDocComments.ts` decides it), a part of those.
 */

/** The comment does not exist on this doc: an id that is not a uuid, or one of another doc or workspace. */
export class DocCommentNotFound extends Schema.TaggedError<
  DocCommentNotFound,
  { readonly brand: unique symbol }
>()("DocCommentNotFound", {}) {}

/** The body is empty or too long once trimmed, or holds a character Postgres cannot store. */
export class DocCommentBodyNotValid extends Schema.TaggedError<
  DocCommentBodyNotValid,
  { readonly brand: unique symbol }
>()("DocCommentBodyNotValid", {}) {}

/** The quote is too long once trimmed, or holds a character Postgres cannot store. */
export class DocCommentQuoteNotValid extends Schema.TaggedError<
  DocCommentQuoteNotValid,
  { readonly brand: unique symbol }
>()("DocCommentQuoteNotValid", {}) {}

/**
 * The comment's block is not a block id (`docBlockIdPattern`), or the
 * comment both marks text and stands on a block (`docCommentTargetProblem`).
 */
export class DocCommentTargetNotValid extends Schema.TaggedError<
  DocCommentTargetNotValid,
  { readonly brand: unique symbol }
>()("DocCommentTargetNotValid", {}) {}

/** The doc already has `docMaxCommentsPerDoc` comments. */
export class DocCommentLimitReached extends Schema.TaggedError<
  DocCommentLimitReached,
  { readonly brand: unique symbol }
>()("DocCommentLimitReached", {}) {}

/** One reply as the doc's commenters see it. */
export interface DocCommentReplyRow {
  readonly id: string;
  readonly commentId: string;
  readonly authorId: string;
  readonly authorName: string;
  readonly authorImage: string | null;
  readonly body: string;
  readonly mentionedUserIds: ReadonlyArray<string>;
  readonly createdAt: Date;
}

/** One comment with its replies, oldest first. */
export interface DocCommentRow {
  readonly id: string;
  readonly docId: string;
  readonly authorId: string;
  readonly authorName: string;
  readonly authorImage: string | null;
  readonly quote: string;
  readonly body: string;
  readonly mentionedUserIds: ReadonlyArray<string>;
  /** The block (an image) the comment stands on as a whole; `null` for text or the doc. */
  readonly targetBlockId: string | null;
  readonly resolvedAt: Date | null;
  readonly resolvedByUserId: string | null;
  readonly resolvedByName: string | null;
  readonly createdAt: Date;
  readonly replies: ReadonlyArray<DocCommentReplyRow>;
}

/** A comment write's result, and the people to tell (`comment` or `edit` now; never a viewer). */
export interface DocCommentWritten {
  readonly comment: DocCommentRow;
  readonly notifyUserIds: ReadonlyArray<string>;
}

/** A new comment's result: the people to tell, and those whose Inbox it reached. */
export interface DocCommentCreated extends DocCommentWritten {
  /**
   * Who now has an Inbox item of it: the doc's owner and the people it
   * mentions, among `notifyUserIds`, never its author.
   */
  readonly inboxUserIds: ReadonlyArray<string>;
}

/** A reply's result, and the people to tell, as {@link DocCommentWritten}. */
export interface DocCommentReplied {
  readonly reply: DocCommentReplyRow;
  readonly notifyUserIds: ReadonlyArray<string>;
  /**
   * Who now has an Inbox item of it: the doc's owner, the comment's
   * author, its earlier repliers and the people the reply mentions, among
   * `notifyUserIds`, never the replier.
   */
  readonly inboxUserIds: ReadonlyArray<string>;
}

/** The people of `candidates` among `audience`, never `actorId`, each once, sorted. */
const inboxRecipients = (
  audience: ReadonlyArray<string>,
  actorId: string,
  candidates: ReadonlyArray<string>,
) => {
  const wanted = new Set(candidates);
  wanted.delete(actorId);
  return audience.filter((userId) => wanted.has(userId)).toSorted();
};

type Db = ReturnType<typeof drizzleOf> | Transaction;

const resolvers = alias(users, "resolvers");

/**
 * The `created_at` of a new comment or reply on the doc `access` names,
 * taken under the doc's lock: the clock now (`clock_timestamp()`, not the
 * transaction's start, which can be before a wait on the lock), and always
 * after every comment and reply already on the doc. So their times follow
 * the lock's order, and a mark-read that saw none of this one's
 * transaction (`markDocCommentInboxItemRead` stores the newest time it
 * saw) leaves it unread.
 */
const nextDocEventAt = (access: DocAccess) => sql`greatest(
  clock_timestamp(),
  (select max(${docComments.createdAt}) from ${docComments}
    where ${docComments.workspaceId} = ${access.workspaceId}::uuid
      and ${docComments.docId} = ${access.docId}::uuid) + interval '1 microsecond',
  (select max(${docCommentReplies.createdAt}) from ${docCommentReplies}
    where ${docCommentReplies.workspaceId} = ${access.workspaceId}::uuid
      and ${docCommentReplies.docId} = ${access.docId}::uuid) + interval '1 microsecond'
)`;

const refuseViewer = (access: DocAccess) =>
  canCommentWithDocRole(access.docRole) ? Effect.void : Effect.fail(new DocRoleNotAllowed());

/**
 * The doc's comments (all of them, or the one `commentId` names) with
 * their replies, in two queries scoped by the doc's workspace and the doc.
 */
const readComments = (db: Db, access: DocAccess, commentId?: string) =>
  Effect.gen(function* () {
    const commentScope = and(
      eq(docComments.workspaceId, access.workspaceId),
      eq(docComments.docId, access.docId),
      commentId === undefined ? undefined : eq(docComments.id, commentId),
    );
    const comments = yield* db
      .select({
        id: docComments.id,
        docId: docComments.docId,
        authorId: docComments.authorId,
        authorName: users.name,
        authorImage: users.image,
        quote: docComments.quote,
        body: docComments.body,
        mentionedUserIds: docComments.mentionedUserIds,
        targetBlockId: docComments.targetBlockId,
        resolvedAt: docComments.resolvedAt,
        resolvedByUserId: docComments.resolvedByUserId,
        resolvedByName: resolvers.name,
        createdAt: docComments.createdAt,
      })
      .from(docComments)
      .innerJoin(users, eq(users.id, docComments.authorId))
      .leftJoin(resolvers, eq(resolvers.id, docComments.resolvedByUserId))
      .where(commentScope)
      .orderBy(asc(docComments.createdAt), asc(docComments.id))
      .pipe(Effect.mapError(toDatabaseError));
    if (comments.length === 0) {
      return [];
    }
    const replies = yield* readReplies(db, access, commentId);
    const repliesOf = Map.groupBy(replies, (reply) => reply.commentId);
    return comments.map((comment): DocCommentRow => ({
      ...comment,
      replies: repliesOf.get(comment.id) ?? [],
    }));
  });

const readReplies = (db: Db, access: DocAccess, commentId?: string, replyId?: string) =>
  db
    .select({
      id: docCommentReplies.id,
      commentId: docCommentReplies.commentId,
      authorId: docCommentReplies.authorId,
      authorName: users.name,
      authorImage: users.image,
      body: docCommentReplies.body,
      mentionedUserIds: docCommentReplies.mentionedUserIds,
      createdAt: docCommentReplies.createdAt,
    })
    .from(docCommentReplies)
    .innerJoin(users, eq(users.id, docCommentReplies.authorId))
    .where(
      and(
        eq(docCommentReplies.workspaceId, access.workspaceId),
        eq(docCommentReplies.docId, access.docId),
        commentId === undefined ? undefined : eq(docCommentReplies.commentId, commentId),
        replyId === undefined ? undefined : eq(docCommentReplies.id, replyId),
      ),
    )
    .orderBy(asc(docCommentReplies.createdAt), asc(docCommentReplies.id))
    .pipe(Effect.mapError(toDatabaseError));

/**
 * The people who have `comment` or `edit` on the doc now: its owner, and
 * those whose own or channel entries give them at least `comment`. Only
 * active members. Never a viewer: they must not learn of comments.
 */
export const findDocCommentAudienceUserIds = (db: Db, access: DocAccess) =>
  Effect.gen(function* () {
    const audience = yield* readAudience(db, access.workspaceId, access.docId);
    if (audience.length === 0) {
      return [];
    }
    const rows = yield* db
      .select({
        userId: workspaceMembers.userId,
        ownerId: docs.ownerId,
        grantedRank: grantedRankOf(access.workspaceId, workspaceMembers.userId),
      })
      .from(workspaceMembers)
      .innerJoin(
        docs,
        and(eq(docs.workspaceId, workspaceMembers.workspaceId), eq(docs.id, access.docId)),
      )
      .where(
        and(
          eq(workspaceMembers.workspaceId, access.workspaceId),
          inArray(workspaceMembers.userId, [...audience]),
          activeMember,
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return rows
      .filter((row) => {
        const role = roleFor(row.ownerId, row.userId, row.grantedRank);
        return role !== null && canCommentWithDocRole(role);
      })
      .map((row) => row.userId)
      .toSorted();
  });

/**
 * The mentioned ids that name an active member of the workspace, each
 * once, in the order given, at most `docCommentMaxMentions`.
 */
const keepMembers = (db: Db, workspaceId: string, userIds: ReadonlyArray<string> | undefined) =>
  Effect.gen(function* () {
    const unique = [...new Set(userIds ?? [])].slice(0, docCommentMaxMentions);
    if (unique.length === 0) {
      return [];
    }
    const rows = yield* db
      .select({ userId: workspaceMembers.userId })
      .from(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, workspaceId),
          inArray(workspaceMembers.userId, unique),
          activeMember,
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    const members = new Set(rows.map((row) => row.userId));
    return unique.filter((userId) => members.has(userId));
  });

/**
 * Locks the doc and reads the actor's role again under the lock; refuses
 * anyone who no longer has `comment` or `edit`. Answers the actor's access
 * and the doc's owner.
 */
const lockDocForComment = (tx: Transaction, access: DocAccess) =>
  Effect.gen(function* () {
    const locked = yield* lockDoc(tx, access.workspaceId, access.userId, access.docId);
    if (locked.doc.kind !== "access") {
      return yield* new NoDocAccess();
    }
    yield* refuseViewer(locked.doc.access);
    return { actor: locked.doc.access, ownerId: locked.doc.doc.ownerId };
  });

/**
 * Checks that the comment `commentId` names is on the doc `access` names,
 * and answers its author.
 */
const requireComment = (tx: Transaction, access: DocAccess, commentId: string) =>
  Effect.gen(function* () {
    const [found] = yield* tx
      .select({ id: docComments.id, authorId: docComments.authorId })
      .from(docComments)
      .where(
        and(
          eq(docComments.workspaceId, access.workspaceId),
          eq(docComments.docId, access.docId),
          eq(docComments.id, commentId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (found === undefined) {
      return yield* new DocCommentNotFound();
    }
    return found;
  });

const readOneComment = (tx: Transaction, access: DocAccess, commentId: string) =>
  Effect.gen(function* () {
    const [comment] = yield* readComments(tx, access, commentId);
    return comment ?? (yield* docVanished);
  });

/** The comment `commentId` names, if it is on the doc `access` names; {@link DocCommentNotFound} if not. */
const readOneCommentOf = (tx: Transaction, access: DocAccess, commentId: string) =>
  Effect.gen(function* () {
    const [comment] = yield* readComments(tx, access, commentId);
    return comment ?? (yield* new DocCommentNotFound());
  });

type CommentFailure = DocRoleNotAllowed | NoDocAccess | NotAWorkspaceMember | DatabaseError;

/** Every comment on the doc, open and resolved, oldest first, with their replies. */
export const listDocComments = (
  access: DocAccess,
): Effect.Effect<ReadonlyArray<DocCommentRow>, DocRoleNotAllowed | DatabaseError, Database> =>
  Effect.gen(function* () {
    yield* refuseViewer(access);
    const drizzle = drizzleOf(yield* Database);
    // One snapshot, so a reply is never listed without its comment.
    return yield* inTransaction(drizzle, (tx) => readComments(tx, access), {
      isolationLevel: "repeatable read",
      accessMode: "read only",
    });
  }).pipe(Effect.withSpan("listDocComments"));

/**
 * Adds a comment to the doc. Mentions keep only active members of the
 * workspace, each once, at most `docCommentMaxMentions`. With a
 * `targetBlockId`, the comment stands on that block (an image) as a whole;
 * {@link DocCommentTargetNotValid} when it is not a block id, or when
 * `anchored` says the request also marks text. Refuses with
 * {@link DocCommentLimitReached} once the doc has `docMaxCommentsPerDoc`
 * comments, counted under the doc's lock.
 */
export const createDocComment = (
  access: DocAccess,
  input: {
    readonly body: string;
    readonly quote: string;
    readonly mentionedUserIds?: ReadonlyArray<string>;
    readonly targetBlockId?: string | null;
    /** Whether the request also has an anchor, which the doc's room marks. */
    readonly anchored?: boolean;
  },
): Effect.Effect<
  DocCommentCreated,
  | CommentFailure
  | DocCommentBodyNotValid
  | DocCommentQuoteNotValid
  | DocCommentTargetNotValid
  | DocCommentLimitReached,
  Database
> =>
  Effect.gen(function* () {
    yield* refuseViewer(access);
    const targetBlockId = input.targetBlockId ?? null;
    if (
      docCommentTargetProblem({
        anchor: input.anchored === true ? true : undefined,
        targetBlockId,
      }) !== undefined
    ) {
      return yield* new DocCommentTargetNotValid();
    }
    const body = normalizeDocCommentBody(input.body);
    if (body === null) {
      return yield* new DocCommentBodyNotValid();
    }
    const quote = normalizeDocCommentQuote(input.quote);
    if (quote === null) {
      return yield* new DocCommentQuoteNotValid();
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, ownerId } = yield* lockDocForComment(tx, access);
        const [existing] = yield* tx
          .select({ comments: count() })
          .from(docComments)
          .where(
            and(eq(docComments.workspaceId, actor.workspaceId), eq(docComments.docId, actor.docId)),
          )
          .pipe(Effect.mapError(toDatabaseError));
        if ((existing?.comments ?? 0) >= docMaxCommentsPerDoc) {
          return yield* new DocCommentLimitReached();
        }
        const mentionedUserIds = yield* keepMembers(tx, actor.workspaceId, input.mentionedUserIds);
        const [created] = yield* tx
          .insert(docComments)
          .values({
            workspaceId: actor.workspaceId,
            docId: actor.docId,
            authorId: actor.userId,
            quote,
            body,
            mentionedUserIds,
            targetBlockId,
            createdAt: nextDocEventAt(actor),
          })
          .returning({ id: docComments.id })
          .pipe(Effect.mapError(toDatabaseError));
        if (created === undefined) {
          return yield* Effect.die(new Error("Creating a doc comment returned no row."));
        }
        const notifyUserIds = yield* findDocCommentAudienceUserIds(tx, actor);
        return {
          comment: yield* readOneComment(tx, actor, created.id),
          notifyUserIds,
          inboxUserIds: inboxRecipients(notifyUserIds, actor.userId, [
            ownerId,
            ...mentionedUserIds,
          ]),
        };
      }),
    );
  }).pipe(Effect.withSpan("createDocComment"));

/** Replies to one of the doc's comments; {@link DocCommentNotFound} for any other. */
export const replyToDocComment = (
  access: DocAccess,
  commentId: string,
  input: { readonly body: string; readonly mentionedUserIds?: ReadonlyArray<string> },
): Effect.Effect<
  DocCommentReplied,
  CommentFailure | DocCommentNotFound | DocCommentBodyNotValid,
  Database
> =>
  Effect.gen(function* () {
    yield* refuseViewer(access);
    if (!uuidShape.test(commentId)) {
      return yield* new DocCommentNotFound();
    }
    const body = normalizeDocCommentBody(input.body);
    if (body === null) {
      return yield* new DocCommentBodyNotValid();
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, ownerId } = yield* lockDocForComment(tx, access);
        const comment = yield* requireComment(tx, actor, commentId);
        // Read before the insert: the people who replied in it until now.
        const earlierRepliers = yield* tx
          .selectDistinct({ authorId: docCommentReplies.authorId })
          .from(docCommentReplies)
          .where(
            and(
              eq(docCommentReplies.workspaceId, actor.workspaceId),
              eq(docCommentReplies.docId, actor.docId),
              eq(docCommentReplies.commentId, comment.id),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        const mentionedUserIds = yield* keepMembers(tx, actor.workspaceId, input.mentionedUserIds);
        const [created] = yield* tx
          .insert(docCommentReplies)
          .values({
            workspaceId: actor.workspaceId,
            docId: actor.docId,
            commentId,
            authorId: actor.userId,
            body,
            mentionedUserIds,
            createdAt: nextDocEventAt(actor),
          })
          .returning({ id: docCommentReplies.id })
          .pipe(Effect.mapError(toDatabaseError));
        if (created === undefined) {
          return yield* Effect.die(new Error("Creating a doc comment reply returned no row."));
        }
        const [reply] = yield* readReplies(tx, actor, commentId, created.id);
        const notifyUserIds = yield* findDocCommentAudienceUserIds(tx, actor);
        return {
          reply: reply ?? (yield* docVanished),
          notifyUserIds,
          inboxUserIds: inboxRecipients(notifyUserIds, actor.userId, [
            ownerId,
            comment.authorId,
            ...earlierRepliers.map((replier) => replier.authorId),
            ...mentionedUserIds,
          ]),
        };
      }),
    );
  }).pipe(Effect.withSpan("replyToDocComment"));

/**
 * Resolves one of the doc's comments (`resolved`), or reopens it; anyone
 * with `comment` or `edit` may do either. {@link DocCommentNotFound} for
 * a comment of any other doc.
 */
export const setDocCommentResolved = (
  access: DocAccess,
  commentId: string,
  resolved: boolean,
): Effect.Effect<DocCommentWritten, CommentFailure | DocCommentNotFound, Database> =>
  Effect.gen(function* () {
    yield* refuseViewer(access);
    if (!uuidShape.test(commentId)) {
      return yield* new DocCommentNotFound();
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor } = yield* lockDocForComment(tx, access);
        const current = yield* readOneCommentOf(tx, actor, commentId);
        if ((current.resolvedAt !== null) === resolved) {
          // Already so: keep who resolved it and when, and tell no one.
          return { comment: current, notifyUserIds: [] };
        }
        yield* tx
          .update(docComments)
          .set(
            resolved
              ? { resolvedAt: new Date(), resolvedByUserId: actor.userId }
              : { resolvedAt: null, resolvedByUserId: null },
          )
          .where(
            and(
              eq(docComments.workspaceId, actor.workspaceId),
              eq(docComments.docId, actor.docId),
              eq(docComments.id, commentId),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        return {
          comment: yield* readOneComment(tx, actor, commentId),
          notifyUserIds: yield* findDocCommentAudienceUserIds(tx, actor),
        };
      }),
    );
  }).pipe(Effect.withSpan("setDocCommentResolved"));
