import { assert, describe, it } from "@effect/vitest";
import {
  addWhiteboardItems,
  collectWhiteboardImageIdsFromYjsUpdate,
  moveWhiteboardItems,
  readWhiteboardFromYDoc,
  setWhiteboardLook,
  whiteboardFromYjsUpdate,
} from "@zeke/doc-format/whiteboardEditing";
import { docSendDelayMillis } from "@zeke/doc-sync";
import { Doc } from "@zeke/shared";
import type { DocBoardCursor } from "@zeke/shared/docSyncProtocol";
import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { afterEach } from "vitest";
import * as Y from "yjs";
import type { DocSessionEvent } from "../src/docsIpc.ts";
import { DocMediaPictures } from "../src/main/docMediaPictures/DocMediaPictures.ts";
import { DocSync } from "../src/main/docs/DocSync.ts";
import { newSpaceDocRequest } from "../src/main/docs/newSpaceDocs.ts";
import { ada, grace, settle } from "./accountsFakes.ts";
import { removeCacheFolders } from "./cacheFakes.ts";
import type { FakeDoc } from "./docsFakes.ts";
import {
  adaWorld,
  cachedDoc,
  gracesDoc,
  openAsAda,
  run,
  type Setup,
  waitForState,
} from "./docSyncFakes.ts";
import { pngOf } from "./emojiImages.ts";
import { fakeDoc } from "./fakeDocs.ts";
import { waitUntil } from "./liveFakes.ts";

/**
 * A whiteboard in main: how a new one starts, its sync over the real
 * `DocSync` and the fake room (offline edits, closing, a rescue with its
 * pictures), and what of a person's place on it reaches the others.
 */

afterEach(removeCacheFolders);

const sticky = (id: string, text: string, x = 0) => ({
  id,
  type: "sticky" as const,
  box: [x, 0, 200, 200] as const,
  color: "yellow" as const,
  text,
});

const textsOf = (ydoc: Y.Doc) =>
  readWhiteboardFromYDoc(ydoc).items.map((item) => ("text" in item ? item.text : item.type));

const listedBoard = (doc: FakeDoc, role: "view" | "comment" | "edit" = "edit"): Doc =>
  Schema.decodeSync(Doc)(
    fakeDoc(doc.id, doc.title, {
      kind: "whiteboard",
      spaceId: null,
      ownerId: doc.ownerId,
      ownerName: "Owner",
      isOwner: false,
      isShared: true,
      role,
    }),
  );

/** The window's copy of the open board: the events make it, and `send` sends what changed in it. */
const windowOn = (events: ReadonlyArray<DocSessionEvent>, sessionId: string) => {
  const ydoc = new Y.Doc();
  const outbox: Array<Uint8Array> = [];
  let taken = 0;
  ydoc.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== "main") outbox.push(update);
  });
  return {
    ydoc,
    catchUp: () => {
      for (const event of events.slice(taken)) {
        if (event.kind === "snapshot" || event.kind === "update") {
          Y.applyUpdate(ydoc, event.update, "main");
        }
      }
      taken = events.length;
    },
    /** Hands main every edit made since, without waiting for anything. */
    hand: Effect.gen(function* () {
      const docSync = yield* DocSync;
      for (const update of outbox.splice(0)) yield* docSync.applyLocalUpdate(sessionId, update);
    }),
  };
};

const sent = Effect.gen(function* () {
  yield* settle;
  yield* TestClock.adjust(docSendDelayMillis);
  yield* settle;
});

const boardOf = (setup: Setup) => {
  const doc = gracesDoc(setup, "edit");
  doc.kind = "whiteboard";
  return doc;
};

const openBoard = (setup: Setup, events: ReadonlyArray<DocSessionEvent>, doc: FakeDoc) =>
  Effect.gen(function* () {
    const { sessionId } = yield* openAsAda(setup, doc);
    yield* (yield* DocSync).docsListed(ada.id, setup.engine, [listedBoard(doc)]);
    yield* waitForState(events, "live", (state) => state.status === "live" && state.synced);
    const window = windowOn(events, sessionId);
    window.catchUp();
    return { sessionId, window };
  });

