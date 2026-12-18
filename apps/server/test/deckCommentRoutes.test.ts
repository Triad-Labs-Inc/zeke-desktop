import { assert, describe, it } from "@effect/vitest";
import { projectDocBlocks } from "@zeke/db";
import {
  applyDeckCommentAnchorToYDoc,
  deckCommentTextRange,
  deckFromYjsUpdate,
  deckRootNames,
  deckToYjsUpdate,
} from "@zeke/doc-format/deck";
import {
  Doc,
  DocActionNotAllowed,
  DocComment,
  DocCommentList,
  DocCommentReply,
  docCommentRepliesPath,
  docCommentResolvePath,
  docCommentsPath,
  DocNotFound,
  docVersionCopyPath,
  DocVersionList,
  docVersionsPath,
  InboxItemRead,
  InboxPage,
  InvalidWorkspaceRequest,
  pushDevicesPath,
  spaceDocsPath,
  workspaceDocsPath,
  workspaceInboxPath,
  workspaceInboxReadPath,
} from "@zeke/shared";
import { type DocKind, docStartFormatVersion, withDocKinds } from "@zeke/shared/docRules";
import { defaultStudioSlideTheme, type StudioSlidesDeck } from "@zeke/shared/studioSlides";
import { Effect, Predicate, Result } from "effect";
import { Base64 } from "effect/encoding";
import * as Y from "yjs";
import { newApnsToken } from "./apnsTestKeys.ts";
import { iosDevice, makeConsumer } from "./pushTestKit.ts";
import type { TestSession } from "./testBetterAuth.ts";
import { get, send } from "./testDocRoutes.ts";
import { expectJson, jsonRequest, onDatabase, type Team, timeout } from "./testRoutes.ts";
import { withAllKinds, withSpace } from "./testSpaceRoutes.ts";

/**
 * Comments on a Space deck through the routes, against the real local
 * Postgres with real sessions (`withSpace`): a commenter comments on a
 * slide, an object or a range of text, replies, resolves and mentions;
 * the room is asked for the anchor only (the doc rooms are recorded,
 * `testDocRooms.ts`), never the text; an anchor of another kind of
 * document is refused; a copy of the deck carries no anchor; and the
 * Inbox and phones of clients that never asked for decks hear nothing.
 */

const deck: StudioSlidesDeck = {
  schemaVersion: 2,
  width: 1280,
  height: 720,
  theme: defaultStudioSlideTheme,
  slides: [
    {
      id: "slide-1",
      title: "Roadmap",
      elements: [
        {
          id: "title",
          kind: "text",
          x: 96,
          y: 40,
          width: 1088,
          height: 100,
          paragraphs: [{ runs: [{ text: "Ship in March" }] }],
        },
        {
          id: "badge",
          kind: "shape",
          shape: "rect",
          x: 40,
          y: 400,
          width: 200,
          height: 80,
          fill: "#5b6b8c",
        },
      ],
    },
  ],
};

const commentBody = "Is March final? (a secret only commenters read)";

const createDeck = (team: Team, session: TestSession, spaceId: string) =>
  Effect.flatMap(
    send(team, session, "POST", spaceDocsPath(team.workspaceId, spaceId), {
      title: "Roadmap",
      kind: "slides",
    }),
    (answer) => expectJson(answer, 200, Doc),
  );

const comments = (team: Team, docId: string) =>
  withAllKinds(docCommentsPath(team.workspaceId, docId));

const postComment = (team: Team, session: TestSession, docId: string, body: unknown) =>
  send(team, session, "POST", comments(team, docId), body);

/** The encoded relative positions of `from` to `to` in the deck's title text, in base64. */
const titleRange = (from: number, to: number) => {
  const ydoc = new Y.Doc();
  try {
    Y.applyUpdate(ydoc, deckToYjsUpdate(deck));
    const slide = ydoc.getMap<Y.Map<Y.Map<Y.Map<unknown>>>>(deckRootNames.slides).get("slide-1");
    const text = slide?.get("elements")?.get("title")?.get("paragraphs");
    if (!(text instanceof Y.Text)) throw new Error("No title text.");
    const range = deckCommentTextRange(text, from, to);
    return { start: Base64.encode(range.start), end: Base64.encode(range.end) };
  } finally {
    ydoc.destroy();
  }
};

