import { assert, describe, it } from "@effect/vitest";
import {
  addWhiteboardItems,
  whiteboardFromYjsUpdate,
  whiteboardLookKey,
  whiteboardRootNames,
} from "@zeke/doc-format/whiteboard";
import {
  Doc,
  InvalidWorkspaceRequest,
  type PublishToSpaceRequest,
  SpacePublishImageResult,
  spacePublishImagePath,
  spacePublishPath,
} from "@zeke/shared";
import type { WhiteboardCardTarget } from "@zeke/shared/whiteboard";
import { Effect } from "effect";
import { Base64 } from "effect/encoding";
import * as Y from "yjs";
import type { TestSession } from "./testBetterAuth.ts";
import { send } from "./testDocRoutes.ts";
import { bearer, expectJson, type Team, timeout } from "./testRoutes.ts";
import { withSpace } from "./testSpaceRoutes.ts";

/**
 * Publishing a whiteboard into a Space through the route, against the real
 * local Postgres: whatever a client sends, only what a board's format has
 * reaches the Space, since a private copy's cards hold what one person
 * could open.
 */

const uuid = () => crypto.randomUUID();

const targets: ReadonlyArray<WhiteboardCardTarget> = [
  { kind: "doc", docId: uuid() },
  { kind: "slides", docId: uuid(), slideId: "slide-2" },
  { kind: "sheets", docId: uuid(), sheetId: "sheet-1", range: "B2:C4" },
  { kind: "message", channelId: uuid(), messageId: uuid() },
];

const title = "Marmalade redundancy plan";
const author = "Quillfeather";
const place = "# secret-hiring";
const copiedAt = "2026-12-22T09:30:00.000Z";
const pictureId = "frozen-picture-7";
const besideTarget = "copied beside the target";
const onBoard = "said on the board itself";
const inRoot = "a root of its own";
const deleted = "deleted before publishing";
const hidden = [title, author, place, copiedAt, pictureId, besideTarget, onBoard, inRoot];

const itemsOf = (ydoc: Y.Doc) => ydoc.getMap<Y.Map<unknown>>(whiteboardRootNames.items);

/** The state a changed client might send: copied content in every place one could hide. */
const leakyBoard = (assetId: string) => {
  const ydoc = new Y.Doc();
  ydoc.getMap(whiteboardRootNames.meta).set(whiteboardLookKey, "sketchy");
  const gone = addWhiteboardItems(ydoc, [
    { type: "sticky", box: [0, 0, 90, 90], color: "blue", text: deleted },
  ]);
  itemsOf(ydoc).delete(gone![0]!);
  addWhiteboardItems(ydoc, [
    { id: "note", type: "sticky", box: [0, 0, 90, 90], color: "yellow", text: "Kept words" },
    { id: "photo", type: "picture", box: [0, 200, 64, 32], assetId },
    ...targets.map((target, index) => ({
      id: `card${index}`,
      type: "card" as const,
      box: [index * 400, 400, 300, 140] as const,
      target,
    })),
  ]);
  targets.forEach((target, index) => {
    const card = itemsOf(ydoc).get(`card${index}`)!;
    const body = { kind: "picture", assetId: pictureId, width: 8, height: 8 };
    card.set("frozen", { copiedAt, title, place, author, body });
    card.set("target", { ...target, title: besideTarget });
  });
  itemsOf(ydoc).get("note")!.set("frozen", { title });
  ydoc.getMap(whiteboardRootNames.meta).set("extra", onBoard);
  ydoc.getMap("copied").set("x", inRoot);
  return ydoc;
};

const bodyOf = (requestId: string, ydoc: Y.Doc) =>
  ({
    requestId,
    kind: "whiteboard",
    title: "Why new users leave",
    seed: { snapshot: Base64.encode(Y.encodeStateAsUpdate(ydoc)) },
  }) satisfies PublishToSpaceRequest;

const publish = (team: Team, session: TestSession, spaceId: string, body: unknown) =>
  send(team, session, "POST", spacePublishPath(team.workspaceId, spaceId), body);

const png = () => {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, 64);
  view.setUint32(20, 32);
  return bytes;
};

const stagePicture = (team: Team, session: TestSession, spaceId: string, requestId: string) =>
  Effect.gen(function* () {
    const path = spacePublishImagePath(team.workspaceId, spaceId, requestId, uuid(), "whiteboard");
    const answer = yield* expectJson(
      yield* team.fetch(path, {
        method: "POST",
        headers: { ...bearer(session.token), "content-type": "application/octet-stream" },
        body: png(),
      }),
      200,
      SpacePublishImageResult,
    );
    return "imageId" in answer ? answer.imageId : "";
  });

const storedUpdate = (team: Team, docId: string) => {
  const stored = team.recordedDocRooms.snapshots.get(docId);
  return stored === undefined || stored === "unreachable" || stored === null
    ? assert.fail("The room holds no board.")
    : stored.update;
};

describe("publishing a whiteboard into a Space", () => {
  it.live(
    "stores a card's ids and nothing a private copy froze, on the first try and on a retry",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedDocRooms.keepsSeeds.current = true;
          const requestId = uuid();
          const picture = yield* stagePicture(team, people.editor, spaceId, requestId);
          const body = bodyOf(requestId, leakyBoard(picture));
          const sent = Buffer.from(body.seed.snapshot, "base64");
          // The text of a deleted item is gone from what a Yjs doc encodes.
          for (const secret of hidden) assert.isTrue(sent.includes(secret), secret);

          const doc = yield* expectJson(
            yield* publish(team, people.editor, spaceId, body),
            200,
            Doc,
          );
          const again = yield* expectJson(
            yield* publish(team, people.editor, spaceId, body),
            200,
            Doc,
          );
          assert.strictEqual(again.id, doc.id);

          const update = storedUpdate(team, doc.id);
          for (const secret of [...hidden, deleted]) {
            assert.isFalse(Buffer.from(update).includes(secret), secret);
          }
          const board = whiteboardFromYjsUpdate(update);
          assert.strictEqual(board.look, "sketchy");
          assert.deepStrictEqual(
            board.items.flatMap((item) => (item.type === "card" ? [item.target] : [])),
            targets,
          );
          assert.isTrue(
            board.items.some((item) => item.type === "picture" && item.assetId === picture),
          );
          assert.isTrue(
            board.items.some((item) => item.type === "sticky" && item.text === "Kept words"),
          );
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a board with something on it that does not read, before anything is made",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const unknownType = leakyBoard(uuid());
          itemsOf(unknownType).get("note")!.set("type", "hologram");
          const brokenTarget = leakyBoard(uuid());
          itemsOf(brokenTarget).get("card0")!.set("target", { kind: "doc", docId: title });
          for (const ydoc of [unknownType, brokenTarget]) {
            yield* expectJson(
              yield* publish(team, people.editor, spaceId, bodyOf(uuid(), ydoc)),
              400,
              InvalidWorkspaceRequest,
            );
          }
          assert.strictEqual(team.recordedDocRooms.seeds.length, 0);
        }),
      ),
    timeout,
  );
});
