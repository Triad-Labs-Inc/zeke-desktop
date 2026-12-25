import { assert, describe, it } from "@effect/vitest";
import type { DocImagePlace } from "@zeke/shared/docImageRules";
import {
  defaultStudioSlideTheme,
  type StudioSlidesDeck,
  studioSlideHeight,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { newStudioSlideImage, newStudioSlideTextBox } from "@zeke/shared/studioSlidesObjects";
import { Effect, Layer } from "effect";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, vi } from "vitest";
import { deckNotExported } from "../src/deckIpc.ts";
import { DeckExport, type DeckExportShell } from "../src/main/docs/DeckExport.ts";
import { picturesLeftOut } from "../src/main/docFiles/downloadPictures.ts";
import { DocMediaPictures } from "../src/main/docMediaPictures/DocMediaPictures.ts";
import type { PictureAnswer } from "../src/main/pictureMemory/pictureMemory.ts";
import type { StudioSlidesPdfPrinter } from "../src/main/studio/studioSlidesPdfExport.ts";

/**
 * A Space deck's export and its pictures for presenter view, in main: the
 * deck as the window sends it is checked whole, its pictures (the doc's
 * images) are read through `DocMediaPictures` by ids only, and Studio's
 * writers put a `.pptx` or `.pdf` into Downloads (a folder of the test's
 * here), never over a file there; Show in Finder names only an export id.
 */

/** Set by a test to make placing the file in Downloads throw. */
const placing = vi.hoisted(() => ({ throws: false }));
vi.mock("../src/main/messageFiles/downloadFiles.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/main/messageFiles/downloadFiles.ts")>();
  return {
    ...actual,
    writeDownload: (options: Parameters<typeof actual.writeDownload>[0]) =>
      placing.throws ? Promise.reject(new Error("disk gone")) : actual.writeDownload(options),
  };
});

const place = {
  accountId: "u-ada",
  workspaceId: "70000000-0000-4000-8000-000000000001",
  docId: "70000000-0000-4000-8000-000000000002",
};
const imageId = "70000000-0000-4000-8000-000000000003";
const missingId = "70000000-0000-4000-8000-000000000004";

/** The smallest PNG: one transparent pixel. */
const tinyPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

const deck: StudioSlidesDeck = {
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [
    {
      id: "slide-a",
      title: "Plan",
      elements: [
        { ...newStudioSlideTextBox("el-text"), paragraphs: [{ runs: [{ text: "Hello" }] }] },
        newStudioSlideImage("el-picture", imageId, { width: 1, height: 1 }),
        { ...newStudioSlideImage("el-gone", missingId, { width: 1, height: 1 }), x: 10 },
      ],
    },
  ],
};

