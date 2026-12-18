import { assert, describe, it } from "@effect/vitest";
import { projectDocBlocks } from "@zeke/db";
import {
  ChannelList,
  channelMessagesPath,
  DocComment,
  DocCommentNotFound,
  DocCommentReply,
  docCommentRepliesPath,
  docCommentsPath,
  DocNotFound,
  type InboxDocComment,
  InboxItemRead,
  InboxPage,
  InvalidWorkspaceRequest,
  MessageSent,
  SearchResults,
  InboxMarkedAllRead,
  workspaceInboxMarkAllReadPath,
  workspaceInboxPath,
  workspaceInboxReadPath,
  workspaceChannelsPath,
  WorkspaceNotFound,
  workspaceSearchPath,
} from "@zeke/shared";
import { personToken } from "@zeke/shared/mentionTokens";
import { Effect, Predicate } from "effect";
import type { RoomCommand } from "../src/live/roomProtocol.ts";
import type { TestSession } from "./testBetterAuth.ts";
import { createDoc, get, send, shared, user } from "./testDocRoutes.ts";
import { expectJson, jsonRequest, onDatabase, type Team, timeout, withTeam } from "./testRoutes.ts";

/**
 * Doc comments in the Inbox and the Docs tab of search, through the
 * routes, against the real local Postgres with real sessions (see
 * `testRoutes.ts`). Linus owns a doc that Ada may comment on and Vic (a
 * member who joins here) may only view; Grace is an admin with no entry;
 * Eve is outside the team.
 */

/** A doc of Linus's that Ada may comment on and Vic may view, with Vic. */
const sharedDoc = (team: Team, title = "Launch plan") =>
  Effect.gen(function* () {
    const vic = yield* team.signIn("Vic");
    yield* team.add(vic, "member");
    const doc = yield* createDoc(team, team.linus, { title });
    yield* shared(team, team.linus, doc.id, user(team.ada), "comment");
    yield* shared(team, team.linus, doc.id, user(vic), "view");
    team.recordedRooms.told.splice(0);
    return { docId: doc.id, vic };
  });

const comment = (team: Team, session: TestSession, docId: string, body: unknown) =>
  Effect.flatMap(
    send(team, session, "POST", docCommentsPath(team.workspaceId, docId), body),
    (answer) => expectJson(answer, 200, DocComment),
  );

const reply = (team: Team, session: TestSession, docId: string, commentId: string, body: unknown) =>
  Effect.flatMap(
    send(team, session, "POST", docCommentRepliesPath(team.workspaceId, docId, commentId), body),
    (answer) => expectJson(answer, 200, DocCommentReply),
  );

const inbox = (
  team: Team,
  session: TestSession,
  path = workspaceInboxPath(team.workspaceId, { includeDocs: true }),
) => Effect.flatMap(get(team, session, path), (answer) => expectJson(answer, 200, InboxPage));

const docItemsOf = (page: InboxPage) =>
  page.items.filter((item): item is InboxDocComment => Predicate.isTagged(item, "InboxDocComment"));

const markRead = (team: Team, session: TestSession, body: unknown) =>
  team.fetch(workspaceInboxReadPath(team.workspaceId), jsonRequest("POST", session.token, body));

/** Who each `InboxChanged` the routes told since the last call named, sorted. */
const inboxTold = (team: Team) =>
  team.recordedRooms.told
    .splice(0)
    .map((entry) => entry.command)
    .filter(
      (command): command is Extract<RoomCommand, { readonly kind: "InboxChanged" }> =>
        command.kind === "InboxChanged",
    )
    .map((command) => command.userId)
    .toSorted();

const idsOf = (...sessions: ReadonlyArray<TestSession>) =>
  sessions.map((session) => session.user.id).toSorted();

