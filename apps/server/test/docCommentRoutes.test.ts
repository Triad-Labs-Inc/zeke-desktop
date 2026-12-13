import { assert, describe, it } from "@effect/vitest";
import {
  DocActionNotAllowed,
  DocComment,
  DocCommentList,
  DocCommentNotFound,
  DocCommentReply,
  docCommentRepliesPath,
  docCommentResolvePath,
  docCommentsPath,
  DocNotFound,
  InvalidWorkspaceRequest,
  WorkspaceNotFound,
} from "@zeke/shared";
import { Effect } from "effect";
import type { RoomCommand } from "../src/live/roomProtocol.ts";
import type { TestSession } from "./testBetterAuth.ts";
import { createDoc, get, send, shared, user } from "./testDocRoutes.ts";
import { expectJson, timeout, withTeam, type Team } from "./testRoutes.ts";

/**
 * The doc comment routes against the real local Postgres with real
 * sessions (see `testRoutes.ts`): Linus owns the doc, Ada may comment,
 * Grace may only view, Eve is outside the team.
 */

type CommentsChangedCommand = Extract<RoomCommand, { readonly kind: "DocCommentsChanged" }>;

/** Who each `DocCommentsChanged` the routes told since the last call named, sorted. */
const commentsTold = (team: Team) =>
  team.recordedRooms.told
    .splice(0)
    .map((entry) => entry.command)
    .filter((command): command is CommentsChangedCommand => command.kind === "DocCommentsChanged")
    .map((command) => ({ docId: command.docId, userIds: [...command.userIds].toSorted() }));

const sorted = (...sessions: ReadonlyArray<TestSession>) =>
  sessions.map((session) => session.user.id).toSorted();

const base64 = (bytes: ReadonlyArray<number>) => btoa(String.fromCharCode(...bytes));

/** A doc of Linus's that Ada may comment on and Grace may view. */
const sharedDoc = (team: Team) =>
  Effect.gen(function* () {
    const doc = yield* createDoc(team, team.linus, { title: "Launch plan" });
    yield* shared(team, team.linus, doc.id, user(team.ada), "comment");
    yield* shared(team, team.linus, doc.id, user(team.grace), "view");
    team.recordedRooms.told.splice(0);
    return doc.id;
  });

const postComment = (team: Team, session: TestSession, docId: string, body: unknown) =>
  send(team, session, "POST", docCommentsPath(team.workspaceId, docId), body);

const listComments = (team: Team, session: TestSession, docId: string) =>
  Effect.flatMap(get(team, session, docCommentsPath(team.workspaceId, docId)), (answer) =>
    expectJson(answer, 200, DocCommentList),
  );