const decode = (base64: string) => {
  const decoded = Base64.decode(base64);
  if (Result.isFailure(decoded)) throw new Error("Not base64.");
  return decoded.success;
};

/** `deck` as a whole state holding anchors of two comments. */
const anchoredDeck = (commentIds: readonly [string, string]) => {
  const ydoc = new Y.Doc();
  try {
    Y.applyUpdate(ydoc, deckToYjsUpdate(deck));
    assert.isNotNull(applyDeckCommentAnchorToYDoc(ydoc, { slideId: "slide-1" }, commentIds[0]));
    assert.isNotNull(
      applyDeckCommentAnchorToYDoc(ydoc, { slideId: "slide-1", elementId: "badge" }, commentIds[1]),
    );
    return Y.encodeStateAsUpdate(ydoc);
  } finally {
    ydoc.destroy();
  }
};

const holdsAnchors = (update: Uint8Array, commentIds: ReadonlyArray<string>) => {
  const ydoc = new Y.Doc();
  try {
    Y.applyUpdate(ydoc, update);
    const bytes = Buffer.from(update).toString("latin1");
    return (
      ydoc.share.has(deckRootNames.commentAnchors) || commentIds.some((id) => bytes.includes(id))
    );
  } finally {
    ydoc.destroy();
  }
};