describe("doc comments in the Inbox, through the routes", () => {
  it.live(
    "tells InboxChanged to whose Inbox a comment or reply reached, never its author or a viewer",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const { docId, vic } = yield* sharedDoc(team);
          // Ada mentions Vic, who only views: only Linus, the owner, hears it.
          const created = yield* comment(team, team.ada, docId, {
            body: "Vic, Linus: is March final?",
            quote: "March",
            mentionedUserIds: [vic.user.id, team.linus.user.id],
          });
          assert.deepStrictEqual(inboxTold(team), idsOf(team.linus));

          // Linus replies: Ada, the comment's author, hears it; Linus does not.
          yield* reply(team, team.linus, docId, created.id, { body: "Yes." });
          assert.deepStrictEqual(inboxTold(team), idsOf(team.ada));

          // Linus's own comment with no mention reaches nobody.
          yield* comment(team, team.linus, docId, { body: "Note to self.", quote: "" });
          assert.deepStrictEqual(inboxTold(team), []);
        }),
      ),
    timeout,
  );

  it.live(
    "lists a doc comment item, marks it read, and refuses a viewer, another doc or a stranger",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const { docId, vic } = yield* sharedDoc(team);
          const created = yield* comment(team, team.ada, docId, {
            body: "Linus, please check the date.",
            quote: "Date",
            mentionedUserIds: [team.linus.user.id],
          });

          const page = yield* inbox(team, team.linus);
          const [item] = docItemsOf(page);
          assert.strictEqual(item?.itemKey, `doc_comment:${created.id}`);
          assert.strictEqual(item?.docId, docId);
          assert.strictEqual(item?.docTitle, "Launch plan");
          assert.strictEqual(item?.commentId, created.id);
          assert.strictEqual(item?.reason, "mention");
          assert.strictEqual(item?.author.userId, team.ada.user.id);
          assert.isTrue(Predicate.isTagged(item?.author, "Person"));
          assert.strictEqual(item?.quote, "Date");
          assert.strictEqual(item?.excerpt, "Linus, please check the date.");
          assert.isTrue(item?.isUnread);
          assert.strictEqual(page.unreadCount, 1);
          const mentions = yield* inbox(
            team,
            team.linus,
            workspaceInboxPath(team.workspaceId, { filter: "mentions", includeDocs: true }),
          );
          assert.strictEqual(docItemsOf(mentions).length, 1);
          // A cursor of a doc comment item is one the route takes back.
          yield* inbox(
            team,
            team.linus,
            workspaceInboxPath(team.workspaceId, {
              includeDocs: true,
              limit: 1,
              before: { activityAt: "2999-01-01T00:00:00.000000Z", itemKey: item?.itemKey ?? "" },
            }),
          );
          // Vic only views: no item.
          assert.deepStrictEqual(docItemsOf(yield* inbox(team, vic)), []);

          team.recordedRooms.told.splice(0);
          const read = yield* expectJson(
            yield* markRead(team, team.linus, {
              kind: "doc_comment",
              docId: docId.toUpperCase(),
              commentId: created.id,
            }),
            200,
            InboxItemRead,
          );
          assert.deepStrictEqual(read, {
            _tag: "InboxItemRead",
            kind: "doc_comment",
            docId,
            commentId: created.id,
            unreadCount: 0,
          });
          assert.deepStrictEqual(inboxTold(team), idsOf(team.linus));
          assert.isFalse(docItemsOf(yield* inbox(team, team.linus))[0]?.isUnread);

          // A viewer may not mark it (nor learn it exists).
          yield* expectJson(
            yield* markRead(team, vic, {
              kind: "doc_comment",
              docId,
              commentId: created.id,
            }),
            404,
            DocCommentNotFound,
          );
          // Grace, an admin with no entry, cannot open the doc at all.
          yield* expectJson(
            yield* markRead(team, team.grace, {
              kind: "doc_comment",
              docId,
              commentId: created.id,
            }),
            404,
            DocNotFound,
          );
          // The comment named on another doc of Linus's is not there.
          const other = yield* createDoc(team, team.linus, { title: "Other" });
          yield* expectJson(
            yield* markRead(team, team.linus, {
              kind: "doc_comment",
              docId: other.id,
              commentId: created.id,
            }),
            404,
            DocCommentNotFound,
          );
          yield* expectJson(
            yield* markRead(team, team.eve, { kind: "doc_comment", docId, commentId: created.id }),
            404,
            WorkspaceNotFound,
          );
          yield* expectJson(
            yield* markRead(team, team.linus, { kind: "doc_comment", docId }),
            400,
            InvalidWorkspaceRequest,
          );
          assert.deepStrictEqual(inboxTold(team), []);
        }),
      ),
    timeout,
  );

  it.live(
    "leaves doc comments out of the Inbox and its unread counts unless includeDocs=1 asks for them",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const { docId } = yield* sharedDoc(team);
          yield* comment(team, team.ada, docId, { body: "Is March final?", quote: "" });

          // A build from before doc comments asks with no includeDocs.
          const old = yield* inbox(team, team.linus, workspaceInboxPath(team.workspaceId));
          assert.deepStrictEqual(docItemsOf(old), []);
          assert.strictEqual(old.unreadCount, 0);
          const page = yield* inbox(team, team.linus);
          assert.strictEqual(docItemsOf(page).length, 1);
          assert.strictEqual(page.unreadCount, 1);
          yield* expectJson(
            yield* get(
              team,
              team.linus,
              `${workspaceInboxPath(team.workspaceId)}?includeDocs=true`,
            ),
            400,
            InvalidWorkspaceRequest,
          );

          // Marking a message item read answers the count that client shows.
          const generalId = (yield* expectJson(
            yield* get(team, team.linus, workspaceChannelsPath(team.workspaceId)),
            200,
            ChannelList,
          )).channels[0]?.id;
          const markMention = (includeDocs?: boolean) =>
            Effect.gen(function* () {
              const sent = yield* expectJson(
                yield* send(
                  team,
                  team.grace,
                  "POST",
                  channelMessagesPath(team.workspaceId, generalId ?? ""),
                  {
                    clientMessageId: crypto.randomUUID(),
                    text: `${personToken(team.linus.user.id)} hi`,
                  },
                ),
                200,
                MessageSent,
              );
              return yield* expectJson(
                yield* markRead(team, team.linus, {
                  kind: "mention",
                  channelId: generalId,
                  messageId: sent.message.id,
                  ...(includeDocs === undefined ? {} : { includeDocs }),
                }),
                200,
                InboxItemRead,
              );
            });
          assert.strictEqual((yield* markMention()).unreadCount, 0);
          assert.strictEqual((yield* markMention(true)).unreadCount, 1);

          const markAll = (path: string) =>
            Effect.flatMap(send(team, team.linus, "POST", path), (answer) =>
              expectJson(answer, 200, InboxMarkedAllRead),
            );
          yield* expectJson(
            yield* send(
              team,
              team.linus,
              "POST",
              `${workspaceInboxMarkAllReadPath(team.workspaceId)}?includeDocs=0`,
            ),
            400,
            InvalidWorkspaceRequest,
          );
          assert.strictEqual(
            (yield* markAll(workspaceInboxMarkAllReadPath(team.workspaceId, { includeDocs: true })))
              .unreadCount,
            0,
          );
          assert.strictEqual((yield* inbox(team, team.linus)).unreadCount, 0);
        }),
      ),
    timeout,
  );
});