describe("doc comment routes", () => {
  it.live(
    "lets a commenter comment with an anchor, which the room marks for them",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const docId = yield* sharedDoc(team);
          const comment = yield* expectJson(
            yield* postComment(team, team.ada, docId, {
              body: "Is March final?",
              quote: "March 3",
              anchor: { start: base64([1, 2, 3]), end: base64([4, 5, 6, 7]) },
              mentionedUserIds: [team.linus.user.id, team.eve.user.id],
            }),
            200,
            DocComment,
          );
          assert.strictEqual(comment.body, "Is March final?");
          assert.strictEqual(comment.authorId, team.ada.user.id);
          assert.strictEqual(comment.authorName, "Ada");
          // Eve is not in the workspace: her mention is dropped.
          assert.deepStrictEqual(comment.mentionedUserIds, [team.linus.user.id]);
          assert.deepStrictEqual(team.recordedDocRooms.commentMarks, [
            {
              workspaceId: team.workspaceId,
              docId,
              commentId: comment.id,
              anchorStart: new Uint8Array([1, 2, 3]),
              anchorEnd: new Uint8Array([4, 5, 6, 7]),
            },
          ]);
          // Grace only views: she is never told.
          assert.deepStrictEqual(commentsTold(team), [
            { docId, userIds: sorted(team.linus, team.ada) },
          ]);
        }),
      ),
    timeout,
  );

  it.live(
    "keeps a comment without an anchor off the doc's room, and refuses a bad anchor",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const docId = yield* sharedDoc(team);
          yield* expectJson(
            yield* postComment(team, team.linus, docId, { body: "Overall: good", quote: "" }),
            200,
            DocComment,
          );
          yield* expectJson(
            yield* postComment(team, team.linus, docId, {
              body: "Null anchor",
              quote: "",
              anchor: null,
            }),
            200,
            DocComment,
          );
          assert.deepStrictEqual(team.recordedDocRooms.commentMarks, []);

          for (const anchor of [
            { start: "", end: base64([1]) },
            { start: "not base64!", end: base64([1]) },
            { start: base64(Array.from({ length: 513 }, () => 1)), end: base64([1]) },
          ]) {
            yield* expectJson(
              yield* postComment(team, team.linus, docId, { body: "x", quote: "", anchor }),
              400,
              InvalidWorkspaceRequest,
            );
          }
          assert.deepStrictEqual(team.recordedDocRooms.commentMarks, []);
          const listed = yield* listComments(team, team.linus, docId);
          assert.deepStrictEqual(
            listed.comments.map((comment) => comment.body),
            ["Overall: good", "Null anchor"],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "replies, resolves and reopens, telling only commenters and editors",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const docId = yield* sharedDoc(team);
          const comment = yield* expectJson(
            yield* postComment(team, team.linus, docId, { body: "Budget?", quote: "" }),
            200,
            DocComment,
          );
          commentsTold(team);

          const reply = yield* expectJson(
            yield* send(
              team,
              team.ada,
              "POST",
              docCommentRepliesPath(team.workspaceId, docId, comment.id),
              { body: "Attached below." },
            ),
            200,
            DocCommentReply,
          );
          assert.strictEqual(reply.commentId, comment.id);
          assert.strictEqual(reply.authorName, "Ada");

          const resolved = yield* expectJson(
            yield* send(
              team,
              team.ada,
              "POST",
              docCommentResolvePath(team.workspaceId, docId, comment.id),
              { resolved: true },
            ),
            200,
            DocComment,
          );
          assert.isNotNull(resolved.resolvedAt);
          assert.strictEqual(resolved.resolvedByUserId, team.ada.user.id);
          assert.strictEqual(resolved.resolvedByName, "Ada");
          assert.deepStrictEqual(
            resolved.replies.map((each) => each.body),
            ["Attached below."],
          );

          const reopened = yield* expectJson(
            yield* send(
              team,
              team.linus,
              "POST",
              docCommentResolvePath(team.workspaceId, docId, comment.id),
              { resolved: false },
            ),
            200,
            DocComment,
          );
          assert.isNull(reopened.resolvedAt);
          assert.isNull(reopened.resolvedByUserId);

          const audience = { docId, userIds: sorted(team.linus, team.ada) };
          assert.deepStrictEqual(commentsTold(team), [audience, audience, audience]);

          const missing = crypto.randomUUID();
          yield* expectJson(
            yield* send(
              team,
              team.ada,
              "POST",
              docCommentRepliesPath(team.workspaceId, docId, missing),
              { body: "Hello?" },
            ),
            404,
            DocCommentNotFound,
          );
          yield* expectJson(
            yield* send(
              team,
              team.ada,
              "POST",
              docCommentResolvePath(team.workspaceId, docId, "not-a-uuid"),
              { resolved: true },
            ),
            404,
            DocCommentNotFound,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a viewer every comment route and never tells them",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const docId = yield* sharedDoc(team);
          const comment = yield* expectJson(
            yield* postComment(team, team.linus, docId, { body: "Private note", quote: "" }),
            200,
            DocComment,
          );
          commentsTold(team);

          yield* expectJson(
            yield* get(team, team.grace, docCommentsPath(team.workspaceId, docId)),
            403,
            DocActionNotAllowed,
          );
          yield* expectJson(
            yield* postComment(team, team.grace, docId, {
              body: "Hi",
              quote: "",
              anchor: { start: base64([1]), end: base64([2]) },
            }),
            403,
            DocActionNotAllowed,
          );
          yield* expectJson(
            yield* send(
              team,
              team.grace,
              "POST",
              docCommentRepliesPath(team.workspaceId, docId, comment.id),
              { body: "Hi" },
            ),
            403,
            DocActionNotAllowed,
          );
          yield* expectJson(
            yield* send(
              team,
              team.grace,
              "POST",
              docCommentResolvePath(team.workspaceId, docId, comment.id),
              { resolved: true },
            ),
            403,
            DocActionNotAllowed,
          );
          assert.deepStrictEqual(team.recordedDocRooms.commentMarks, []);
          assert.deepStrictEqual(commentsTold(team), []);

          // Someone outside the team is refused before any doc is looked at.
          yield* expectJson(
            yield* get(team, team.eve, docCommentsPath(team.workspaceId, docId)),
            404,
            WorkspaceNotFound,
          );
          // A doc of another member's that Mary was never given does not exist for her.
          yield* expectJson(
            yield* get(team, team.mary, docCommentsPath(team.workspaceId, docId)),
            404,
            DocNotFound,
          );

          const listed = yield* listComments(team, team.ada, docId);
          assert.deepStrictEqual(
            listed.comments.map((each) => [each.body, each.replies.length, each.resolvedAt]),
            [["Private note", 0, null]],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "stores and returns targetBlockId for block comments without marking text, and refuses invalid targets",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const docId = yield* sharedDoc(team);
          const created = yield* expectJson(
            yield* postComment(team, team.ada, docId, {
              body: "Tighten this crop",
              quote: "Release chart",
              targetBlockId: "img_block-1",
            }),
            200,
            DocComment,
          );
          assert.strictEqual(created.targetBlockId, "img_block-1");
          assert.deepStrictEqual(team.recordedDocRooms.commentMarks, []);

          const listed = yield* listComments(team, team.linus, docId);
          assert.deepStrictEqual(
            listed.comments.map((each) => ({
              id: each.id,
              targetBlockId: each.targetBlockId,
            })),
            [{ id: created.id, targetBlockId: "img_block-1" }],
          );

          // Combining a text anchor and a block target is refused.
          yield* expectJson(
            yield* postComment(team, team.ada, docId, {
              body: "Both",
              quote: "",
              anchor: { start: base64([1]), end: base64([2]) },
              targetBlockId: "img_block-1",
            }),
            400,
            InvalidWorkspaceRequest,
          );

          // Malformed block ids are refused.
          yield* expectJson(
            yield* postComment(team, team.ada, docId, {
              body: "Bad id",
              quote: "",
              targetBlockId: "not valid!",
            }),
            400,
            InvalidWorkspaceRequest,
          );
        }),
      ),
    timeout,
  );
});
