import { assert, describe, it } from "@effect/vitest";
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
  WhiteboardCardList,
  whiteboardCardsMaxTargets,
  whiteboardCardsPath,
  WhiteboardSheetCardData,
  whiteboardSheetCardDataPath,
  workspaceChannelsPath,
  WorkspaceNotFound,
} from "@zeke/shared";
import type { DocKind } from "@zeke/shared/docRules";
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
          assert.deepInclude(last, { kind: "slides", title: "Roadmap", docId: deck.id });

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

describe("GET whiteboard-cards/sheets", () => {
  it.live(
    "answers the workbook its room holds, without comment anchors, to who may open it",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const book = yield* createSpaceDoc(team, people.editor, spaceId, { kind: "sheets" });
          const path = whiteboardSheetCardDataPath(team.workspaceId, book.id);
          const unopened = yield* expectJson(
            yield* get(team, people.viewer, path),
            200,
            WhiteboardSheetCardData,
          );
          assert.isNull(unopened.snapshot);

          const ydoc = new Y.Doc();
          Y.applyUpdate(
            ydoc,
            workbookToYjsUpdate({
              schemaVersion: 1,
              sheets: [
                { sheetId: "s1", name: "Budget", index: 0, cells: { A1: { input: "=1+1" } } },
              ],
              charts: [],
            }),
          );
          applyWorkbookCommentAnchorToYDoc(ydoc, { sheetId: "s1", start: "A1" }, "comment-1");
          const room = (kind: DocKind, workspaceId: string) => ({
            workspaceId,
            docId: book.id,
            formatVersion: 1,
            update: Y.encodeStateAsUpdate(ydoc),
            updatedAt: Date.now(),
            lastEditedBy: null,
            kind,
          });
          team.recordedDocRooms.snapshots.set(book.id, room("sheets", team.workspaceId));
          const answer = yield* expectJson(
            yield* get(team, people.viewer, path),
            200,
            WhiteboardSheetCardData,
          );
          const bytes = Base64.decode(answer.snapshot ?? "");
          const copy = new Y.Doc();
          Y.applyUpdate(copy, Result.getOrThrow(bytes));
          assert.deepStrictEqual(readWorkbookFromYDoc(copy), readWorkbookFromYDoc(ydoc));
          assert.strictEqual(readWorkbookCommentAnchors(copy).size, 0);

          const refusal = yield* bodyText(yield* get(team, people.outsider, path));
          const deck = yield* createSpaceDoc(team, people.editor, spaceId, { kind: "slides" });
          for (const [session, docId] of [
            [people.viewer, deck.id],
            [people.viewer, crypto.randomUUID()],
            [people.viewer, "not an id"],
          ] as const) {
            const refused = yield* get(
              team,
              session,
              whiteboardSheetCardDataPath(team.workspaceId, docId),
            );
            assert.strictEqual(refused.status, 404);
            assert.strictEqual(yield* bodyText(refused), refusal);
          }
          // A room that holds something else than Postgres says is never served.
          for (const wrong of [room("doc", team.workspaceId), room("sheets", spaceId)]) {
            team.recordedDocRooms.snapshots.set(book.id, wrong);
            yield* expectJson(yield* get(team, people.viewer, path), 404, DocNotFound);
          }
          yield* expectJson(yield* get(team, team.eve, path), 404, WorkspaceNotFound);
        }),
      ),
    timeout,
  );
});