describe("the Docs tab of search, through the route", () => {
  it.live(
    "finds the person's docs by title and text, and never someone's Private doc for an admin",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const privateDoc = yield* createDoc(team, team.linus, { title: "Salary review" });
          const { docId: sharedId, vic } = yield* sharedDoc(team, "Launch plan");
          for (const [docId, text] of [
            [privateDoc.id, "Confidential numbers for the launch."],
            [sharedId, "The launch checklist."],
          ] as const) {
            yield* onDatabase(
              team.database,
              projectDocBlocks({
                kind: "doc",
                workspaceId: team.workspaceId,
                docId,
                formatVersion: 1,
                blocks: [{ blockId: "b0", kind: "paragraph", text }],
                editedAt: new Date(),
              }),
            );
          }
          const search = (session: TestSession, q: string) =>
            Effect.flatMap(
              get(team, session, workspaceSearchPath(team.workspaceId, { q, tab: "docs" })),
              (answer) => expectJson(answer, 200, SearchResults),
            );

          const owner = yield* search(team.linus, "launch");
          assert.strictEqual(owner.tab, "docs");
          assert.deepStrictEqual(
            owner.hits
              .map((hit) => (Predicate.isTagged(hit, "SearchDocHit") ? hit.docId : ""))
              .toSorted(),
            [privateDoc.id, sharedId].toSorted(),
          );

          const commenter = yield* search(team.ada, "launch");
          assert.strictEqual(commenter.hits.length, 1);
          const [hit] = commenter.hits;
          assert.isTrue(Predicate.isTagged(hit, "SearchDocHit"));
          if (Predicate.isTagged(hit, "SearchDocHit")) {
            assert.strictEqual(hit.docId, sharedId);
            assert.strictEqual(hit.title, "Launch plan");
            assert.strictEqual(hit.role, "comment");
            assert.strictEqual(hit.ownerName, "Linus");
            assert.isFalse(hit.isOwner);
            assert.isTrue(hit.isShared);
            assert.strictEqual(hit.excerpt, "The launch checklist.");
          }

          // Grace is an admin and Ada owns the workspace: neither finds the Private doc.
          assert.deepStrictEqual((yield* search(team.grace, "salary")).hits, []);
          assert.deepStrictEqual((yield* search(team.ada, "confidential")).hits, []);
          assert.deepStrictEqual((yield* search(team.grace, "launch")).hits, []);
          // Vic views the shared doc, so finds it; Mary, a guest with no entry, does not.
          assert.strictEqual((yield* search(vic, "checklist")).hits.length, 1);
          assert.deepStrictEqual((yield* search(team.mary, "checklist")).hits, []);

          // A docs cursor is a time, an id and (for relevant) a rank.
          yield* expectJson(
            yield* get(
              team,
              team.linus,
              `${workspaceSearchPath(team.workspaceId, { q: "launch", tab: "docs" })}&afterKey=Ada&afterId=x`,
            ),
            400,
            InvalidWorkspaceRequest,
          );
        }),
      ),
    timeout,
  );
});
