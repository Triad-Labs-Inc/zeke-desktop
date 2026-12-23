import { assert, describe, it } from "@effect/vitest";
import {
  applyDeckCommentAnchorToYDoc,
  deckToYjsUpdate,
  readDeckCommentAnchors,
  readDeckFromYDoc,
} from "@zeke/doc-format/deck";
import {
  applyWorkbookCommentAnchorToYDoc,
  readWorkbookCommentAnchors,
  readWorkbookFromYDoc,
  workbookToYjsUpdate,
} from "@zeke/doc-format/workbook";
import {
  Channel,
  channelMessagesPath,
  DocNotFound,
  docPath,
  InvalidWorkspaceRequest,
  MessageSent,
  NotSignedIn,
  WhiteboardCardList,
  whiteboardCardsMaxTargets,
  whiteboardCardsPath,
  WhiteboardCardState,
  type WhiteboardCardStateKind,
  whiteboardCardStatePath,
  workspaceChannelsPath,
  WorkspaceNotFound,
} from "@zeke/shared";
import type { DocKind } from "@zeke/shared/docRules";
import { defaultStudioSlideTheme } from "@zeke/shared/studioSlides";
import { Effect, Predicate, Result } from "effect";
import { Base64 } from "effect/encoding";
import * as Y from "yjs";
import type { TestSession } from "./testBetterAuth.ts";
import { createDoc, get, remove, send } from "./testDocRoutes.ts";
import { bodyText, expectJson, type Team, timeout } from "./testRoutes.ts";
import { createSpaceDoc, withSpace } from "./testSpaceRoutes.ts";

/**
 * What a whiteboard's cards show, through the routes, against the real
 * local Postgres with real sessions (`packages/db`'s own test checks every
 * kind of person and target): a card nobody may see says nothing of why,
 * and an answer's size is bounded. The doc rooms are recorded
 * (`testDocRooms.ts`).
 */

const cardsOf = (team: Team, session: TestSession, targets: ReadonlyArray<unknown>) =>
  send(team, session, "POST", whiteboardCardsPath(team.workspaceId), { targets });

const messageIn = (team: Team, session: TestSession, channelId: string, text: string) =>
  Effect.flatMap(
    send(team, session, "POST", channelMessagesPath(team.workspaceId, channelId), {
      clientMessageId: crypto.randomUUID(),
      text,
    }),
    (answer) => Effect.map(expectJson(answer, 200, MessageSent), (sent) => sent.message.id),
  );

const channelOf = (team: Team, session: TestSession, name: string, visibility: string) =>
  Effect.flatMap(
    send(team, session, "POST", workspaceChannelsPath(team.workspaceId), { name, visibility }),
    (answer) => Effect.map(expectJson(answer, 200, Channel), (channel) => channel.id),
  );

