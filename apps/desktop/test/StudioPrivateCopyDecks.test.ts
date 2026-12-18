import { assert, describe, it } from "@effect/vitest";
import {
  applyDeckCommentAnchorToYDoc,
  collectDeckImageIdsFromYjsUpdate,
  deckCommentTextRange,
  deckFromYjsUpdate,
  deckRootNames,
  deckToYjsUpdate,
  readDeckCommentAnchors,
} from "@zeke/doc-format/deckEditing";
import { PublishToSpaceRequest } from "@zeke/shared";
import { docStartFormatVersion } from "@zeke/shared/docRules";
import {
  studioAgentDocumentKinds,
  type StudioDocumentAssetRef,
} from "@zeke/shared/studioDocumentContracts";
import {
  extractSlidesDeckFromEnvelope,
  type StudioSlidesDeck,
  studioSlideHeight,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { newStudioSlideFromLayout } from "@zeke/shared/studioSlidesLayouts";
import { newStudioSlideImage, newStudioSlideTextBox } from "@zeke/shared/studioSlidesObjects";
import { Effect, Schema } from "effect";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import * as Y from "yjs";
import { makeSpacesApi } from "../src/main/serverApi/spacesApi.ts";
import { makeServerApiTransport } from "../src/main/serverApi/transport.ts";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { StudioStoreIOError } from "../src/main/studio/store/studioStoreErrors.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { makeStudioPrivateCopier } from "../src/main/studio/studioPrivateCopy.ts";
import {
  convertForPrivateCopy,
  type ImportedPrivateCopyImage,
  privateCopyImageIds,
} from "../src/main/studio/studioPrivateCopyConverters.ts";
import {
  makeStudioPublisher,
  makeStudioSourceDeps,
  type StudioPublisherDeps,
} from "../src/main/studio/studioPublish.ts";
import type { StudioPrivateCopyRequest } from "../src/studioPrivateCopyIpc.ts";
import {
  studioPrivateCopyKindOf,
  studioPrivateCopyNotices,
} from "../src/studioPrivateCopyKinds.ts";
import { cleanupTempDirs } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA, wsAId } from "./studioServiceTestHelpers.ts";
import {
  everyObjectNotes,
  everyObjectPictureBytes,
  makeEveryObjectDeck,
} from "./studioSlidesEveryObject.ts";

afterEach(cleanupTempDirs);

/**
 * Taking a private copy of a Space deck into Studio (#452, board E30):
 * the deck's slides, objects, notes, layouts, theme and pictures land in
 * Studio's library as an ordinary Studio deck, with where it came from;
 * its comment anchors and history never do, and a picture that cannot be
 * downloaded fails the whole copy with nothing left behind. The last test
 * publishes a Studio deck holding every kind of object through the real
 * publisher and copies it back through the real copier.
 */

const spaceDocId = "6f1c2b8e-1d4a-4e7b-9c3a-2b5d8e9f0a22";
const photoId = "11111111-1111-4111-8111-111111111111";
const backdropId = "22222222-2222-4222-8222-222222222222";

/** A PNG's signature and `IHDR` chunk, `width` by `height`, and `tag` after it. */
const png = (width: number, height: number, tag = "") => {
  const bytes = new Uint8Array(33 + tag.length);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  bytes.set(new TextEncoder().encode(tag), 33);
  return bytes;
};

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** `deck` with each picture's id (a background's, an image object's) replaced by `idOf`'s. */
const withPictureIds = (
  deck: StudioSlidesDeck,
  idOf: (id: string) => string,
): StudioSlidesDeck => ({
  ...deck,
  slides: deck.slides.map((slide) => ({
    ...slide,
    ...(slide.background?.assetId === undefined
      ? {}
      : { background: { ...slide.background, assetId: idOf(slide.background.assetId) } }),
    elements: slide.elements.map((element) =>
      element.kind === "image" ? { ...element, assetId: idOf(element.assetId) } : element,
    ),
  })),
});

