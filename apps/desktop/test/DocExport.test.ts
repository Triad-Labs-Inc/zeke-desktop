import { assert, describe, it } from "@effect/vitest";
import { docYjsFragmentName } from "@zeke/doc-format";
import { docImageMaxBytes, type DocImagePlace } from "@zeke/shared/docImageRules";
import { Effect, Layer } from "effect";
import * as Y from "yjs";
import { docNotDownloaded } from "../src/docFileIpc.ts";
import {
  downloadPicturesMaxBytes,
  picturesLeftOut,
} from "../src/main/docFiles/downloadPictures.ts";
import { DocExport } from "../src/main/docs/DocExport.ts";
import { WorkbookCopyNotSaved, type WorkbookSaveCopy } from "../src/main/docs/WorkbookExport.ts";
import { DocMediaPictures } from "../src/main/docMediaPictures/DocMediaPictures.ts";
import type { PictureAnswer } from "../src/main/pictureMemory/pictureMemory.ts";
import type { HtmlPdfPrinter } from "../src/main/studio/studioSlidesPdfExport.ts";
import { barsPng, pictureId } from "./docFileFixtures.ts";

/** Download of a Space doc in main: the window's copy, its pictures read by id, saved where asked. */

const place = {
  accountId: "u-ada",
  workspaceId: "70000000-0000-4000-8000-000000000001",
  docId: "70000000-0000-4000-8000-000000000002",
};
const goneId = "70000000-0000-4000-8000-000000000004";

const updateOf = (words: string, imageIds: ReadonlyArray<string> = []) => {
  const ydoc = new Y.Doc();
  const paragraph = new Y.XmlElement("paragraph");
  paragraph.insert(0, [new Y.XmlText(words)]);
  const pictures = imageIds.map((imageId) => {
    const picture = new Y.XmlElement("docImage");
    picture.setAttribute("imageId", imageId);
    return picture;
  });
  ydoc.getXmlFragment(docYjsFragmentName).insert(0, [paragraph, ...pictures]);
  return Y.encodeStateAsUpdate(ydoc);
};

const setUp = (save?: WorkbookSaveCopy, picture: Uint8Array = barsPng()) => {
  const read: Array<DocImagePlace> = [];
  const saved: Array<{ readonly name: string; readonly text: string }> = [];
  const pictures = Layer.succeed(
    DocMediaPictures,
    DocMediaPictures.of({
      serveImage: (asked) =>
        Effect.sync((): PictureAnswer => {
          read.push(asked);
          return asked.imageId !== goneId
            ? { status: "ok", kind: "png", bytes: picture }
            : { status: "not-found" };
        }),
      serveLinkPreviewPicture: () => Effect.succeed({ status: "not-found" }),
      keptImage: () => Effect.succeed(undefined),
    }),
  );
  const saveCopy: WorkbookSaveCopy =
    save ??
    ((name, bytes) =>
      Effect.sync(() => {
        saved.push({ name, text: Buffer.from(bytes).toString("latin1") });
        return true;
      }));
  const printed: Array<number> = [];
  const printer = async ({ assetsByUrl }: Parameters<HtmlPdfPrinter>[0]) => {
    printed.push(assetsByUrl?.size ?? 0);
    return new TextEncoder().encode("%PDF-1.7\n");
  };
  const layer = DocExport.layer(saveCopy, printer).pipe(Layer.provide(pictures));
  const download = (request: object) =>
    Effect.gen(function* () {
      const exporting = yield* DocExport;
      return yield* exporting.download({ ...place, title: "Q3 / plan", ...request });
    }).pipe(Effect.provide(layer));
  return { read, saved, printed, download };
};

describe("Downloading a Space doc", () => {
  it.effect("writes each format under the title, and says which pictures are missing", () =>
    Effect.gen(function* () {
      const { read, saved, download } = setUp();
      const update = updateOf("Hello", [pictureId, goneId]);
      assert.deepStrictEqual(yield* download({ update, format: "docx" }), {
        status: "saved",
        fileName: "Q3-plan.docx",
        warnings: picturesLeftOut(1),
      });
      assert.deepStrictEqual(read, [
        { ...place, imageId: pictureId },
        { ...place, imageId: goneId },
      ]);
      yield* download({ update, format: "pdf" });
      yield* download({ update: updateOf("Hello"), format: "md" });
      assert.deepStrictEqual(
        saved.map(({ name, text }) => [name, text.slice(0, 4)]),
        [
          ["Q3-plan.docx", "PK\u0003\u0004"],
          ["Q3-plan.pdf", "%PDF"],
          ["Q3-plan.md", "# Q3"],
        ],
      );
    }),
  );

  it.effect(
    "holds no more than so many bytes of pictures, and says which are not in the file",
    () =>
      Effect.gen(function* () {
        // The largest a doc takes. All of them are these same bytes, so the test holds them once.
        const largest = new Uint8Array(docImageMaxBytes);
        largest.set(barsPng());
        const { read, printed, download } = setUp(undefined, largest);
        const imageIds = Array.from(
          { length: 20 },
          (_, at) => `70000000-0000-4000-8000-0000000001${String(at).padStart(2, "0")}`,
        );
        const fits = Math.floor(downloadPicturesMaxBytes / docImageMaxBytes);
        const answer = yield* download({ update: updateOf("Hello", imageIds), format: "pdf" });
        assert.deepInclude(answer, { status: "saved", warnings: picturesLeftOut(20 - fits) });
        assert.deepStrictEqual(printed, [fits]);
        // Nor does it go on reading what it would only throw away.
        assert.isAtMost(read.length, fits + 4);
      }),
  );

  it.effect("suggests a name any disk takes, however long the title", () =>
    Effect.gen(function* () {
      const { saved, download } = setUp();
      yield* download({ update: updateOf("Hello"), format: "md", title: "計".repeat(300) });
      const name = saved[0]!.name;
      assert.match(name, /^計+\.md$/);
      assert.isAtMost(Buffer.byteLength(name), 200);
    }),
  );

  it.effect("asks for no picture that is not named by an id, nor for any as Markdown", () =>
    Effect.gen(function* () {
      const { read, download } = setUp();
      yield* download({ update: updateOf("Hello", ["../secrets"]), format: "docx" });
      yield* download({ update: updateOf("Hello", [pictureId]), format: "md" });
      assert.deepStrictEqual(read, []);
    }),
  );

  it.effect(
    "says one calm sentence for what it cannot write or save, and nothing when cancelled",
    () =>
      Effect.gen(function* () {
        const failed = { status: "error", message: docNotDownloaded } as const;
        const { download, saved } = setUp();
        const update = updateOf("Hello");
        assert.deepStrictEqual(yield* download({ update, format: "json" }), failed);
        assert.deepStrictEqual(yield* download({ update, format: "md", docId: "x" }), failed);
        assert.deepStrictEqual(
          yield* download({ update: new Uint8Array([9, 9, 9]), format: "md" }),
          failed,
        );
        assert.deepStrictEqual(saved, []);
        const broken = setUp(() => Effect.fail(new WorkbookCopyNotSaved()));
        assert.deepStrictEqual(yield* broken.download({ update, format: "md" }), failed);
        const cancelled = setUp(() => Effect.succeed(false));
        assert.deepStrictEqual(yield* cancelled.download({ update, format: "md" }), {
          status: "cancelled",
        });
      }),
  );
});
