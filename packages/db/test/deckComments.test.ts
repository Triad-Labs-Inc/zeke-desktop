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
 * A deck's comments (`docs.kind` `slides`) against the real local
 * Postgres: like a workbook's, they reach only the Inbox, unread count and
 * phones of clients that asked for decks, never an older desktop build or
 * the mobile app, which open prose docs only. A comment's text is in
 * Postgres alone; whether its deck anchors it changes nothing here.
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

/** A Space with Edda (editor, who owns a prose doc, a deck and a workbook in it) and Cora (commenter). */
const spaceWithDeck = Effect.gen(function* () {
  const team = yield* makeSpaceTeam("Decked");
  const edda = yield* team.add("Edda");
  const cora = yield* team.add("Cora");
  const { space } = yield* createSpace(yield* team.memberOf(edda), { name: "Launch" });
  const eddaSpace = yield* team.spaceOf(edda, space.id);
  yield* setSpaceMember(eddaSpace, { userId: cora, role: "comment" });
  const { doc: prose } = yield* createDocInSpace(eddaSpace, { title: "Notes" });
  const { doc: deck } = yield* createDocInSpace(eddaSpace, { title: "Roadmap", kind: "slides" });
  const { doc: book } = yield* createDocInSpace(eddaSpace, { title: "Budget", kind: "sheets" });
  return { team, edda, cora, prose, deck, book };
});

describe("a deck's comments", () => {
  it.live(
    "are kept with replies and mentions, and show in the Inbox only for clients that asked for decks",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, edda, cora, prose, deck, book } = yield* spaceWithDeck;
          const onDeck = yield* createDocComment(yield* team.docOf(cora, deck.id), {
            body: "On the roadmap",
            quote: "Q3",
            anchored: true,
            mentionedUserIds: [edda],
          });
          yield* replyToDocComment(yield* team.docOf(cora, deck.id), onDeck.comment.id, {
            body: "Still asking",
          });
          yield* createDocComment(yield* team.docOf(cora, prose.id), {
            body: "On notes",
            quote: "",
          });
          yield* createDocComment(yield* team.docOf(cora, book.id), {
            body: "On budget",
            quote: "",
          });
          assert.deepStrictEqual(onDeck.inboxUserIds, [edda]);
          const listed = yield* listDocComments(yield* team.docOf(edda, deck.id));
          assert.deepStrictEqual(
            listed.map((comment) => ({ body: comment.body, replies: comment.replies.length })),
            [{ body: "On the roadmap", replies: 1 }],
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
                docIds: page.items
                  .flatMap((item) => (item.kind === "doc_comment" ? [item.docId] : []))
                  .toSorted(),
                unreadCount: page.unreadCount,
              }),
            );
          assert.deepStrictEqual(yield* docIdsFor(["doc"]), { docIds: [prose.id], unreadCount: 1 });
          assert.deepStrictEqual(yield* docIdsFor(["doc", "sheets"]), {
            docIds: [prose.id, book.id].toSorted(),
            unreadCount: 2,
          });
          assert.deepStrictEqual(yield* docIdsFor(["slides"]), {
            docIds: [deck.id],
            unreadCount: 1,
          });
          assert.deepStrictEqual(yield* docIdsFor(["doc", "slides", "sheets"]), {
            docIds: [prose.id, deck.id, book.id].toSorted(),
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
              all: yield* countFor(["doc", "slides", "sheets"]),
            },
            { prose: 1, decks: 2, all: 3 },
          );
        }),
      ),
    timeout,
  );

  it.live(
    "push only to phones whose app named decks when it registered",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, edda, cora, deck } = yield* spaceWithDeck;
          yield* registerPhone(edda);
          yield* registerPhone(edda, ["doc", "sheets"]);
          const decksPhone = yield* registerPhone(edda, ["doc", "slides"]);
          const onDeck = yield* createDocComment(yield* team.docOf(cora, deck.id), {
            body: "Roadmap question",
            quote: "",
          });
          const pushed = yield* listPushRecipientsForDocComment({
            workspaceId: team.workspaceId,
            docId: deck.id,
            commentId: onDeck.comment.id,
            replyId: null,
            userIds: [edda],
          });
          assert.deepStrictEqual(
            pushed?.recipients.map((recipient) => ({
              userId: recipient.userId,
              tokens: recipient.devices.map((device) => device.token),
            })),
            [{ userId: edda, tokens: [decksPhone] }],
          );
        }),
      ),
    timeout,
  );
});
