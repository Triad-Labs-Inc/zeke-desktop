import { assert, describe, it } from "@effect/vitest";
import {
  applyWhiteboardCommentAnchorToYDoc,
  collectWhiteboardImageIdsFromYjsUpdate,
  readWhiteboardCommentAnchors,
  whiteboardFromYjsUpdate,
  whiteboardToYjsUpdate,
} from "@zeke/doc-format/whiteboardEditing";
import { Effect } from "effect";
import { afterEach } from "vitest";
import * as Y from "yjs";
import { DocSync } from "../src/main/docs/DocSync.ts";
import { ada } from "./accountsFakes.ts";
import { removeCacheFolders } from "./cacheFakes.ts";
import { docUuid } from "./docsFakes.ts";
import { adaWorld, run, type Setup } from "./docSyncFakes.ts";
import { pngOf } from "./emojiImages.ts";

/** A whiteboard duplicated: a new private one with its own pictures and no comments. */

afterEach(removeCacheFolders);

const picture = "50000000-0000-4000-8000-00000000000a";
const lost = "50000000-0000-4000-8000-00000000000b";
const docId = docUuid(77);

const board = (pictures: ReadonlyArray<string>) => {
  const ydoc = new Y.Doc();
  Y.applyUpdate(
    ydoc,
    whiteboardToYjsUpdate({
      look: "sketchy",
      items: [
        { id: "note", order: "a1", type: "sticky", box: [0, 0, 1, 1], color: "pink", text: "Hi" },
        {
          id: "card",
          order: "a2",
          type: "card",
          box: [0, 0, 300, 200],
          target: { kind: "sheets", docId, range: "A1" },
        },
        ...pictures.map((assetId, index) => ({
          id: `picture${index}`,
          order: `a${index + 3}`,
          type: "picture" as const,
          box: [0, 0, 10, 10] as const,
          assetId,
        })),
      ],
    }),
  );
  return ydoc;
};

const duplicate = (setup: Setup, ydoc: Y.Doc) => {
  const original = setup.routes.addDoc(setup.engine, ada, "Why users leave");
  original.kind = "whiteboard";
  setup.routes.images.set(picture, {
    docId: original.id,
    bytes: pngOf(64, 48),
    type: "image/png",
  });
  return run(setup, () =>
    Effect.gen(function* () {
      const answer = yield* (yield* DocSync).duplicateWhiteboard(
        ada.id,
        setup.engine,
        original.id,
        original.title,
        Y.encodeStateAsUpdate(ydoc),
      );
      return { answer, original };
    }),
  );
};

describe("duplicating a whiteboard", () => {
  it.live("makes a private one with its own pictures, its cards' ids and no comments", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const ydoc = board([picture]);
      applyWhiteboardCommentAnchorToYDoc(ydoc, { itemId: "note" }, "a-comment");
      assert.strictEqual(readWhiteboardCommentAnchors(ydoc).size, 1);
      const { answer, original } = yield* duplicate(setup, ydoc);
      if (answer.status === "error") {
        assert.fail(answer.message);
      }
      assert.isNull(answer.value.notice);
      const copy = setup.routes.docs.find(({ id }) => id === answer.value.doc.id)!;
      assert.deepInclude(copy, { title: "Why users leave (copy)", kind: "whiteboard" });
      const stored = Y.encodeStateAsUpdate(setup.room.ydocOf(copy.id));
      const { look, items } = whiteboardFromYjsUpdate(stored);
      assert.strictEqual(look, "sketchy");
      assert.deepStrictEqual(
        items.map(({ type }) => type),
        ["sticky", "card", "picture"],
      );
      const [kept] = collectWhiteboardImageIdsFromYjsUpdate(stored);
      assert.notStrictEqual(kept, picture);
      assert.strictEqual(setup.routes.images.get(kept!)?.docId, copy.id);
      assert.strictEqual(readWhiteboardCommentAnchors(setup.room.ydocOf(copy.id)).size, 0);
      assert.isFalse(original.deleted);
    }),
  );

  it.live("says when a picture could not come along", () =>
    Effect.gen(function* () {
      const { answer } = yield* duplicate(adaWorld(), board([picture, lost]));
      assert.strictEqual(answer.status, "done");
      assert.match(answer.status === "done" ? answer.value.notice! : "", /^1 picture couldn't/);
    }),
  );

  it.live("leaves nothing behind when the copy cannot be filled", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      setup.room.maxDocBytes = 10;
      const { answer } = yield* duplicate(setup, board([]));
      assert.strictEqual(answer.status, "error");
      const copies = setup.routes.docs.filter(({ title }) => title.endsWith("(copy)"));
      assert.deepStrictEqual(
        copies.map(({ deleted }) => deleted),
        [true],
      );
    }),
  );
});
