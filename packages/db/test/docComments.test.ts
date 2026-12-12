import { assert, describe, it } from "@effect/vitest";
import { docMaxCommentsPerDoc } from "@zeke/shared/docRules";
import { sql } from "drizzle-orm";
import { Effect, Exit } from "effect";
import { Database, drizzleOf, toDatabaseError } from "../src/Database.ts";
import {
  addChannelMember,
  createChannel,
  createDoc,
  createDocComment,
  createWorkspace,
  deleteDoc,
  DocCommentBodyNotValid,
  DocCommentLimitReached,
  DocCommentNotFound,
  DocCommentQuoteNotValid,
  DocCommentTargetNotValid,
  DocRoleNotAllowed,
  findChannelAccess,
  findDocAccess,
  findWorkspaceMember,
  listDocComments,
  replyToDocComment,
  setDocCommentResolved,
  shareDoc,
} from "../src/index.ts";
import { addWorkspaceMemberForTests } from "../src/testing.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

/**
 * Doc comments against the real local Postgres: who may read and write
 * them (never a viewer), who is told (never a viewer), resolving and
 * reopening, replies, and that every read stays inside its doc and
 * workspace.
 */

const makeTeam = (name = "Fernhill") =>
  Effect.gen(function* () {
    const founder = yield* insertUser(`${name} founder`);
    const workspace = yield* createWorkspace({ name, userId: founder });
    const add = (userName: string) =>
      Effect.gen(function* () {
        const userId = yield* insertUser(userName);
        yield* addWorkspaceMemberForTests({ workspaceId: workspace.id, userId, role: "member" });
        return userId;
      });
    const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
    const docOf = (userId: string, docId: string) =>
      Effect.flatMap(memberOf(userId), (member) => findDocAccess(member, docId));
    const owned = (userId: string, title = "Launch plan") =>
      Effect.gen(function* () {
        const doc = yield* createDoc(yield* memberOf(userId), { title });
        return yield* docOf(userId, doc.id);
      });
    return { workspace, founder, add, memberOf, docOf, owned };
  });

/** How many comment and reply rows still name `docId`, read past every capability. */
const countCommentRows = (docId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const result = yield* drizzle
      .execute<{ comments: number; replies: number }>(
        sql`select (select count(*)::int from doc_comments where doc_id = ${docId}) as comments,
                   (select count(*)::int from doc_comment_replies where doc_id = ${docId}) as replies`,
      )
      .pipe(Effect.mapError(toDatabaseError));
    return result.rows[0];
  });

/** Inserts `count` comments by `authorId` on the doc straight into Postgres. */
const insertComments = (
  access: { readonly workspaceId: string; readonly docId: string },
  authorId: string,
  count: number,
) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .execute(
        sql`insert into doc_comments (workspace_id, doc_id, author_id, body)
            select ${access.workspaceId}, ${access.docId}, ${authorId}, 'Filler ' || n
            from generate_series(1, ${count}) as n`,
      )
      .pipe(Effect.mapError(toDatabaseError));
  });

const user = (userId: string) => ({ kind: "user", userId }) as const;

/** A doc of Maya's shared with an editor, a commenter and a viewer. */
const sharedDoc = Effect.gen(function* () {
  const team = yield* makeTeam();
  const maya = yield* team.add("Maya");
  const eli = yield* team.add("Eli");
  const cora = yield* team.add("Cora");
  const vic = yield* team.add("Vic");
  const outsider = yield* team.add("Olive");
  const doc = yield* team.owned(maya);
  yield* shareDoc(doc, { target: user(eli), role: "edit" });
  yield* shareDoc(doc, { target: user(cora), role: "comment" });
  yield* shareDoc(doc, { target: user(vic), role: "view" });
  return {
    team,
    maya,
    eli,
    cora,
    vic,
    outsider,
    docId: doc.docId,
    owner: yield* team.docOf(maya, doc.docId),
    editor: yield* team.docOf(eli, doc.docId),
    commenter: yield* team.docOf(cora, doc.docId),
    viewer: yield* team.docOf(vic, doc.docId),
  };
});

