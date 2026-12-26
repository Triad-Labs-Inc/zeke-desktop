import { assert, describe, it } from "@effect/vitest";
import { mobileBundleId } from "@zeke/shared/desktopSignIn";
import type { DocKind } from "@zeke/shared/docRules";
import { Effect } from "effect";
import { Database, drizzleOf } from "../src/Database.ts";
import {
  countInboxUnread,
  createDocComment,
  createDocInSpace,
  createSpace,
  listDocComments,
  listPushRecipientsForDocComment,
  listWorkspaceInbox,
  registerPushDevice,
  replyToDocComment,
  setSpaceMember,
} from "../src/index.ts";
import { sessions } from "../src/schema.ts";
import { makeSpaceTeam } from "./spaceFixtures.ts";
import { atLocalDatabase, timeout } from "./testDatabase.ts";

/**
 * A workbook's comments on a cell or a range (`docs.kind` `sheets`)
 * against the real local Postgres: like a deck's, they reach only the
 * Inbox, unread count and phones of clients that asked for workbooks,
 * never an older desktop build or the mobile app, which open prose docs
 * only. A comment's text is in Postgres alone; whether its workbook
 * anchors it changes nothing here.
 */

/** Registers a phone for `userId` under a new live session, naming `docKinds` when given. */
const registerPhone = (userId: string, docKinds?: ReadonlyArray<DocKind>) =>
  Effect.gen(function* () {
    const sessionId = `sess_${crypto.randomUUID()}`;
    yield* drizzleOf(yield* Database)
      .insert(sessions)
      .values({
        id: sessionId,
        userId,
        token: `tok_${crypto.randomUUID()}`,
        expiresAt: new Date(Date.now() + 24 * 60 * 60_000),
      });
    const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    yield* registerPushDevice(userId, {
      sessionId,
      platform: "ios",
      token,
      environment: "production",
      bundleId: mobileBundleId,
      docKinds: docKinds ?? ["doc"],
    });
    return token;
  });

/** A Space with Edda (editor, who owns a prose doc and a workbook in it) and Cora (commenter). */
const spaceWithWorkbook = Effect.gen(function* () {
  const team = yield* makeSpaceTeam("Booked");
  const edda = yield* team.add("Edda");
  const cora = yield* team.add("Cora");
  const { space } = yield* createSpace(yield* team.memberOf(edda), { name: "Finance" });
  const eddaSpace = yield* team.spaceOf(edda, space.id);
  yield* setSpaceMember(eddaSpace, { userId: cora, role: "comment" });
  const { doc: prose } = yield* createDocInSpace(eddaSpace, { title: "Notes" });
  const { doc: book } = yield* createDocInSpace(eddaSpace, { title: "Budget", kind: "sheets" });
  return { team, edda, cora, prose, book };
});

describe("a workbook's cell comments", () => {
  it.live(
    "are kept with replies and mentions, and show in the Inbox only for clients that asked for workbooks",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, edda, cora, prose, book } = yield* spaceWithWorkbook;
          const onCell = yield* createDocComment(yield* team.docOf(cora, book.id), {
            body: "Is B3 final?",
            quote: "42",
            anchored: true,
            mentionedUserIds: [edda],
          });
          yield* replyToDocComment(yield* team.docOf(cora, book.id), onCell.comment.id, {
            body: "Still asking",
          });
          yield* createDocComment(yield* team.docOf(cora, book.id), {
            body: "On a range",
            quote: "",
            anchored: true,
          });
          yield* createDocComment(yield* team.docOf(cora, prose.id), {
            body: "On notes",
            quote: "",
          });
          assert.deepStrictEqual(onCell.inboxUserIds, [edda]);
          const listed = yield* listDocComments(yield* team.docOf(edda, book.id));
          assert.deepStrictEqual(
            listed.map((comment) => ({ body: comment.body, replies: comment.replies.length })),
            [
              { body: "Is B3 final?", replies: 1 },
              { body: "On a range", replies: 0 },
            ],
          );

          const member = yield* team.memberOf(edda);
          const docIdsFor = (docKinds: ReadonlyArray<DocKind>) =>
            Effect.map(
              listWorkspaceInbox(member, {
                filter: "all",
                unreadsOnly: false,
                includeDocs: true,
                includePublicDocLinks: true,
                includeSavedReminders: false,
                limit: 10,
                docKinds,
              }),
              (page) => ({
                docIds: [
                  ...new Set(
                    page.items.flatMap((item) => (item.kind === "doc_comment" ? [item.docId] : [])),
                  ),
                ].toSorted(),
                unreadCount: page.unreadCount,
              }),
            );
          assert.deepStrictEqual(yield* docIdsFor(["doc"]), { docIds: [prose.id], unreadCount: 1 });
          assert.deepStrictEqual(yield* docIdsFor(["doc", "slides"]), {
            docIds: [prose.id],
            unreadCount: 1,
          });
          assert.deepStrictEqual(yield* docIdsFor(["sheets"]), {
            docIds: [book.id],
            unreadCount: 2,
          });
          assert.deepStrictEqual(yield* docIdsFor(["doc", "slides", "sheets"]), {
            docIds: [prose.id, book.id].toSorted(),
            unreadCount: 3,
          });
          const countFor = (docKinds: ReadonlyArray<DocKind>) =>
            countInboxUnread(member, {
              includeDocs: true,
              includePublicDocLinks: true,
              includeSavedReminders: false,
              docKinds,
            });
          assert.deepStrictEqual(
            {
              prose: yield* countFor(["doc"]),
              decks: yield* countFor(["doc", "slides"]),
              workbooks: yield* countFor(["doc", "sheets"]),
              all: yield* countFor(["doc", "slides", "sheets"]),
            },
            { prose: 1, decks: 1, workbooks: 3, all: 3 },
          );
        }),
      ),
    timeout,
  );

  it.live(
    "push only to phones whose app named workbooks when it registered",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, edda, cora, book } = yield* spaceWithWorkbook;
          yield* registerPhone(edda);
          yield* registerPhone(edda, ["doc", "slides"]);
          const sheetsPhone = yield* registerPhone(edda, ["doc", "sheets"]);
          const onCell = yield* createDocComment(yield* team.docOf(cora, book.id), {
            body: "Budget question",
            quote: "",
            anchored: true,
          });
          const pushed = yield* listPushRecipientsForDocComment({
            workspaceId: team.workspaceId,
            docId: book.id,
            commentId: onCell.comment.id,
            replyId: null,
            userIds: [edda],
          });
          assert.deepStrictEqual(
            pushed?.recipients.map((recipient) => ({
              userId: recipient.userId,
              tokens: recipient.devices.map((device) => device.token),
            })),
            [{ userId: edda, tokens: [sheetsPhone] }],
          );
        }),
      ),
    timeout,
  );
});
