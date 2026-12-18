import { assert, describe, it } from "@effect/vitest";
import { collectDeckImageIdsFromYjsUpdate } from "@zeke/doc-format/deckMedia";
import {
  applyDeckCommentAnchorToYDoc,
  deckFromYjsUpdate,
  deckRootNames,
  deckToYjsUpdate,
  readDeckCommentAnchors,
} from "@zeke/doc-format/deckEditing";
import { docSendDelayMillis } from "@zeke/doc-sync";
import { Doc } from "@zeke/shared";
import {
  defaultStudioSlideTheme,
  studioSlideHeight,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { newStudioSlideImage } from "@zeke/shared/studioSlidesObjects";
import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { afterEach } from "vitest";
import * as Y from "yjs";
import type { DocSessionEvent } from "../src/docsIpc.ts";
import { DocMediaPictures } from "../src/main/docMediaPictures/DocMediaPictures.ts";
import { DocSync } from "../src/main/docs/DocSync.ts";
import { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import { ada, settle } from "./accountsFakes.ts";
import { removeCacheFolders } from "./cacheFakes.ts";
import type { FakeDoc } from "./docsFakes.ts";
import { adaWorld, gracesDoc, openAsAda, run, type Setup, waitForState } from "./docSyncFakes.ts";
import { pngOf } from "./emojiImages.ts";
import { fakeDoc } from "./fakeDocs.ts";

/**
 * A deck's unsent edits saved as a new private deck after access was
 * removed (`DocSync.saveUnsentDocCopy`, `deckRescuePictures.ts`): the
 * pictures whose bytes this computer holds go to the copy as its own
 * images, and the copy names them; any other keeps its old id, so its
 * frame stays and shows as unavailable, and the answer says so. The old
 * deck's images are never read from the server once access is gone.
 */

afterEach(removeCacheFolders);

const imageA = "50000000-0000-4000-8000-00000000000a";
const imageB = "50000000-0000-4000-8000-00000000000b";

/** A deck of one slide with a picture of each of `imageIds`. */
const deckWithPictures = (imageIds: ReadonlyArray<string>) =>
  deckToYjsUpdate({
    schemaVersion: studioSlidesSchemaVersion,
    width: studioSlideWidth,
    height: studioSlideHeight,
    theme: { ...defaultStudioSlideTheme },
    slides: [
      {
        id: "slide-pictures",
        title: "Pictures",
        elements: imageIds.map((imageId, index) =>
          newStudioSlideImage(`el-picture-${index}`, imageId, { width: 64, height: 48 }),
        ),
      },
    ],
  });

const listedDeck = (doc: FakeDoc): Doc =>
  Schema.decodeSync(Doc)(
    fakeDoc(doc.id, doc.title, {
      kind: "slides",
      spaceId: null,
      ownerId: doc.ownerId,
      ownerName: "Owner",
      isOwner: false,
      isShared: true,
      role: "edit",
    }),
  );

/** The id of the last snapshot's session the window heard. */
const sessionIdOf = (events: ReadonlyArray<DocSessionEvent>) => {
  const snapshot = events.findLast((event) => event.kind === "snapshot");
  if (snapshot?.kind !== "snapshot") throw new Error("No snapshot");
  return snapshot.sessionId;
};

const imageReadsOf = (setup: Setup, doc: FakeDoc) =>
  setup.world.server.requests.filter(
    (request) => request.method === "GET" && request.path.includes(`/docs/${doc.id}/images/`),
  ).length;

/**
 * Grace's deck "Q4 business review", shared with Ada, holding pictures of
 * `imageA` and `imageB`; Ada's window shows those of `shown` (main's
 * memory reads them), adds the pictures as an edit the room never takes,
 * then loses access. Runs `then` with the deck, which saves the edits as
 * a copy unless `rescueStays`.
 */
const rescueWithPictures = (
  shown: ReadonlyArray<string>,
  then: (setup: Setup, deck: FakeDoc) => Effect.Effect<void, never, DocSync | Workspaces>,
  options: {
    readonly otherWorkspace?: (setup: Setup, id: string) => void;
    /** The edit made instead of adding the pictures alone. */
    readonly edit?: Uint8Array;
    /** Whether the edits are still waiting for a rescue after `then`: its copy failed. */
    readonly rescueStays?: boolean;
  } = {},
) =>
  Effect.gen(function* () {
    const setup = adaWorld();
    if (options.otherWorkspace !== undefined) {
      const compilers = setup.world.server.addWorkspace("Compilers", [[ada, "owner"]]);
      options.otherWorkspace(setup, compilers);
    }
    const deck = gracesDoc(setup, "edit");
    deck.kind = "slides";
    for (const [imageId, width] of [
      [imageA, 64],
      [imageB, 32],
    ] as const) {
      setup.routes.images.set(imageId, {
        docId: deck.id,
        bytes: pngOf(width, 48),
        type: "image/png",
      });
    }
    yield* run(setup, (events) =>
      Effect.gen(function* () {
        const docSync = yield* DocSync;
        const pictures = yield* DocMediaPictures;
        setup.room.noAcks = true;
        yield* openAsAda(setup, deck);
        yield* docSync.docsListed(ada.id, setup.engine, [listedDeck(deck)]);
        yield* waitForState(events, "live", (state) => state.status === "live");
        for (const imageId of shown) {
          const answer = yield* pictures.serveImage({
            accountId: ada.id,
            workspaceId: setup.engine,
            docId: deck.id,
            imageId,
          });
          assert.strictEqual(answer.status, "ok");
        }
        yield* docSync.applyLocalUpdate(
          sessionIdOf(events),
          options.edit ?? deckWithPictures([imageA, imageB]),
        );
        yield* settle;
        yield* TestClock.adjust(docSendDelayMillis);
        yield* settle;
        yield* waitForState(events, "one unsent edit", (state) => state.unsentCount === 1);
        setup.room.setRole(deck.id, ada.id, null);
        yield* waitForState(events, "access ended", (state) => state.status === "access-ended");
        setup.room.noAcks = false;
        yield* then(setup, deck);
        yield* options.rescueStays === true
          ? waitForState(events, "rescue kept", (state) => state.hasUnsentRescue)
          : waitForState(events, "no rescue", (state) => !state.hasUnsentRescue);
      }),
    );
  });

/** The docs made since `before`, as `routes.docs` holds them. */
const docsSince = (setup: Setup, before: ReadonlyArray<FakeDoc>) =>
  setup.routes.docs.filter((doc) => !before.includes(doc));

const saveCopy = (setup: Setup, deck: FakeDoc) =>
  Effect.gen(function* () {
    const docSync = yield* DocSync;
    return yield* docSync.saveUnsentDocCopy(ada.id, setup.engine, deck.id, "Q4 business review");
  });

/** The image ids the copy's room holds, in slide order. */
const copyImageIds = (setup: Setup, copyId: string) =>
  collectDeckImageIdsFromYjsUpdate(Y.encodeStateAsUpdate(setup.room.ydocOf(copyId)));

describe("Saving a deck's unsent edits as a new private deck", () => {
  it.effect(
    "uploads the pictures held on this computer as the copy's own images, never reading the old deck",
    () =>
      rescueWithPictures([imageA, imageB], (setup, deck) =>
        Effect.gen(function* () {
          const readsBefore = imageReadsOf(setup, deck);
          const uploadsBefore = setup.routes.uploads.length;
          const saved = yield* (yield* DocSync).saveUnsentDocCopy(
            ada.id,
            setup.engine,
            deck.id,
            "Q4 business review",
          );
          if (saved.status !== "done") throw new Error(saved.message);
          const copy = saved.value.doc;
          assert.strictEqual(copy.kind, "slides");
          assert.isNull(saved.value.notice);
          // Nothing read from the old deck once access was gone.
          assert.strictEqual(imageReadsOf(setup, deck), readsBefore);
          // Each picture's bytes went to the copy, under a new id the copy names.
          assert.deepStrictEqual(
            setup.routes.uploads.slice(uploadsBefore).map((bytes) => Array.from(bytes)),
            [Array.from(pngOf(64, 48)), Array.from(pngOf(32, 48))],
          );
          const ids = copyImageIds(setup, copy.id);
          assert.strictEqual(ids.length, 2);
          for (const id of ids) {
            assert.notInclude([imageA, imageB], id);
            assert.strictEqual(setup.routes.images.get(id)?.docId, copy.id);
          }
        }),
      ),
  );

  it.effect(
    "keeps a picture not held here as it is, still uploads the one held, and says one was not kept",
    () =>
      rescueWithPictures([imageA], (setup, deck) =>
        Effect.gen(function* () {
          const readsBefore = imageReadsOf(setup, deck);
          const uploadsBefore = setup.routes.uploads.length;
          const saved = yield* (yield* DocSync).saveUnsentDocCopy(
            ada.id,
            setup.engine,
            deck.id,
            "Q4 business review",
          );
          if (saved.status !== "done") throw new Error(saved.message);
          assert.strictEqual(
            saved.value.notice,
            "1 picture couldn't be kept in this copy, so it shows as unavailable.",
          );
          // The missing picture was never asked of the server.
          assert.strictEqual(imageReadsOf(setup, deck), readsBefore);
          assert.deepStrictEqual(
            setup.routes.uploads.slice(uploadsBefore).map((bytes) => Array.from(bytes)),
            [Array.from(pngOf(64, 48))],
          );
          const [kept, notKept] = copyImageIds(setup, saved.value.doc.id);
          assert.notStrictEqual(kept, imageA);
          assert.strictEqual(setup.routes.images.get(kept ?? "")?.docId, saved.value.doc.id);
          // Its frame stays on the slide, naming the image the copy does not have.
          assert.strictEqual(notKept, imageB);
        }),
      ),
  );

  it.effect("keeps every picture's frame and says so when none could be uploaded", () =>
    rescueWithPictures([imageA, imageB], (setup, deck) =>
      Effect.gen(function* () {
        setup.routes.storageFull = true;
        const saved = yield* (yield* DocSync).saveUnsentDocCopy(
          ada.id,
          setup.engine,
          deck.id,
          "Q4 business review",
        );
        if (saved.status !== "done") throw new Error(saved.message);
        assert.strictEqual(
          saved.value.notice,
          "2 pictures couldn't be kept in this copy, so they show as unavailable.",
        );
        assert.deepStrictEqual(copyImageIds(setup, saved.value.doc.id), [imageA, imageB]);
      }),
    ),
  );

  it.effect("deletes the copy when its content cannot be stored after its pictures were", () =>
    rescueWithPictures([imageA, imageB], (setup, deck) =>
      Effect.gen(function* () {
        const docsBefore = [...setup.routes.docs];
        const uploadsBefore = setup.routes.uploads.length;
        setup.room.unreadable = true;
        const failed = yield* saveCopy(setup, deck);
        assert.deepStrictEqual(failed, {
          status: "error",
          message: "Zeke could not save a copy. Try again in a moment.",
        });
        assert.strictEqual(setup.routes.uploads.length, uploadsBefore + 2);
        const [emptyCopy] = docsSince(setup, docsBefore);
        assert.isTrue(emptyCopy?.deleted);
        // The edits stay for another try, which saves them.
        setup.room.unreadable = false;
        const saved = yield* saveCopy(setup, deck);
        assert.strictEqual(saved.status, "done");
      }),
    ),
  );

  it.effect(
    "keeps no picture once memory let them go with another workspace, never reading the old deck",
    () => {
      let compilers = "";
      return rescueWithPictures(
        [imageA, imageB],
        (setup, deck) =>
          Effect.gen(function* () {
            const workspaces = yield* Workspaces;
            yield* workspaces.select(ada.id, compilers);
            yield* workspaces.select(ada.id, setup.engine);
            yield* settle;
            const readsBefore = imageReadsOf(setup, deck);
            const uploadsBefore = setup.routes.uploads.length;
            const saved = yield* saveCopy(setup, deck);
            if (saved.status !== "done") throw new Error(saved.message);
            assert.strictEqual(
              saved.value.notice,
              "2 pictures couldn't be kept in this copy, so they show as unavailable.",
            );
            assert.strictEqual(imageReadsOf(setup, deck), readsBefore);
            assert.strictEqual(setup.routes.uploads.length, uploadsBefore);
            assert.deepStrictEqual(copyImageIds(setup, saved.value.doc.id), [imageA, imageB]);
          }),
        {
          otherWorkspace: (_, id) => {
            compilers = id;
          },
        },
      );
    },
  );

  it.effect("keeps the frame of a picture the server refuses as an image, and says so", () =>
    rescueWithPictures([imageA, imageB], (setup, deck) =>
      Effect.gen(function* () {
        setup.routes.imagesRefused = 1;
        const saved = yield* saveCopy(setup, deck);
        if (saved.status !== "done") throw new Error(saved.message);
        assert.strictEqual(
          saved.value.notice,
          "1 picture couldn't be kept in this copy, so it shows as unavailable.",
        );
        const [refused, kept] = copyImageIds(setup, saved.value.doc.id);
        assert.strictEqual(refused, imageA);
        assert.notStrictEqual(kept, imageB);
        assert.strictEqual(setup.routes.images.get(kept ?? "")?.docId, saved.value.doc.id);
      }),
    ),
  );

  it.effect(
    "leaves the old deck's comment anchors out of the copy, keeping its slides and pictures",
    () => {
      const commentId = "c0ffee00-1111-4222-8333-444444444444";
      const slideCommentId = "c0ffee00-5555-4666-8777-888888888888";
      const ydoc = new Y.Doc();
      Y.applyUpdate(ydoc, deckWithPictures([imageA, imageB]));
      for (const [anchor, id] of [
        [{ slideId: "slide-pictures", elementId: "el-picture-0" }, commentId],
        [{ slideId: "slide-pictures" }, slideCommentId],
      ] as const) {
        assert.isNotNull(applyDeckCommentAnchorToYDoc(ydoc, anchor, id));
      }
      const edit = Y.encodeStateAsUpdate(ydoc);
      assert.strictEqual(readDeckCommentAnchors(ydoc).size, 2);
      return rescueWithPictures(
        [imageA, imageB],
        (setup, deck) =>
          Effect.gen(function* () {
            const saved = yield* saveCopy(setup, deck);
            if (saved.status !== "done") throw new Error(saved.message);
            const copied = Y.encodeStateAsUpdate(setup.room.ydocOf(saved.value.doc.id));
            const copy = new Y.Doc();
            Y.applyUpdate(copy, copied);
            assert.isFalse(copy.share.has(deckRootNames.commentAnchors));
            for (const id of [commentId, slideCommentId]) {
              assert.isFalse(Buffer.from(copied).toString("latin1").includes(id));
            }
            assert.deepStrictEqual(
              deckFromYjsUpdate(copied).slides.map((slide) =>
                slide.elements.map((each) => each.id),
              ),
              [["el-picture-0", "el-picture-1"]],
            );
            // Both pictures still went to the copy as its own images.
            const ids = copyImageIds(setup, saved.value.doc.id);
            assert.strictEqual(ids.length, 2);
            for (const id of ids) {
              assert.strictEqual(setup.routes.images.get(id)?.docId, saved.value.doc.id);
            }
          }),
        { edit },
      );
    },
  );

  it.effect(
    "fails, making no copy, when the deck's anchors cannot be left out of the edits",
    () => {
      // A second anchor of one writer without its first: Yjs keeps it waiting,
      // comment id and all, so the edits cannot be read without it.
      const ydoc = new Y.Doc();
      Y.applyUpdate(ydoc, deckWithPictures([imageA, imageB]));
      const commentId = "c0ffee00-9999-4aaa-8bbb-cccccccccccc";
      assert.isNotNull(applyDeckCommentAnchorToYDoc(ydoc, { slideId: "slide-pictures" }, "first"));
      const afterFirst = Y.encodeStateVector(ydoc);
      assert.isNotNull(
        applyDeckCommentAnchorToYDoc(ydoc, { slideId: "slide-pictures" }, commentId),
      );
      const edit = Y.encodeStateAsUpdate(ydoc, afterFirst);
      ydoc.destroy();
      return rescueWithPictures(
        [imageA, imageB],
        (setup, deck) =>
          Effect.gen(function* () {
            const docsBefore = [...setup.routes.docs];
            const uploadsBefore = setup.routes.uploads.length;
            const failed = yield* saveCopy(setup, deck);
            assert.deepStrictEqual(failed, {
              status: "error",
              message: "Zeke could not save a copy. Try again in a moment.",
            });
            assert.deepStrictEqual(docsSince(setup, docsBefore), []);
            assert.strictEqual(setup.routes.uploads.length, uploadsBefore);
          }),
        { edit, rescueStays: true },
      );
    },
  );
});