describe("commenting on a deck", () => {
  it.live(
    "anchors a commenter's comment on a slide, an object or text, with replies, mentions and resolving",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const made = yield* createDeck(team, people.editor, spaceId);
          const range = titleRange(8, 13);
          const anchors = [
            { kind: "slide", slideId: "slide-1" },
            { kind: "slide", slideId: "slide-1", elementId: "badge" },
            { kind: "slide", slideId: "slide-1", elementId: "title", range },
          ] as const;
          const created: Array<DocComment> = [];
          for (const anchor of anchors) {
            created.push(
              yield* expectJson(
                yield* postComment(team, people.commenter, made.id, {
                  body: commentBody,
                  quote: "March",
                  anchor,
                  mentionedUserIds: [people.editor.user.id],
                }),
                200,
                DocComment,
              ),
            );
          }
          // The room is asked for each anchor alone: never the comment's text.
          assert.deepStrictEqual(
            team.recordedDocRooms.commentMarks,
            created.map((comment, index) => {
              const anchor = anchors[index]!;
              return {
                workspaceId: team.workspaceId,
                docId: made.id,
                commentId: comment.id,
                anchor:
                  "range" in anchor
                    ? {
                        kind: "slide",
                        slideId: anchor.slideId,
                        elementId: anchor.elementId,
                        range: { start: decode(range.start), end: decode(range.end) },
                      }
                    : anchor,
              };
            }),
          );
          assert.notInclude(JSON.stringify(team.recordedDocRooms.commentMarks), "secret");
          assert.deepStrictEqual(created[0]?.mentionedUserIds, [people.editor.user.id]);
          assert.isNull(created[0]?.targetBlockId ?? null);

          // An editor comments too, with no anchor: on the deck as a whole.
          yield* expectJson(
            yield* postComment(team, people.editor, made.id, { body: "Looks good", quote: "" }),
            200,
            DocComment,
          );
          assert.strictEqual(team.recordedDocRooms.commentMarks.length, 3);

          const first = created[0]!;
          const reply = yield* expectJson(
            yield* send(
              team,
              people.commenter,
              "POST",
              withAllKinds(docCommentRepliesPath(team.workspaceId, made.id, first.id)),
              { body: "Asking again", mentionedUserIds: [people.editor.user.id] },
            ),
            200,
            DocCommentReply,
          );
          assert.strictEqual(reply.commentId, first.id);
          const resolved = yield* expectJson(
            yield* send(
              team,
              people.commenter,
              "POST",
              withAllKinds(docCommentResolvePath(team.workspaceId, made.id, first.id)),
              { resolved: true },
            ),
            200,
            DocComment,
          );
          assert.strictEqual(resolved.resolvedByUserId, people.commenter.user.id);
          const listed = yield* expectJson(
            yield* get(team, people.editor, comments(team, made.id)),
            200,
            DocCommentList,
          );
          assert.strictEqual(listed.comments.length, 4);
          assert.deepStrictEqual(
            listed.comments
              .find((comment) => comment.id === first.id)
              ?.replies.map((each) => each.id),
            [reply.id],
          );

          // A viewer is refused every comment route; someone outside the Space sees no deck.
          for (const answer of [
            yield* get(team, people.viewer, comments(team, made.id)),
            yield* postComment(team, people.viewer, made.id, { body: "Hm", quote: "" }),
          ]) {
            yield* expectJson(answer, 403, DocActionNotAllowed);
          }
          yield* expectJson(
            yield* postComment(team, people.outsider, made.id, {
              body: "Hm",
              quote: "",
              anchor: anchors[0],
            }),
            404,
            DocNotFound,
          );
          // An app that never asked for decks finds none to comment on.
          yield* expectJson(
            yield* send(
              team,
              people.commenter,
              "POST",
              docCommentsPath(team.workspaceId, made.id),
              {
                body: "Hm",
                quote: "",
              },
            ),
            404,
            DocNotFound,
          );
          assert.strictEqual(team.recordedDocRooms.commentMarks.length, 3);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses an anchor of another kind of document, and a block target, keeping nothing",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const made = yield* createDeck(team, people.editor, spaceId);
          const prose = yield* expectJson(
            yield* send(team, people.editor, "POST", workspaceDocsPath(team.workspaceId), {
              title: "Notes",
            }),
            200,
            Doc,
          );
          const book = yield* expectJson(
            yield* send(team, people.editor, "POST", spaceDocsPath(team.workspaceId, spaceId), {
              kind: "sheets",
            }),
            200,
            Doc,
          );
          const proseRange = { start: Base64.encode(new Uint8Array([1, 2, 3])), end: "AQID" };
          const refused: ReadonlyArray<readonly [string, TestSession, object]> = [
            [made.id, people.commenter, { anchor: proseRange }],
            [
              made.id,
              people.commenter,
              { anchor: { kind: "slide", slideId: "slide-1", range: titleRange(0, 4) } },
            ],
            [made.id, people.commenter, { anchor: { kind: "slide", slideId: "slide 1" } }],
            [made.id, people.commenter, { targetBlockId: "slide-1" }],
            [
              made.id,
              people.commenter,
              { anchor: { kind: "slide", slideId: "slide-1" }, targetBlockId: "slide-1" },
            ],
            [prose.id, people.editor, { anchor: { kind: "slide", slideId: "slide-1" } }],
            [book.id, people.commenter, { anchor: { kind: "slide", slideId: "slide-1" } }],
            [book.id, people.commenter, { targetBlockId: "sheet-1" }],
          ];
          for (const [docId, session, body] of refused) {
            yield* expectJson(
              yield* postComment(team, session, docId, { body: "Hm", quote: "", ...body }),
              400,
              InvalidWorkspaceRequest,
            );
          }
          assert.deepStrictEqual(team.recordedDocRooms.commentMarks, []);
          for (const docId of [made.id, prose.id, book.id]) {
            const listed = yield* expectJson(
              yield* get(team, people.editor, comments(team, docId)),
              200,
              DocCommentList,
            );
            assert.deepStrictEqual(listed.comments, []);
          }
        }),
      ),
    timeout,
  );
});