describe("doc comments", () => {
  it.live(
    "lets the owner, an editor and a commenter comment, reply, resolve and reopen",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const doc = yield* sharedDoc;
          const created = yield* createDocComment(doc.commenter, {
            body: "  Is this the final date?  ",
            quote: " March 3 ",
            mentionedUserIds: [doc.maya, doc.maya, doc.eli, "not-a-member"],
          });
          assert.strictEqual(created.comment.body, "Is this the final date?");
          assert.strictEqual(created.comment.quote, "March 3");
          assert.strictEqual(created.comment.authorId, doc.cora);
          assert.strictEqual(created.comment.authorName, "Cora");
          assert.strictEqual(created.comment.docId, doc.docId);
          assert.deepStrictEqual(created.comment.mentionedUserIds, [doc.maya, doc.eli]);
          assert.isNull(created.comment.resolvedAt);
          assert.deepStrictEqual(created.comment.replies, []);

          const replied = yield* replyToDocComment(doc.editor, created.comment.id, {
            body: "Yes, confirmed.",
            mentionedUserIds: [doc.cora],
          });
          assert.strictEqual(replied.reply.commentId, created.comment.id);
          assert.strictEqual(replied.reply.authorName, "Eli");
          assert.deepStrictEqual(replied.reply.mentionedUserIds, [doc.cora]);
          yield* replyToDocComment(doc.owner, created.comment.id, { body: "Thanks both." });

          const resolved = yield* setDocCommentResolved(doc.owner, created.comment.id, true);
          assert.isNotNull(resolved.comment.resolvedAt);
          assert.strictEqual(resolved.comment.resolvedByUserId, doc.maya);
          assert.strictEqual(resolved.comment.resolvedByName, "Maya");

          const reopened = yield* setDocCommentResolved(doc.commenter, created.comment.id, false);
          assert.isNull(reopened.comment.resolvedAt);
          assert.isNull(reopened.comment.resolvedByUserId);
          assert.isNull(reopened.comment.resolvedByName);

          const second = yield* createDocComment(doc.owner, { body: "Add a budget.", quote: "" });
          yield* setDocCommentResolved(doc.editor, second.comment.id, true);

          for (const reader of [doc.owner, doc.editor, doc.commenter]) {
            const listed = yield* listDocComments(reader);
            assert.deepStrictEqual(
              listed.map((comment) => [comment.body, comment.resolvedAt === null]),
              [
                ["Is this the final date?", true],
                ["Add a budget.", false],
              ],
            );
            assert.deepStrictEqual(
              listed[0]?.replies.map((reply) => reply.body),
              ["Yes, confirmed.", "Thanks both."],
            );
          }
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a viewer every comment operation",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const doc = yield* sharedDoc;
          const created = yield* createDocComment(doc.owner, { body: "Check this.", quote: "" });
          assert.strictEqual(doc.viewer.docRole, "view");
          const refusals = [
            yield* Effect.flip(listDocComments(doc.viewer)),
            yield* Effect.flip(createDocComment(doc.viewer, { body: "Hi", quote: "" })),
            yield* Effect.flip(replyToDocComment(doc.viewer, created.comment.id, { body: "Hi" })),
            yield* Effect.flip(setDocCommentResolved(doc.viewer, created.comment.id, true)),
          ];
          for (const refused of refusals) {
            assert.instanceOf(refused, DocRoleNotAllowed);
          }
          const listed = yield* listDocComments(doc.owner);
          assert.deepStrictEqual(
            listed.map((comment) => [comment.replies.length, comment.resolvedAt]),
            [[0, null]],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "tells only the people with comment or edit, never a viewer",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const doc = yield* sharedDoc;
          // A channel shared with `view` reaches Olive; she is still no audience.
          const team = doc.team;
          const viewers = yield* createChannel(yield* team.memberOf(doc.maya), {
            name: "viewers",
            visibility: "private",
          });
          yield* addChannelMember(
            yield* findChannelAccess(yield* team.memberOf(doc.maya), viewers.id),
            doc.outsider,
          );
          yield* shareDoc(doc.owner, {
            target: { kind: "channel", channelId: viewers.id },
            role: "view",
          });
          const expected = [doc.maya, doc.eli, doc.cora].toSorted();

          const created = yield* createDocComment(doc.commenter, { body: "One", quote: "" });
          assert.deepStrictEqual(created.notifyUserIds, expected);
          const replied = yield* replyToDocComment(doc.owner, created.comment.id, { body: "Two" });
          assert.deepStrictEqual(replied.notifyUserIds, expected);
          const resolved = yield* setDocCommentResolved(doc.editor, created.comment.id, true);
          assert.deepStrictEqual(resolved.notifyUserIds, expected);
          for (const notified of [created, replied, resolved].map((w) => w.notifyUserIds)) {
            assert.notInclude(notified, doc.vic);
            assert.notInclude(notified, doc.outsider);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a commenter whose role became view after their access was read",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const doc = yield* sharedDoc;
          yield* shareDoc(doc.owner, { target: user(doc.cora), role: "view" });
          const refused = yield* Effect.flip(
            createDocComment(doc.commenter, { body: "Late", quote: "" }),
          );
          assert.instanceOf(refused, DocRoleNotAllowed);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses an empty or too long body and a too long quote",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const doc = yield* sharedDoc;
          assert.instanceOf(
            yield* Effect.flip(createDocComment(doc.owner, { body: "   ", quote: "" })),
            DocCommentBodyNotValid,
          );
          assert.instanceOf(
            yield* Effect.flip(createDocComment(doc.owner, { body: "x".repeat(4001), quote: "" })),
            DocCommentBodyNotValid,
          );
          assert.instanceOf(
            yield* Effect.flip(createDocComment(doc.owner, { body: "ok", quote: "q".repeat(501) })),
            DocCommentQuoteNotValid,
          );
          const created = yield* createDocComment(doc.owner, { body: "ok", quote: "" });
          assert.instanceOf(
            yield* Effect.flip(replyToDocComment(doc.owner, created.comment.id, { body: "" })),
            DocCommentBodyNotValid,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "keeps every comment inside its own doc and workspace",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const doc = yield* sharedDoc;
          const otherDoc = yield* doc.team.owned(doc.maya, "Other doc");
          const created = yield* createDocComment(doc.owner, { body: "Here", quote: "" });

          const elsewhere = yield* makeTeam("Elsewhere");
          const ruth = yield* elsewhere.add("Ruth");
          const foreignDoc = yield* elsewhere.owned(ruth);

          for (const access of [otherDoc, foreignDoc]) {
            assert.deepStrictEqual(yield* listDocComments(access), []);
            assert.instanceOf(
              yield* Effect.flip(replyToDocComment(access, created.comment.id, { body: "x" })),
              DocCommentNotFound,
            );
            assert.instanceOf(
              yield* Effect.flip(setDocCommentResolved(access, created.comment.id, true)),
              DocCommentNotFound,
            );
          }
          assert.instanceOf(
            yield* Effect.flip(setDocCommentResolved(doc.owner, "not-a-uuid", true)),
            DocCommentNotFound,
          );
          assert.instanceOf(
            yield* Effect.flip(
              replyToDocComment(doc.owner, crypto.randomUUID(), { body: "missing" }),
            ),
            DocCommentNotFound,
          );
          const listed = yield* listDocComments(doc.owner);
          assert.deepStrictEqual(
            listed.map((comment) => [comment.replies.length, comment.resolvedAt]),
            [[0, null]],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "deletes a doc's comments and replies with the doc",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const doc = yield* sharedDoc;
          const created = yield* createDocComment(doc.owner, { body: "Gone soon", quote: "" });
          yield* replyToDocComment(doc.editor, created.comment.id, { body: "Agreed" });
          yield* deleteDoc(yield* doc.team.memberOf(doc.maya), doc.docId);

          const remaining = yield* countCommentRows(doc.docId);
          assert.deepStrictEqual(remaining, { comments: 0, replies: 0 });
        }),
      ),
    timeout,
  );

  it.live(
    "keeps who resolved a comment when it is resolved again, and tells no one",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const doc = yield* sharedDoc;
          const created = yield* createDocComment(doc.commenter, { body: "Done?", quote: "" });
          const resolved = yield* setDocCommentResolved(doc.owner, created.comment.id, true);
          const again = yield* setDocCommentResolved(doc.editor, created.comment.id, true);
          assert.strictEqual(again.comment.resolvedByUserId, doc.maya);
          assert.strictEqual(again.comment.resolvedByName, "Maya");
          assert.deepStrictEqual(again.comment.resolvedAt, resolved.comment.resolvedAt);
          assert.deepStrictEqual(again.notifyUserIds, []);

          yield* setDocCommentResolved(doc.owner, created.comment.id, false);
          const openAgain = yield* setDocCommentResolved(doc.editor, created.comment.id, false);
          assert.isNull(openAgain.comment.resolvedAt);
          assert.deepStrictEqual(openAgain.notifyUserIds, []);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a comment past the most a doc may have, and still allows replies",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const doc = yield* sharedDoc;
          yield* insertComments(doc.owner, doc.maya, docMaxCommentsPerDoc - 1);
          const last = yield* createDocComment(doc.commenter, { body: "The last one", quote: "" });
          assert.instanceOf(
            yield* Effect.flip(createDocComment(doc.editor, { body: "One more", quote: "" })),
            DocCommentLimitReached,
          );
          yield* replyToDocComment(doc.editor, last.comment.id, { body: "A reply still fits" });
          assert.deepStrictEqual(yield* countCommentRows(doc.docId), {
            comments: docMaxCommentsPerDoc,
            replies: 1,
          });

          // Another doc keeps its own count.
          const otherDoc = yield* doc.team.owned(doc.maya, "Other doc");
          yield* createDocComment(otherDoc, { body: "Fine here", quote: "" });
        }),
      ),
    timeout,
  );

  it.live(
    "keeps the block a comment stands on, and refuses a block id that is none or beside an anchor",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const doc = yield* sharedDoc;
          const blockId = crypto.randomUUID();
          const onImage = yield* createDocComment(doc.commenter, {
            body: "Can we crop this?",
            quote: "",
            targetBlockId: blockId,
          });
          assert.strictEqual(onImage.comment.targetBlockId, blockId);
          const onText = yield* createDocComment(doc.editor, {
            body: "Typo",
            quote: "teh",
            targetBlockId: null,
            anchored: true,
          });
          assert.isNull(onText.comment.targetBlockId);
          const onDoc = yield* createDocComment(doc.owner, { body: "Looks good", quote: "" });
          assert.isNull(onDoc.comment.targetBlockId);

          const listed = yield* listDocComments(doc.owner);
          assert.deepStrictEqual(
            listed.map((comment) => comment.targetBlockId),
            [blockId, null, null],
          );
          // Replies and resolving keep it.
          yield* replyToDocComment(doc.editor, onImage.comment.id, { body: "Sure" });
          const resolved = yield* setDocCommentResolved(doc.owner, onImage.comment.id, true);
          assert.strictEqual(resolved.comment.targetBlockId, blockId);

          for (const input of [
            { targetBlockId: "unassigned:3" },
            { targetBlockId: "" },
            { targetBlockId: "a".repeat(65) },
            { targetBlockId: "block one" },
            { targetBlockId: blockId, anchored: true },
          ]) {
            assert.instanceOf(
              yield* Effect.flip(
                createDocComment(doc.commenter, { body: "Nope", quote: "", ...input }),
              ),
              DocCommentTargetNotValid,
            );
          }
          assert.deepStrictEqual(yield* countCommentRows(doc.docId), { comments: 3, replies: 1 });

          // Postgres holds the shape too.
          const drizzle = drizzleOf(yield* Database);
          const refused = yield* Effect.exit(
            drizzle.execute(
              sql`update doc_comments set target_block_id = 'unassigned:0'
                where id = ${onImage.comment.id}::uuid`,
            ),
          );
          assert.isTrue(Exit.isFailure(refused));
          assert.include(String(refused), "doc_comments_target_block_id_check");
        }),
      ),
    timeout,
  );
});