/** A Space deck: a titled slide over a picture, a picture object, and notes. */
const spaceDeck = (ids: {
  readonly photo: string;
  readonly backdrop: string;
}): StudioSlidesDeck => {
  const cover = newStudioSlideFromLayout("title", "slide-cover", makeEveryObjectDeck().theme);
  return {
    schemaVersion: studioSlidesSchemaVersion,
    width: studioSlideWidth,
    height: studioSlideHeight,
    theme: makeEveryObjectDeck().theme,
    slides: [
      {
        ...cover,
        background: { assetId: ids.backdrop },
        notes: "Start with the cover.",
        elements: [
          { ...newStudioSlideTextBox("el-title"), paragraphs: [{ runs: [{ text: "Q4 review" }] }] },
          ...cover.elements,
        ],
      },
      {
        id: "slide-photo",
        notes: "Mention where the photo was taken.",
        elements: [
          {
            ...newStudioSlideImage("el-photo", ids.photo, { width: 400, height: 300 }),
            borderRadius: 16,
          },
        ],
      },
    ],
  };
};

/** The paragraphs of a text box in a deck's Yjs document. */
const paragraphsOf = (ydoc: Y.Doc, slideId: string, elementId: string) => {
  const slide = ydoc.getMap<Y.Map<Y.Map<Y.Map<unknown>>>>(deckRootNames.slides).get(slideId);
  const text = slide?.get("elements")?.get(elementId)?.get("paragraphs");
  if (!(text instanceof Y.Text)) throw new Error("No text box.");
  return text;
};

/**
 * `state` with a comment anchored on its first slide, on an object of it,
 * and on a range of `textBox`'s text, as the doc room writes them.
 */
const withCommentAnchors = (
  state: Uint8Array,
  textBox: { readonly slideId: string; readonly elementId: string },
): Uint8Array => {
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, state);
  const deck = deckFromYjsUpdate(state);
  const first = deck.slides[0]!;
  const anchors = [
    applyDeckCommentAnchorToYDoc(ydoc, { slideId: first.id }, "comment-MARKER-slide"),
    applyDeckCommentAnchorToYDoc(
      ydoc,
      { slideId: first.id, elementId: first.elements[0]!.id },
      "comment-MARKER-object",
    ),
    applyDeckCommentAnchorToYDoc(
      ydoc,
      {
        ...textBox,
        range: deckCommentTextRange(paragraphsOf(ydoc, textBox.slideId, textBox.elementId), 0, 4),
      },
      "comment-MARKER-text",
    ),
  ];
  if (anchors.some((anchor) => anchor === null)) throw new Error("An anchor was refused.");
  assert.strictEqual(readDeckCommentAnchors(ydoc).size, 3);
  return Y.encodeStateAsUpdate(ydoc);
};

const takeRequest = (state: Uint8Array): StudioPrivateCopyRequest => ({
  expectedScope: scopeA,
  docId: spaceDocId,
  docKind: "slides",
  title: "Q4 business review",
  spaceId: "space-q1",
  spaceName: "Q1 planning",
  state,
});

/** Every regular file under `root`, relative to it. */
const filesUnder = (root: string): ReadonlyArray<string> => {
  const found: Array<string> = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) found.push(path.relative(root, full));
    }
  };
  if (fs.existsSync(root)) walk(root);
  return found.toSorted();
};

/** A copier over the real Studio whose server answers `images` by Space image id. */
const makeCopier = (images: ReadonlyMap<string, Uint8Array | null>, reads: Array<string> = []) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const store = yield* StudioStore;
    return makeStudioPrivateCopier({
      studio,
      store,
      now: () => new Date("2026-12-18T12:00:00.000Z"),
      tokenFor: () => Effect.succeed({ found: true, token: "session-token-secret" } as const),
      readImage: (_token, workspaceId, docId, imageId) =>
        Effect.sync(() => {
          reads.push(`${workspaceId} ${docId} ${imageId}`);
          return images.get(imageId) ?? null;
        }),
    });
  });

/** What a failed copy must leave as it was: the library's files, where copies came from, and the disk. */
const studioState = (studioRoot: string) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    const files = yield* store.listLibraryFiles(scopeA);
    return {
      files: files.map((file) => file.fileId).toSorted(),
      copiedFrom: yield* store.listCopiedFrom(scopeA, 100),
      disk: filesUnder(studioRoot),
    };
  });

/** The deck a saved copy holds, and each of its pictures' bytes by asset id. */
const readCopy = (fileId: string) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const read = yield* studio.readDocument({ fileId, expectedScope: scopeA });
    if (!read.ok) return yield* Effect.die(new Error(read.message));
    const deck = extractSlidesDeckFromEnvelope(read.data.document);
    if (deck === null) return yield* Effect.die(new Error("The copy is not a Studio deck."));
    const bytesOf = new Map<string, Uint8Array>();
    for (const asset of read.data.document.assets) {
      const stored = yield* studio.readLibraryDocImage({
        expectedScope: scopeA,
        libraryFileId: asset.libraryFileId,
      });
      if (!stored.ok || stored.data === null) {
        return yield* Effect.die(new Error("A picture is not in the library."));
      }
      bytesOf.set(asset.assetId, stored.data);
    }
    return { read: read.data, deck, bytesOf };
  });