describe("A new whiteboard in a Space", () => {
  it("is Untitled whiteboard, empty and Clean, and its copy is not an empty one", () => {
    const request = newSpaceDocRequest("whiteboard");
    assert.strictEqual(request.title, "Untitled whiteboard");
    assert.strictEqual(request.kind, "whiteboard");
    const bytes = Buffer.from(request.seed?.snapshot ?? "", "base64");
    assert.include(whiteboardFromYjsUpdate(bytes), { look: "clean", unreadable: 0 });
    assert.deepStrictEqual(whiteboardFromYjsUpdate(bytes).items, []);
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, bytes);
    assert.isAbove(ydoc.store.clients.size, 0);
  });
});

describe("An open whiteboard's sync", () => {
  it.effect("keeps what is drawn offline, and merges it with others' once back", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const doc = boardOf(setup);
      yield* run(setup, (events) =>
        Effect.gen(function* () {
          const { window } = yield* openBoard(setup, events, doc);
          addWhiteboardItems(window.ydoc, [sticky("a", "Setup takes 40 minutes")]);
          yield* window.hand;
          yield* sent;
          const peer = setup.room.peer(doc.id, grace.id);
          yield* waitUntil("Grace has the sticky", () => textsOf(peer.ydoc).length === 1);

          setup.room.hang = true;
          setup.room.closeAll(doc.id, 1006);
          yield* settle;
          moveWhiteboardItems(window.ydoc, ["a"], 400, 0);
          addWhiteboardItems(window.ydoc, [sticky("b", "Drawn offline", 800)]);
          yield* window.hand;
          yield* sent;
          assert.deepStrictEqual(textsOf(peer.ydoc), ["Setup takes 40 minutes"]);
          assert.isAbove((yield* cachedDoc(setup, doc)).unsent.length, 0);
          addWhiteboardItems(peer.ydoc, [sticky("c", "Grace's", -400)]);
          setWhiteboardLook(peer.ydoc, "sketchy");

          setup.room.hang = false;
          yield* TestClock.adjust("16 seconds");
          yield* settle;
          yield* TestClock.adjust("5 seconds");
          const room = setup.room.ydocOf(doc.id);
          yield* waitUntil("everything in the room", () => textsOf(room).length === 3);
          yield* waitForState(events, "all saved", (state) => state.unsentCount === 0);
          yield* waitUntil("Grace's sticky here", () => {
            window.catchUp();
            return textsOf(window.ydoc).length === 3;
          });
          const board = readWhiteboardFromYDoc(window.ydoc);
          assert.strictEqual(board.look, "sketchy");
          const moved = board.items.find((item) => item.id === "a");
          assert.deepStrictEqual(
            moved?.type === "sticky" ? [...moved.box] : null,
            [400, 0, 200, 200],
          );
          assert.deepStrictEqual(readWhiteboardFromYDoc(room), board);
        }),
      );
    }),
  );

  it.effect("keeps an edit handed over just before the board closes, or another opens", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const doc = boardOf(setup);
      yield* run(setup, (events) =>
        Effect.gen(function* () {
          const { window } = yield* openBoard(setup, events, doc);
          setup.room.noAcks = true;
          addWhiteboardItems(window.ydoc, [sticky("a", "The last thing drawn")]);
          yield* window.hand;
          // At once, with nothing sent yet.
          yield* openAsAda(setup, setup.notes);
          assert.isAbove((yield* cachedDoc(setup, doc)).unsent.length, 0);
          setup.room.noAcks = false;
          const again = yield* openAsAda(setup, doc);
          assert.deepStrictEqual(
            whiteboardFromYjsUpdate(again.snapshot).items.map((item) => item.id),
            ["a"],
          );
          yield* waitUntil(
            "the room has it",
            () => textsOf(setup.room.ydocOf(doc.id))[0] === "The last thing drawn",
          );
        }),
      );
    }),
  );

  it.effect(
    "saves edits kept after access ended as a new private whiteboard, with its pictures",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const doc = boardOf(setup);
        const held = "50000000-0000-4000-8000-00000000000a";
        const notHeld = "50000000-0000-4000-8000-00000000000b";
        for (const imageId of [held, notHeld]) {
          setup.routes.images.set(imageId, {
            docId: doc.id,
            bytes: pngOf(64, 48),
            type: "image/png",
          });
        }
        yield* run(setup, (events) =>
          Effect.gen(function* () {
            const { window } = yield* openBoard(setup, events, doc);
            const docSync = yield* DocSync;
            const place = { accountId: ada.id, workspaceId: setup.engine, docId: doc.id };
            const shown = yield* (yield* DocMediaPictures).serveImage({ ...place, imageId: held });
            assert.strictEqual(shown.status, "ok");
            setup.room.noAcks = true;
            addWhiteboardItems(window.ydoc, [
              { id: "p", type: "picture", box: [0, 0, 64, 48], assetId: held },
              { id: "q", type: "picture", box: [100, 0, 64, 48], assetId: notHeld },
            ]);
            yield* window.hand;
            yield* sent;
            yield* waitForState(events, "unsent", (state) => state.unsentCount > 0);
            setup.room.setRole(doc.id, ada.id, null);
            yield* waitForState(events, "access ended", (state) => state.status === "access-ended");
            setup.room.noAcks = false;

            const saved = yield* docSync.saveUnsentDocCopy(ada.id, setup.engine, doc.id, "Plan");
            if (saved.status !== "done") throw new Error(saved.message);
            assert.strictEqual(saved.value.doc.kind, "whiteboard");
            assert.isFalse(saved.value.doc.isShared);
            assert.strictEqual(
              saved.value.notice,
              "1 picture couldn't be kept in this copy, so it shows as unavailable.",
            );
            const ids = collectWhiteboardImageIdsFromYjsUpdate(
              Y.encodeStateAsUpdate(setup.room.ydocOf(saved.value.doc.id)),
            );
            assert.strictEqual(ids.length, 2);
            assert.include(ids, notHeld);
            const kept = ids.find((id) => id !== notHeld) ?? "";
            assert.notStrictEqual(kept, held);
            assert.strictEqual(setup.routes.images.get(kept)?.docId, saved.value.doc.id);
          }),
        );
      }),
  );
});