const folders: Array<string> = [];
afterEach(() => {
  placing.throws = false;
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const setUp = (options: { readonly downloads?: "none" } = {}) => {
  const folder = mkdtempSync(path.join(tmpdir(), "zeke-deck-export-"));
  folders.push(folder);
  const read: Array<DocImagePlace> = [];
  const revealed: Array<string> = [];
  const printed: Array<{ readonly html: string }> = [];
  const pdfPrinter: StudioSlidesPdfPrinter = async (request) => {
    printed.push({ html: request.html });
    return new TextEncoder().encode("%PDF-1.7\n%fake\n");
  };
  const shell: DeckExportShell = {
    downloadsFolder: Effect.succeed(options.downloads === "none" ? undefined : folder),
    revealPath: (filePath) => Effect.sync(() => void revealed.push(filePath)),
    pdfPrinter,
  };
  const pictures = Layer.succeed(
    DocMediaPictures,
    DocMediaPictures.of({
      serveImage: (asked) =>
        Effect.sync((): PictureAnswer => {
          read.push(asked);
          return asked.imageId === imageId
            ? { status: "ok", kind: "png", bytes: new Uint8Array(tinyPng) }
            : { status: "not-found" };
        }),
      serveLinkPreviewPicture: () => Effect.succeed({ status: "not-found" }),
      keptImage: () => Effect.succeed(undefined),
    }),
  );
  const layer = DeckExport.layer(shell).pipe(Layer.provide(pictures));
  return { folder, read, revealed, printed, layer };
};

describe("Exporting a copy of a Space deck", () => {
  it.effect("writes a .pptx into Downloads with the doc's images, and shows it by its id", () => {
    const { folder, read, revealed, layer } = setUp();
    return Effect.gen(function* () {
      const exporting = yield* DeckExport;
      const answer = yield* exporting.exportCopy({
        ...place,
        deck,
        title: "Q3 / review",
        format: "pptx",
      });
      assert.strictEqual(answer.status, "saved");
      if (answer.status !== "saved") return;
      // The deck shows a picture that is gone: the copy says so.
      assert.deepStrictEqual(answer.warnings, picturesLeftOut(1));
      assert.strictEqual(answer.folderName, "Downloads");
      assert.deepStrictEqual(readdirSync(folder), [answer.fileName]);
      assert.match(answer.fileName, /\.pptx$/);
      const bytes = readFileSync(path.join(folder, answer.fileName));
      // A zip archive.
      assert.strictEqual(bytes.subarray(0, 2).toString("latin1"), "PK");
      // The doc's images were read by ids, the place the window named.
      assert.deepStrictEqual(
        read.map((asked) => asked.imageId).toSorted(),
        [imageId, missingId].toSorted(),
      );
      assert.isTrue(read.every((asked) => asked.docId === place.docId));

      // Again: never over the first file.
      const second = yield* exporting.exportCopy({
        ...place,
        deck,
        title: "Q3 / review",
        format: "pptx",
      });
      assert.strictEqual(second.status, "saved");
      assert.lengthOf(readdirSync(folder), 2);

      assert.isTrue(yield* exporting.showExport(answer.exportId));
      assert.deepStrictEqual(revealed, [path.join(folder, answer.fileName)]);
      assert.isFalse(yield* exporting.showExport("70000000-0000-4000-8000-00000000ffff"));
      assert.isFalse(yield* exporting.showExport("../../etc/passwd"));
    }).pipe(Effect.provide(layer));
  });

  it.effect("writes a .pdf with the picture it could read", () => {
    const { folder, printed, layer } = setUp();
    return Effect.gen(function* () {
      const answer = yield* (yield* DeckExport).exportCopy({
        ...place,
        deck,
        title: "Q3 review",
        format: "pdf",
      });
      assert.strictEqual(answer.status, "saved");
      if (answer.status !== "saved") return;
      assert.strictEqual(answer.fileName, "Q3 review.pdf");
      assert.strictEqual(
        readFileSync(path.join(folder, answer.fileName)).subarray(0, 5).toString("latin1"),
        "%PDF-",
      );
      assert.lengthOf(printed, 1);
      assert.include(printed[0]?.html ?? "", "Hello");
    }).pipe(Effect.provide(layer));
  });

  it.effect("refuses what is not a deck, and a missing Downloads, in one calm sentence", () => {
    const { layer } = setUp({ downloads: "none" });
    return Effect.gen(function* () {
      const exporting = yield* DeckExport;
      for (const request of [
        { ...place, deck: { slides: "no" }, title: "x", format: "pptx" },
        { ...place, deck, title: "x", format: "key" },
        { ...place, workspaceId: "../other", deck, title: "x", format: "pptx" },
        null,
      ]) {
        assert.deepStrictEqual(yield* exporting.exportCopy(request), {
          status: "error",
          message: deckNotExported,
        });
      }
      assert.deepStrictEqual(
        yield* exporting.exportCopy({ ...place, deck, title: "x", format: "pptx" }),
        { status: "error", message: deckNotExported },
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("answers the calm sentence when placing the file in Downloads throws", () => {
    const { folder, layer } = setUp();
    placing.throws = true;
    return Effect.gen(function* () {
      const exporting = yield* DeckExport;
      assert.deepStrictEqual(
        yield* exporting.exportCopy({ ...place, deck, title: "x", format: "pptx" }),
        { status: "error", message: deckNotExported },
      );
      assert.deepStrictEqual(readdirSync(folder), []);
    }).pipe(Effect.provide(layer));
  });
});

describe("A Space deck's pictures for presenter view", () => {
  it.effect("answers the doc's images it could read as data URLs, by ids only", () => {
    const { read, layer } = setUp();
    return Effect.gen(function* () {
      const exporting = yield* DeckExport;
      const pictures = yield* exporting.readPictures({ ...place, imageIds: [imageId, missingId] });
      assert.deepStrictEqual(Object.keys(pictures), [imageId]);
      assert.strictEqual(
        pictures[imageId]?.dataUrl,
        `data:image/png;base64,${tinyPng.toString("base64")}`,
      );
      assert.strictEqual(pictures[imageId]?.mimeType, "image/png");
      assert.lengthOf(read, 2);

      // Anything but ids is refused whole, and nothing is read.
      for (const refused of [
        { ...place, imageIds: ["../../secret"] },
        { ...place, docId: "file:///etc", imageIds: [imageId] },
        { ...place, imageIds: "all" },
      ]) {
        assert.deepStrictEqual(yield* exporting.readPictures(refused), {});
      }
      assert.lengthOf(read, 2);
    }).pipe(Effect.provide(layer));
  });
});