describe("A Space deck's private copy body", () => {
  it("is a deck kind, in E30's words, that agents can edit", () => {
    const kind = studioPrivateCopyKindOf("slides");
    assert.strictEqual(kind?.studioKind, "slides");
    assert.strictEqual(kind?.noun, "deck");
    assert.strictEqual(kind?.agentsCanEdit, true);
    assert.strictEqual(kind?.copiedCount?.(12), "All 12 slides, speaker notes and pictures");
    assert.isTrue((studioAgentDocumentKinds as ReadonlyArray<string>).includes("slides"));
  });

  it("names each picture by the asset it was imported as, and holds no comment anchor", () => {
    const original = spaceDeck({ photo: photoId, backdrop: backdropId.toUpperCase() });
    const state = withCommentAnchors(deckToYjsUpdate(original), {
      slideId: "slide-cover",
      elementId: "el-title",
    });
    // Comments sit in the state; the pictures are the slides' own, each once.
    assert.deepStrictEqual(privateCopyImageIds("slides", state), [backdropId, photoId]);
    const imported = new Map<string, ImportedPrivateCopyImage>([
      [
        photoId,
        {
          assetId: "asset-photo",
          libraryFileId: "lib-photo",
          mimeType: "image/png",
          width: 4,
          height: 4,
        },
      ],
      [
        backdropId,
        {
          assetId: "asset-backdrop",
          libraryFileId: "lib-backdrop",
          mimeType: "image/png",
          width: 8,
          height: 4,
        },
      ],
    ]);
    const body = convertForPrivateCopy("slides", state, imported);
    assert.isTrue(body.ok);
    if (!body.ok) return;
    assert.deepStrictEqual(body.assets, [
      { assetId: "asset-backdrop", libraryFileId: "lib-backdrop", mimeType: "image/png" },
      { assetId: "asset-photo", libraryFileId: "lib-photo", mimeType: "image/png" },
    ]);
    const expected = withPictureIds(original, (id) =>
      id.toLowerCase() === photoId ? "asset-photo" : "asset-backdrop",
    );
    assert.deepStrictEqual(body.initialBody, { deck: expected });
    const text = JSON.stringify(body.initialBody);
    assert.notInclude(text, "MARKER");
    assert.notInclude(text, deckRootNames.commentAnchors);
  });

  it("is refused for a missing picture, no slides, or bytes that are not a deck", () => {
    const state = deckToYjsUpdate(spaceDeck({ photo: photoId, backdrop: backdropId }));
    const onlyPhoto = new Map<string, ImportedPrivateCopyImage>([
      [photoId, { assetId: "a", libraryFileId: "l", mimeType: "image/png", width: 1, height: 1 }],
    ]);
    assert.isFalse(convertForPrivateCopy("slides", state, onlyPhoto).ok);
    const empty = deckToYjsUpdate({
      ...spaceDeck({ photo: photoId, backdrop: backdropId }),
      slides: [],
    });
    assert.isFalse(convertForPrivateCopy("slides", empty).ok);
    assert.deepStrictEqual(privateCopyImageIds("slides", empty), []);
    assert.isFalse(convertForPrivateCopy("slides", Y.encodeStateAsUpdate(new Y.Doc())).ok);
    assert.isFalse(convertForPrivateCopy("slides", new Uint8Array([1, 2, 3])).ok);
  });
});