describe("POST whiteboard-cards", () => {
  it.live(
    "answers each target in order, and the same locked card whatever the reason",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const deck = yield* createSpaceDoc(team, people.editor, spaceId, {
            title: "Roadmap",
            kind: "slides",
          });
          const secret = yield* createDoc(team, people.editor, { title: "Secret plan" });
          const gone = yield* createDoc(team, people.editor, { title: "Gone" });
          yield* remove(team, people.editor, docPath(team.workspaceId, gone.id));
          const openId = yield* channelOf(team, people.editor, "open", "public");
          const closedId = yield* channelOf(team, people.editor, "closed", "private");
          const hello = yield* messageIn(team, people.editor, openId, "Hello");
          const hidden = yield* messageIn(team, people.editor, closedId, "Hidden words");
          const shown = [
            { kind: "message", channelId: openId, messageId: hello },
            // What the board stores beside the ids is the client's own.
            { kind: "slides", docId: deck.id, slideId: "s1", extra: true },
          ];
          const locked = [
            { kind: "doc", docId: secret.id },
            { kind: "doc", docId: gone.id },
            { kind: "sheets", docId: deck.id, sheetId: "s1" },
            { kind: "doc", docId: crypto.randomUUID() },
            { kind: "doc", docId: "not an id" },
            { kind: "message", channelId: closedId, messageId: hidden },
            { kind: "message", channelId: openId, messageId: hidden },
            { kind: "message", channelId: openId, messageId: crypto.randomUUID() },
          ];
          const answer = yield* expectJson(
            yield* cardsOf(team, people.viewer, [shown[0], ...locked, shown[1]]),
            200,
            WhiteboardCardList,
          );
          assert.strictEqual(answer.cards.length, 10);
          const [first] = answer.cards;
          assert.isTrue(Predicate.isTagged(first, "WhiteboardMessageCard"));
          assert.deepInclude(first, { excerpt: "Hello", channelName: "open", channelId: openId });
          const last = answer.cards.at(-1);
          assert.isTrue(Predicate.isTagged(last, "WhiteboardDocCard"));
          assert.deepInclude(last, {
            kind: "slides",
            title: "Roadmap",
            docId: deck.id,
            preview: null,
          });

          // Byte for byte: no title, time or id of what is behind any of them.
          assert.strictEqual(
            yield* bodyText(yield* cardsOf(team, people.viewer, locked)),
            JSON.stringify({
              _tag: "WhiteboardCardList",
              cards: locked.map(() => ({ _tag: "WhiteboardCardLocked" })),
            }),
          );
          // Someone outside the Space no longer gets the deck's card either.
          const outsider = yield* expectJson(
            yield* cardsOf(team, people.outsider, shown),
            200,
            WhiteboardCardList,
          );
          assert.deepStrictEqual(
            outsider.cards.map((card) => Predicate.isTagged(card, "WhiteboardCardLocked")),
            [false, true],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "refuses someone outside the workspace, no targets, too many, and a kind it does not know",
    () =>
      withSpace((team, people) =>
        Effect.gen(function* () {
          const target = { kind: "doc", docId: crypto.randomUUID() };
          yield* expectJson(yield* cardsOf(team, team.eve, [target]), 404, WorkspaceNotFound);
          for (const targets of [
            [],
            Array.from({ length: whiteboardCardsMaxTargets + 1 }, () => target),
            [{ kind: "url", docId: "x" }],
            [{ kind: "whiteboard", docId: target.docId }],
            [{ kind: "doc", docId: "x".repeat(200) }],
          ]) {
            yield* expectJson(
              yield* cardsOf(team, people.viewer, targets),
              400,
              InvalidWorkspaceRequest,
            );
          }
        }),
      ),
    timeout,
  );

  it.live(
    "stays under half a megabyte with the most targets and the longest messages",
    () =>
      withSpace((team, people) =>
        Effect.gen(function* () {
          const channelId = yield* channelOf(team, people.editor, "open", "public");
          const messageId = yield* messageIn(team, people.editor, channelId, "漢".repeat(3_900));
          const targets = Array.from({ length: whiteboardCardsMaxTargets }, () => ({
            kind: "message",
            channelId,
            messageId,
          }));
          const body = yield* bodyText(yield* cardsOf(team, people.viewer, targets));
          assert.include(body, "漢");
          assert.isBelow(new TextEncoder().encode(body).length, 512 * 1024);
        }),
      ),
    timeout,
  );
});

/** Bytes of a deck whose slide has notes, with a comment on it. */
const deckState = () => {
  const ydoc = new Y.Doc();
  Y.applyUpdate(
    ydoc,
    deckToYjsUpdate({
      schemaVersion: 2,
      width: 1280,
      height: 720,
      theme: defaultStudioSlideTheme,
      slides: [{ id: "s1", notes: "Slow down", elements: [] }],
    }),
  );
  assert.isNotNull(applyDeckCommentAnchorToYDoc(ydoc, { slideId: "s1" }, "comment-1"));
  return ydoc;
};

/** A workbook with a formula, with a comment on it. */
const workbookState = () => {
  const ydoc = new Y.Doc();
  Y.applyUpdate(
    ydoc,
    workbookToYjsUpdate({
      schemaVersion: 1,
      sheets: [{ sheetId: "s1", name: "Budget", index: 0, cells: { A1: { input: "=1+1" } } }],
      charts: [],
    }),
  );
  assert.isNotNull(
    applyWorkbookCommentAnchorToYDoc(ydoc, { sheetId: "s1", start: "A1" }, "comment-1"),
  );
  return ydoc;
};

describe("GET whiteboard-cards/<kind>/<docId>", () => {
  const states: ReadonlyArray<{
    readonly kind: WhiteboardCardStateKind;
    readonly other: WhiteboardCardStateKind;
    readonly make: () => Y.Doc;
    readonly read: (ydoc: Y.Doc) => unknown;
    readonly anchorCount: (ydoc: Y.Doc) => number;
  }> = [
    {
      kind: "slides",
      other: "sheets",
      make: deckState,
      read: readDeckFromYDoc,
      anchorCount: (ydoc) => readDeckCommentAnchors(ydoc).size,
    },
    {
      kind: "sheets",
      other: "slides",
      make: workbookState,
      read: readWorkbookFromYDoc,
      anchorCount: (ydoc) => readWorkbookCommentAnchors(ydoc).size,
    },
  ];
  for (const { kind, other, make, read, anchorCount } of states) {
    it.live(
      `answers the ${kind} its room holds, without comment anchors, to who may open it`,
      () =>
        withSpace((team, people, spaceId) =>
          Effect.gen(function* () {
            const doc = yield* createSpaceDoc(team, people.editor, spaceId, { kind });
            const path = whiteboardCardStatePath(team.workspaceId, kind, doc.id);
            const unopened = yield* expectJson(
              yield* get(team, people.viewer, path),
              200,
              WhiteboardCardState,
            );
            assert.deepInclude(unopened, { kind, docId: doc.id, snapshot: null });

            const ydoc = make();
            assert.strictEqual(anchorCount(ydoc), 1);
            const room = (roomKind: DocKind, workspaceId: string) => ({
              workspaceId,
              docId: doc.id,
              formatVersion: 1,
              update: Y.encodeStateAsUpdate(ydoc),
              updatedAt: Date.now(),
              lastEditedBy: null,
              kind: roomKind,
            });
            team.recordedDocRooms.snapshots.set(doc.id, room(kind, team.workspaceId));
            const answer = yield* expectJson(
              yield* get(team, people.viewer, path),
              200,
              WhiteboardCardState,
            );
            assert.strictEqual(answer.kind, kind);
            const copy = new Y.Doc();
            Y.applyUpdate(copy, Result.getOrThrow(Base64.decode(answer.snapshot ?? "")));
            assert.deepStrictEqual(read(copy), read(ydoc));
            assert.strictEqual(anchorCount(copy), 0);

            const refusal = yield* bodyText(yield* get(team, people.outsider, path));
            const ofOther = yield* createSpaceDoc(team, people.editor, spaceId, { kind: other });
            const prose = yield* createSpaceDoc(team, people.editor, spaceId, { kind: "doc" });
            for (const docId of [ofOther.id, prose.id, crypto.randomUUID(), "not an id"]) {
              const refused = yield* get(
                team,
                people.viewer,
                whiteboardCardStatePath(team.workspaceId, kind, docId),
              );
              assert.strictEqual(refused.status, 404);
              assert.strictEqual(yield* bodyText(refused), refusal);
            }
            // A room that holds something else than Postgres says is never served.
            for (const wrong of [room(other, team.workspaceId), room(kind, spaceId)]) {
              team.recordedDocRooms.snapshots.set(doc.id, wrong);
              yield* expectJson(yield* get(team, people.viewer, path), 404, DocNotFound);
            }
          }),
        ),
      timeout,
    );
  }

  it.live(
    "checks the sign-in, then the workspace, then the doc, and serves no other kind",
    () =>
      withSpace((team, people) =>
        Effect.gen(function* () {
          const path = whiteboardCardStatePath(team.workspaceId, "slides", "not an id");
          yield* expectJson(yield* team.fetch(path), 401, NotSignedIn);
          yield* expectJson(yield* get(team, team.eve, path), 404, WorkspaceNotFound);
          yield* expectJson(yield* get(team, people.viewer, path), 404, DocNotFound);
          const doc = yield* createDoc(team, people.viewer);
          const answer = yield* get(
            team,
            people.viewer,
            `${whiteboardCardsPath(team.workspaceId)}/doc/${doc.id}`,
          );
          assert.strictEqual(answer.status, 404);
        }),
      ),
    timeout,
  );
});
