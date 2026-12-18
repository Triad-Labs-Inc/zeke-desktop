import { assert, describe, it } from "@effect/vitest";
import {
  defaultStudioSlideTheme,
  studioMaxSlideImageBytes,
  studioSlideImageRefusals,
  type StudioSlidesDeck,
} from "@zeke/shared";
import { Effect } from "effect";
import { afterEach } from "vitest";
import { Studio } from "../src/main/studio/Studio.ts";
import { cleanupTempDirs } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

const tinyPng = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    "base64",
  ),
);

const deckWith = (elements: StudioSlidesDeck["slides"][number]["elements"]): StudioSlidesDeck => ({
  schemaVersion: 2,
  width: 1280,
  height: 720,
  theme: defaultStudioSlideTheme,
  slides: [{ id: "slide-1", elements }],
});

describe("pictures for slides", () => {
  it.effect("copies a picture into the library and gives back its size", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const imported = yield* studio.importSlidesImage({
          name: "Team offsite.png",
          bytes: tinyPng,
          expectedScope: scopeA,
        });
        assert.isTrue(imported.ok);
        if (!imported.ok) return;
        assert.deepStrictEqual(imported.data, {
          libraryFileId: imported.data.libraryFileId,
          mimeType: "image/png",
          size: { width: 1, height: 1 },
        });
        const files = yield* studio.listLibraryFiles({ expectedScope: scopeA });
        assert.isTrue(
          files.ok &&
            files.data.some(
              (f) =>
                f.fileId === imported.data.libraryFileId && f.displayName === "Team offsite.png",
            ),
        );
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("names a picture by what its bytes are, not what it was called", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const imported = yield* studio.importSlidesImage({
          name: "screenshot.txt",
          bytes: tinyPng,
        });
        assert.isTrue(imported.ok);
        if (!imported.ok) return;
        const files = yield* studio.listLibraryFiles({});
        assert.strictEqual(
          files.ok
            ? files.data.find((f) => f.fileId === imported.data.libraryFileId)?.displayName
            : undefined,
          "screenshot.png",
        );
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("refuses a picture over the size limit and a file that is not a picture", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const tooLarge = new Uint8Array(studioMaxSlideImageBytes + 1);
        tooLarge.set(tinyPng);
        const large = yield* studio.importSlidesImage({ name: "huge.png", bytes: tooLarge });
        assert.deepStrictEqual(large, {
          ok: false,
          error: "invalid_request",
          message: studioSlideImageRefusals.tooLarge,
        });
        const svg = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>");
        const notPicture = yield* studio.importSlidesImage({ name: "logo.png", bytes: svg });
        assert.deepStrictEqual(notPicture, {
          ok: false,
          error: "invalid_request",
          message: studioSlideImageRefusals.notAPicture,
        });
        const files = yield* studio.listLibraryFiles({});
        assert.isTrue(files.ok && files.data.length === 0);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "shows a picture cut from the deck, saved and reopened as soon as it is pasted back",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const imported = yield* studio.importSlidesImage({ name: "photo.png", bytes: tinyPng });
          assert.isTrue(imported.ok);
          if (!imported.ok) return;
          // The deck declares the picture but, after the cut was saved, no longer shows it.
          const created = yield* studio.createDocument({
            kind: "slides",
            title: "Cut picture",
            initialDocument: {
              schemaVersion: 1,
              kind: "slides",
              docId: "cut-picture",
              title: "Cut picture",
              elements: [],
              assets: [{ assetId: "photo", libraryFileId: imported.data.libraryFileId }],
              charts: [],
              metadata: {},
              body: { deck: deckWith([]) },
            },
          });
          assert.isTrue(created.ok);
          if (!created.ok) return;
          const reopened = yield* studio.readLibraryFilePreview({
            fileId: created.data.file.fileId,
          });
          assert.isTrue(reopened.ok && reopened.data.kind === "slides");
          if (!reopened.ok || reopened.data.kind !== "slides") return;
          assert.deepStrictEqual(reopened.data.assetIds, ["photo"]);
          assert.strictEqual(
            reopened.data.resolvedAssets.photo?.dataUrl,
            `data:image/png;base64,${Buffer.from(tinyPng).toString("base64")}`,
          );
        }).pipe(Effect.provide(harness.layer));
      }),
  );
});