describe("Taking a private copy of a Space deck into Studio", () => {
  it.effect(
    "copies its slides, notes and pictures into the library, with where it came from, and no comments",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const photo = png(4, 4, "photo");
          const backdrop = png(8, 4, "backdrop");
          const original = spaceDeck({ photo: photoId, backdrop: backdropId });
          const state = withCommentAnchors(deckToYjsUpdate(original), {
            slideId: "slide-cover",
            elementId: "el-title",
          });
          const reads: Array<string> = [];
          const copier = yield* makeCopier(
            new Map([
              [photoId, photo],
              [backdropId, backdrop],
            ]),
            reads,
          );
          const answer = yield* copier.take(takeRequest(state));
          assert.strictEqual(answer.status, "saved", JSON.stringify(answer));
          if (answer.status !== "saved") return;
          assert.strictEqual(answer.displayName, "Q4-business-review.slides.json");
          // The only call to the server: reading each picture, once, as any member can.
          assert.deepStrictEqual(
            reads.toSorted(),
            [
              `${wsAId} ${spaceDocId} ${photoId}`,
              `${wsAId} ${spaceDocId} ${backdropId}`,
            ].toSorted(),
          );

          const copy = yield* readCopy(answer.fileId);
          assert.strictEqual(copy.read.document.kind, "slides");
          assert.strictEqual(copy.read.document.title, "Q4 business review");
          const bytesOf = (id: string) => sha256(copy.bytesOf.get(id) ?? new Uint8Array());
          const byBytes = new Map([
            [photoId, sha256(photo)],
            [backdropId, sha256(backdrop)],
          ]);
          assert.deepStrictEqual(
            withPictureIds(copy.deck, bytesOf),
            withPictureIds(original, (id) => byBytes.get(id) ?? "missing"),
          );
          assert.strictEqual(copy.deck.slides[1]?.notes, "Mention where the photo was taken.");

          // Nothing of the Space's comments, anywhere on disk.
          for (const file of filesUnder(harness.studioRoot)) {
            const text = fs.readFileSync(path.join(harness.studioRoot, file), "latin1");
            assert.notInclude(text, "MARKER", file);
          }
          const versions = yield* store.listLibraryFileVersions(scopeA, answer.fileId);
          assert.strictEqual(versions.length, 1);

          // An ordinary library file, its pictures beside it, with where it came from.
          const listed = (yield* store.listLibraryFiles(scopeA)).map((file) => file.displayName);
          assert.sameMembers(listed, [
            "Q4-business-review.slides.json",
            "image-1.png",
            "image-2.png",
          ]);
          assert.deepStrictEqual(yield* copier.copiedFrom(answer.fileId, scopeA), {
            docId: spaceDocId,
            spaceId: "space-q1",
            spaceName: "Q1 planning",
            title: "Q4 business review",
            copiedAt: "2026-12-18T12:00:00.000Z",
          });

          // Studio's document ops, which chats and agents use, change it.
          const changed = { ...copy.deck, slides: copy.deck.slides.toReversed() };
          const patched = yield* studio.patchDocument({
            fileId: answer.fileId,
            expectedBaseVersionId: copy.read.version.versionId,
            ops: [{ op: "replace_body", body: { deck: changed } }],
          });
          assert.isTrue(patched.ok, patched.ok ? "" : patched.message);
          const after = yield* readCopy(answer.fileId);
          assert.deepStrictEqual(
            after.deck.slides.map((slide) => slide.id),
            ["slide-photo", "slide-cover"],
          );
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("a picture that cannot be downloaded fails the whole copy and leaves nothing", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const state = withCommentAnchors(
          deckToYjsUpdate(spaceDeck({ photo: photoId, backdrop: backdropId })),
          { slideId: "slide-cover", elementId: "el-title" },
        );
        const before = yield* studioState(harness.studioRoot);
        for (const images of [
          new Map([[backdropId, png(8, 4)]]),
          new Map([
            [backdropId, png(8, 4)],
            [photoId, new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>")],
          ]),
        ]) {
          const copier = yield* makeCopier(images);
          assert.deepStrictEqual(yield* copier.take(takeRequest(state)), {
            status: "failed",
            reason: "failed",
            message: studioPrivateCopyNotices.imagesUnavailable,
          });
        }
        assert.deepStrictEqual(yield* studioState(harness.studioRoot), before);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("a deck whose save fails after its pictures were added takes them away again", () =>
    Effect.gen(function* () {
      let commits = 0;
      const harness = makeStudioHarness({
        wrapStore: (real) => ({
          commitLibraryFileWithVersion: (scope, input) => {
            commits += 1;
            // The two pictures are added; the deck's own save fails.
            return commits >= 3
              ? Effect.fail(
                  new StudioStoreIOError({
                    dbPath: "studio.sqlite",
                    operation: "commit_library_file",
                    code: "SQLITE_FULL",
                  }),
                )
              : real.commitLibraryFileWithVersion(scope, input);
          },
        }),
      });
      yield* Effect.gen(function* () {
        const before = yield* studioState(harness.studioRoot);
        const copier = yield* makeCopier(
          new Map([
            [photoId, png(4, 4, "photo")],
            [backdropId, png(8, 4, "backdrop")],
          ]),
        );
        const answer = yield* copier.take(
          takeRequest(deckToYjsUpdate(spaceDeck({ photo: photoId, backdrop: backdropId }))),
        );
        assert.strictEqual(answer.status, "failed");
        assert.isAtLeast(commits, 3);
        assert.deepStrictEqual(yield* studioState(harness.studioRoot), before);
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});

/* The full round trip: publish a Studio deck, then copy the Space's deck back. */

const spaceId = "space-q1";
const requestId = "6d1f6f0e-3c7b-4d8e-9f2a-1b5c7d9e0a33";
const decodeSent = Schema.decodeUnknownSync(PublishToSpaceRequest, { onExcessProperty: "error" });

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

/** The data of a Studio answer, or a defect when it failed. */
const okOrDie = <A, R>(
  answer: Effect.Effect<
    { readonly ok: true; readonly data: A } | { readonly ok: false; readonly message: string },
    never,
    R
  >,
) =>
  Effect.flatMap(answer, (result) =>
    result.ok ? Effect.succeed(result.data) : Effect.die(new Error(result.message)),
  );

/** A fake server: staging keeps each picture's bytes under the id it answers; publishing a doc. */
const makeServer = () => {
  const staged = new Map<string, Uint8Array>();
  const seeds: Array<Uint8Array> = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (init?.method === "DELETE") return new Response(null, { status: 204 });
    if (url.pathname.includes("/images/")) {
      const imageId = crypto.randomUUID();
      staged.set(imageId, init?.body instanceof Uint8Array ? init.body : new Uint8Array());
      return json({ _tag: "SpacePublishImageStaged", imageId });
    }
    const sent = decodeSent(JSON.parse(typeof init?.body === "string" ? init.body : ""));
    seeds.push(new Uint8Array(Buffer.from(sent.seed.snapshot, "base64")));
    return json({
      _tag: "Doc",
      id: spaceDocId,
      kind: "slides",
      spaceId,
      title: sent.title ?? "",
      ownerId: "user-ada",
      ownerName: "Ada",
      isOwner: true,
      isShared: true,
      hasPublicLink: false,
      role: "edit",
      folderId: null,
      sharedChannelIds: [],
      sharedChannels: [],
      sharedPeople: [],
      formatVersion: docStartFormatVersion,
      createdAt: "2026-12-18T10:00:00.000Z",
      updatedAt: "2026-12-18T10:00:00.000Z",
      editedAt: "2026-12-18T10:00:00.000Z",
    });
  };
  const api = makeSpacesApi(
    makeServerApiTransport({ serverAddress: "https://zeke.test", scheme: "zeke-test", fetch }),
  );
  return { api, staged, seeds };
};

const makePublisherDeps = (server: ReturnType<typeof makeServer>) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const store = yield* StudioStore;
    const deps: StudioPublisherDeps = {
      ...makeStudioSourceDeps(studio, store),
      tokenFor: () => Effect.succeed({ found: true, token: "session-token-secret" } as const),
      send: (token, workspaceId, target, request) =>
        server.api.publishToSpace(token, workspaceId, target, request),
      stageImage: (token, workspaceId, target, request, slot, kind, bytes) =>
        server.api.stageSpacePublishImage(token, workspaceId, target, request, slot, kind, bytes),
      dropStaged: (token, workspaceId, target, request) =>
        server.api.dropSpacePublish(token, workspaceId, target, request),
      spaceNameOf: () => Effect.succeed("Q1 planning"),
      published: () => Effect.void,
      spacesChanged: () => Effect.void,
      now: () => new Date("2026-12-18T10:00:00.000Z"),
    };
    return deps;
  });

/**
 * The every-object deck (formatted text, each shape, a line, a group, a
 * cropped picture with rounded corners, a table, every chart type, notes,
 * two themes' colours), with slides from layouts, one of them over a
 * second picture.
 */
const roundTripDeck = (): StudioSlidesDeck => {
  const deck = makeEveryObjectDeck();
  const section = newStudioSlideFromLayout("section", "slide-section", deck.theme);
  const titled = newStudioSlideFromLayout("imageAndText", "slide-image-and-text", deck.theme);
  return {
    ...deck,
    slides: [
      ...deck.slides,
      { ...section, notes: "A section break." },
      { ...titled, background: { assetId: "asset-backdrop" }, notes: "Over the backdrop." },
    ],
  };
};

describe("A Studio deck published to a Space and copied back into Studio", () => {
  it.effect(
    "is the same deck, every object, layout, theme, note and picture, with no comments",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const backdrop = png(16, 9, "backdrop");
          const imported = yield* okOrDie(
            studio.importDocImages({
              expectedScope: scopeA,
              images: [everyObjectPictureBytes, backdrop],
            }),
          );
          const [photoFile, backdropFile] = imported.images.map((image) => image.libraryFileId);
          yield* studio.showImportedDocImages({
            expectedScope: scopeA,
            fileIds: [photoFile!, backdropFile!],
          });
          const assets: ReadonlyArray<StudioDocumentAssetRef> = [
            { assetId: "asset-photo", libraryFileId: photoFile!, mimeType: "image/png" },
            { assetId: "asset-backdrop", libraryFileId: backdropFile!, mimeType: "image/png" },
          ];
          const original = roundTripDeck();
          const created = yield* okOrDie(
            studio.createDocument({
              kind: "slides",
              title: "Every object",
              initialBody: { deck: original },
              initialAssets: assets,
            }),
          );
          const source = yield* readCopy(created.file.fileId);
          assert.deepStrictEqual(source.deck, original);

          // Published through the real publisher: what the Space gets.
          const server = makeServer();
          const publisher = makeStudioPublisher(
            yield* makePublisherDeps(server),
            yield* Effect.scope,
          );
          const published = yield* publisher.publish({
            requestId,
            fileId: created.file.fileId,
            spaceId,
            title: "Every object",
            expectedScope: scopeA,
          });
          assert.strictEqual(published.status, "published", JSON.stringify(published));
          const seed = server.seeds.at(-1)!;
          const inSpace = new Y.Doc();
          Y.applyUpdate(inSpace, seed);
          // The publish carries no comment anchors.
          assert.isFalse(inSpace.share.has(deckRootNames.commentAnchors));
          assert.strictEqual(readDeckCommentAnchors(inSpace).size, 0);
          assert.sameMembers(
            [...collectDeckImageIdsFromYjsUpdate(seed)],
            [...server.staged.keys()],
          );

          // People comment on it in the Space.
          const commented = withCommentAnchors(seed, { slideId: "slide-text", elementId: "body" });

          // A private copy back into Studio, its pictures read from the Space.
          const copier = yield* makeCopier(server.staged);
          const taken = yield* copier.take({
            ...takeRequest(commented),
            title: "Every object",
          });
          const answer =
            taken.status === "saved" ? taken : yield* Effect.die(new Error(JSON.stringify(taken)));
          const copy = yield* readCopy(answer.fileId);

          // The same deck, each picture the same bytes in the same place.
          const hashOf = (bytes: ReadonlyMap<string, Uint8Array>) => (id: string) =>
            sha256(bytes.get(id) ?? new Uint8Array());
          assert.deepStrictEqual(
            withPictureIds(copy.deck, hashOf(copy.bytesOf)),
            withPictureIds(original, hashOf(source.bytesOf)),
          );
          assert.deepStrictEqual(
            copy.deck.slides.map((slide) => slide.notes),
            [...Object.values(everyObjectNotes), "A section break.", "Over the backdrop."],
          );
          assert.deepStrictEqual(copy.deck.theme, original.theme);
          assert.deepStrictEqual(
            copy.deck.slides.map((slide) => slide.layout),
            original.slides.map((slide) => slide.layout),
          );
          const copiedPicture = copy.deck.slides
            .flatMap((slide) => slide.elements)
            .find((element) => element.id === "photo");
          const originalPicture = original.slides
            .flatMap((slide) => slide.elements)
            .find((element) => element.id === "photo");
          const picture =
            copiedPicture?.kind === "image"
              ? copiedPicture
              : yield* Effect.die(new Error("The picture is missing."));
          const sourcePicture =
            originalPicture?.kind === "image"
              ? originalPicture
              : yield* Effect.die(new Error("The picture is missing."));
          assert.strictEqual(picture.borderRadius, 24);
          assert.deepStrictEqual(picture.crop, sourcePicture.crop);
          assert.isDefined(picture.crop);
          assert.deepStrictEqual(
            [...copy.bytesOf.values()].map(sha256).toSorted(),
            [sha256(everyObjectPictureBytes), sha256(backdrop)].toSorted(),
          );
          // Not the original's file or assets: a copy of its own.
          assert.notStrictEqual(answer.fileId, created.file.fileId);
          assert.notInclude(JSON.stringify(copy.read.document), "asset-photo");
          assert.notInclude(JSON.stringify(copy.read.document), "MARKER");
        }).pipe(Effect.scoped, Effect.provide(harness.layer));
      }),
  );
});
