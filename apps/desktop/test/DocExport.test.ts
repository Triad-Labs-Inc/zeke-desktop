import { assert, describe, it } from "@effect/vitest";
import { docYjsFragmentName } from "@zeke/doc-format";
import type { DocImagePlace } from "@zeke/shared/docImageRules";
import { Effect, Layer } from "effect";
import * as Y from "yjs";
import { docNotDownloaded } from "../src/docFileIpc.ts";
import { DocExport } from "../src/main/docs/DocExport.ts";
import { WorkbookCopyNotSaved, type WorkbookSaveCopy } from "../src/main/docs/WorkbookExport.ts";
import { DocMediaPictures } from "../src/main/docMediaPictures/DocMediaPictures.ts";
import type { PictureAnswer } from "../src/main/pictureMemory/pictureMemory.ts";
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

const setUp = (save?: WorkbookSaveCopy) => {
  const read: Array<DocImagePlace> = [];
  const saved: Array<{ readonly name: string; readonly text: string }> = [];
  const pictures = Layer.succeed(
    DocMediaPictures,
    DocMediaPictures.of({
      serveImage: (asked) =>
        Effect.sync((): PictureAnswer => {
          read.push(asked);
          return asked.imageId === pictureId
            ? { status: "ok", kind: "png", bytes: barsPng() }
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
  const layer = DocExport.layer(saveCopy, async () => new TextEncoder().encode("%PDF-1.7\n")).pipe(
    Layer.provide(pictures),
  );
  const download = (request: object) =>
    Effect.gen(function* () {
      const exporting = yield* DocExport;
      return yield* exporting.download({ ...place, title: "Q3 / plan", ...request });
    }).pipe(Effect.provide(layer));
  return { read, saved, download };
};

describe("Downloading a Space doc", () => {
  it.effect("writes each format under the title, and says which pictures are missing", () =>
    Effect.gen(function* () {
      const { read, saved, download } = setUp();
      const update = updateOf("Hello", [pictureId, goneId]);
      assert.deepStrictEqual(yield* download({ update, format: "docx" }), {
        status: "saved",
        fileName: "Q3-plan.docx",
        warnings: ["1 picture couldn’t be loaded and isn’t in the file."],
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