/** What each place this window sent the room says of the board. */
const boardFrames = (setup: Setup, docId: string) =>
  (setup.room.openSockets(docId)[0]?.received ?? []).flatMap((frame) =>
    typeof frame !== "string" && frame.kind === "Cursor" ? [frame.board] : [],
  );

describe("A person's place on a whiteboard", () => {
  const dragging: DocBoardCursor = {
    pointer: { x: 10, y: 20 },
    itemIds: ["a"],
    drag: { dx: 5, dy: 6 },
    stroke: null,
  };

  it.effect("goes with its drag for an editor, and is cleared when they leave", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const doc = boardOf(setup);
      yield* run(setup, (events) =>
        Effect.gen(function* () {
          const { sessionId } = yield* openBoard(setup, events, doc);
          const docSync = yield* DocSync;
          yield* docSync.sendCursor(sessionId, { kind: "board", board: dragging });
          yield* waitUntil("the drag sent", () => boardFrames(setup, doc.id).length === 1);
          assert.deepStrictEqual(boardFrames(setup, doc.id), [dragging]);
          yield* docSync.sendCursor(sessionId, null);
          yield* waitUntil("the place cleared", () => boardFrames(setup, doc.id).length === 2);
          assert.isUndefined(boardFrames(setup, doc.id)[1]);
        }),
      );
    }),
  );

  for (const role of ["comment", "view"] as const) {
    it.effect(
      role === "view" ? "never goes for a viewer" : "goes without the drag for a commenter",
      () =>
        Effect.gen(function* () {
          const setup = adaWorld();
          const doc = boardOf(setup);
          doc.access.set(ada.id, role);
          yield* run(setup, (events) =>
            Effect.gen(function* () {
              const { sessionId } = yield* openBoard(setup, events, doc);
              yield* (yield* DocSync).sendCursor(sessionId, { kind: "board", board: dragging });
              yield* settle;
              assert.deepStrictEqual(
                boardFrames(setup, doc.id),
                role === "view" ? [] : [{ ...dragging, drag: null }],
              );
            }),
          );
        }),
    );
  }
});