describe("a deck's copy", () => {
  it.live(
    "carries no comment anchor, from a seed or from a kept version",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const commentIds = [crypto.randomUUID(), crypto.randomUUID()] as const;
          const anchored = anchoredDeck(commentIds);
          assert.isTrue(holdsAnchors(anchored, commentIds));

          const seeded = yield* expectJson(
            yield* send(team, people.editor, "POST", spaceDocsPath(team.workspaceId, spaceId), {
              title: "Seeded",
              kind: "slides",
              seed: { snapshot: Base64.encode(anchored) },
            }),
            200,
            Doc,
          );
          const [seed] = team.recordedDocRooms.seeds.splice(0);
          assert.strictEqual(seed?.docId, seeded.id);
          assert.isFalse(holdsAnchors(seed?.update ?? anchored, commentIds));
          assert.deepStrictEqual(deckFromYjsUpdate(seed?.update ?? new Uint8Array()), deck);

          const made = yield* createDeck(team, people.editor, spaceId);
          yield* onDatabase(
            team.database,
            projectDocBlocks({
              workspaceId: team.workspaceId,
              docId: made.id,
              formatVersion: docStartFormatVersion,
              kind: "slides",
              blocks: [{ blockId: "slide-1", kind: "paragraph", text: "Roadmap" }],
              editedAt: new Date(Date.now() + 60_000),
              snapshot: anchored,
            }),
          );
          const versions = yield* expectJson(
            yield* get(
              team,
              people.editor,
              withAllKinds(docVersionsPath(team.workspaceId, made.id)),
            ),
            200,
            DocVersionList,
          );
          const [version] = versions.versions;
          if (version === undefined) throw new Error("No version was kept.");
          const copy = yield* expectJson(
            yield* send(
              team,
              people.editor,
              "POST",
              withAllKinds(docVersionCopyPath(team.workspaceId, made.id, version.id)),
              {},
            ),
            200,
            Doc,
          );
          const [copied] = team.recordedDocRooms.seeds;
          assert.strictEqual(copied?.docId, copy.id);
          assert.isFalse(holdsAnchors(copied?.update ?? anchored, commentIds));
          assert.deepStrictEqual(deckFromYjsUpdate(copied?.update ?? new Uint8Array()), deck);
        }),
      ),
    timeout,
  );
});

describe("a deck's comment for a client that never asked for decks", () => {
  it.live(
    "is not in its Inbox or unread count, cannot be marked read there, and its phone is never pushed",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const made = yield* createDeck(team, people.editor, spaceId);
          const olderPhone = newApnsToken();
          const sheetsPhone = newApnsToken();
          const decksPhone = newApnsToken();
          const register = (path: string, token: string) =>
            team.fetch(path, jsonRequest("POST", people.editor.token, iosDevice(token)));
          assert.strictEqual((yield* register(pushDevicesPath, olderPhone)).status, 200);
          assert.strictEqual(
            (yield* register(withDocKinds(pushDevicesPath, ["doc", "sheets"]), sheetsPhone)).status,
            200,
          );
          assert.strictEqual(
            (yield* register(withDocKinds(pushDevicesPath, ["doc", "slides"]), decksPhone)).status,
            200,
          );
          const consumer = yield* makeConsumer(team);
          team.pushJobs.splice(0);

          const comment = yield* expectJson(
            yield* postComment(team, people.commenter, made.id, {
              body: commentBody,
              quote: "Roadmap",
              anchor: { kind: "slide", slideId: "slide-1" },
            }),
            200,
            DocComment,
          );
          yield* consumer.deliverQueued;
          assert.deepStrictEqual(
            consumer.docRequests.map((request) => request.token),
            [decksPhone],
          );

          const inbox = (kinds?: ReadonlyArray<DocKind>) =>
            Effect.flatMap(
              get(
                team,
                people.editor,
                workspaceInboxPath(team.workspaceId, {
                  includeDocs: true,
                  ...(kinds === undefined ? {} : { kinds }),
                }),
              ),
              (answer) => expectJson(answer, 200, InboxPage),
            );
          for (const kinds of [undefined, ["doc"], ["doc", "sheets"]] as const) {
            const page = yield* inbox(kinds);
            assert.deepStrictEqual(page.items, []);
            assert.strictEqual(page.unreadCount, 0);
          }
          const newer = yield* inbox(["doc", "slides"]);
          assert.deepStrictEqual(
            newer.items.map((item) => Predicate.isTagged(item, "InboxDocComment")),
            [true],
          );
          assert.strictEqual(newer.unreadCount, 1);

          const markRead = (kinds?: ReadonlyArray<DocKind>) =>
            team.fetch(
              kinds === undefined
                ? workspaceInboxReadPath(team.workspaceId)
                : withDocKinds(workspaceInboxReadPath(team.workspaceId), kinds),
              jsonRequest("POST", people.editor.token, {
                kind: "doc_comment",
                docId: made.id,
                commentId: comment.id,
              }),
            );
          yield* expectJson(yield* markRead(), 404, DocNotFound);
          assert.strictEqual((yield* inbox(["doc", "slides"])).unreadCount, 1);
          const read = yield* expectJson(yield* markRead(["doc", "slides"]), 200, InboxItemRead);
          assert.strictEqual(read.unreadCount, 0);
        }),
      ),
    timeout,
  );
});
