import { assert, describe, it } from "@effect/vitest";
import { docYjsFragmentName } from "@zeke/doc-format";
import { addWhiteboardItems } from "@zeke/doc-format/whiteboardEditing";
import {
  emptyStudioBoardBody,
  studioBoardFromYDoc,
  studioBoardToYDoc,
} from "@zeke/doc-format/whiteboardFile";
import type { StudioDocumentKind } from "@zeke/shared";
import {
  defaultStudioSlideTheme,
  studioSlideHeight,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { newStudioSlideImage } from "@zeke/shared/studioSlidesObjects";
import { Effect } from "effect";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import * as Y from "yjs";
import { downloadChoicesOf } from "../src/downloadFormats.ts";
import { picturesLeftOut } from "../src/main/docFiles/downloadPictures.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { makeStudioBoardHandler } from "../src/main/studio/studioBoardHandler.ts";
import { makeStudioDocHandler } from "../src/main/studio/studioDocHandler.ts";
import { makeStudioIpcHandlers } from "../src/main/studio/studioIpcHandlers.ts";
import { StudioIpcChannel } from "../src/studioIpc.ts";
import { barsPng } from "./docFileFixtures.ts";
import { cleanupTempDirs, makeTempDir } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

/** What a person can take out of Studio: every kind in its formats, and never its JSON. */

afterEach(cleanupTempDirs);

const pdf = new TextEncoder().encode("%PDF-1.7\n");

const inStudio = <A, E>(
  test: (folder: string) => Effect.Effect<A, E, Studio>,
  options: { readonly draws?: boolean } = {},
) =>
  Effect.gen(function* () {
    const folder = makeTempDir("zeke-downloads-");
    const harness = makeStudioHarness({
      pickSavePath: (name) => Effect.succeed(path.join(folder, name)),
      slidesPdfPrinter: async () => pdf,
    });
    yield* Effect.gen(function* () {
      const studio = yield* Studio;
      studio.documentRegistry.register(makeStudioDocHandler({ pdfPrinter: async () => pdf }));
      studio.documentRegistry.register(
        makeStudioBoardHandler({
          pdfPrinter: async () => pdf,
          ...(options.draws === false
            ? {}
            : {
                previewRenderer: async ({ body }) =>
                  body.items.length === 0
                    ? null
                    : {
                        pngBase64: Buffer.from(barsPng(384, 192)).toString("base64"),
                        area: [0, 0, 192, 96],
                      },
              }),
        }),
      );
      yield* test(folder);
    }).pipe(Effect.provide(harness.layer));
  });

const create = (
  kind: StudioDocumentKind,
  title: string,
  more: { readonly initialBody?: object; readonly initialAssets?: ReadonlyArray<object> } = {},
) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- each kind's own body
    const created = yield* studio.createDocument({
      expectedScope: scopeA,
      kind,
      title,
      ...more,
    } as Parameters<typeof studio.createDocument>[0]);
    if (!created.ok) return yield* Effect.die(new Error(created.message));
    return created.data.file.fileId;
  });

const boardBody = () => {
  const ydoc = studioBoardToYDoc(emptyStudioBoardBody);
  addWhiteboardItems(ydoc, [
    { id: "a", type: "sticky", box: [0, 0, 160, 160], color: "yellow", text: "Hi" },
  ]);
  return studioBoardFromYDoc(ydoc);
};

const answerOf = (fileId: string) =>
  Effect.flatMap(Studio, (studio) =>
    studio.saveDocumentExport({ expectedScope: scopeA, fileId, format: "png" }),
  );

describe("Downloading a Studio file", () => {
  it.effect("offers every kind in each of its formats, named for its title", () =>
    inStudio((folder) =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        for (const kind of ["doc", "slides", "sheets", "whiteboard"] as const) {
          const fileId = yield* create(
            kind,
            `My ${kind}`,
            kind === "whiteboard" ? { initialBody: boardBody() } : {},
          );
          for (const { format } of downloadChoicesOf[kind]) {
            const saved = yield* studio.saveDocumentExport({
              expectedScope: scopeA,
              fileId,
              format,
            });
            assert.isTrue(saved.ok && saved.data.saved, `${kind} ${format}`);
          }
        }
        assert.deepStrictEqual(readdirSync(folder).toSorted(), [
          "My doc.docx",
          "My doc.md",
          "My doc.pdf",
          "My sheets.csv",
          "My sheets.xlsx",
          "My slides.pdf",
          "My slides.pptx",
          "My whiteboard.pdf",
          "My whiteboard.png",
        ]);
        assert.strictEqual(readFileSync(path.join(folder, "My doc.md"), "utf8"), "# My doc\n");
      }),
    ),
  );

  it.effect("never opens, shows or copies a file of Zeke's own", () =>
    inStudio((folder) =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const handlers = yield* makeStudioIpcHandlers;
        for (const kind of ["doc", "slides", "sheets", "whiteboard"] as const) {
          const fileId = yield* create(kind, "Mine");
          const request = { expectedScope: scopeA, fileId };
          for (const act of [
            studio.openLibraryFile,
            studio.revealLibraryFile,
            studio.saveLibraryFileCopy,
          ]) {
            assert.deepInclude(yield* act(request), {
              ok: false,
              message: "Download this file to use it outside Zeke.",
            });
          }
          for (const channel of [
            StudioIpcChannel.saveStudioDocumentExport,
            StudioIpcChannel.saveStudioDocumentExportToDownloads,
          ]) {
            const answer = yield* handlers[channel]({ ...request, format: "json" });
            assert.deepInclude(answer, { ok: false, error: "invalid_request" });
          }
        }
        assert.deepStrictEqual(readdirSync(folder), []);
      }),
    ),
  );

  it.effect("puts a doc's library pictures in the file, and says when one is gone", () =>
    inStudio((folder) =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const added = yield* studio.importDocImage({
          expectedScope: scopeA,
          name: "bars.png",
          bytes: barsPng(),
        });
        assert.isTrue(added.ok);
        if (!added.ok) return;
        const { libraryFileId } = added.data;
        const imageId = "70000000-0000-4000-8000-000000000003";
        const ydoc = new Y.Doc();
        const picture = new Y.XmlElement("docImage");
        picture.setAttribute("imageId", imageId);
        ydoc.getXmlFragment(docYjsFragmentName).insert(0, [picture]);
        const snapshot = Buffer.from(Y.encodeStateAsUpdate(ydoc)).toString("base64");
        const fileId = yield* create("doc", "With a picture", {
          initialBody: { snapshot, formatVersion: 2 },
          initialAssets: [{ assetId: imageId, libraryFileId }],
        });
        const request = { expectedScope: scopeA, fileId, format: "docx" } as const;
        const saved = yield* studio.saveDocumentExport(request);
        assert.deepStrictEqual(saved, {
          ok: true,
          data: { saved: true, fileName: "With a picture.docx" },
        });
        const bytes = readFileSync(path.join(folder, "With a picture.docx"));
        assert.isTrue(bytes.includes("word/media/image1.png"));
        yield* studio.deleteLibraryFile({ expectedScope: scopeA, fileId: libraryFileId });
        const without = yield* studio.saveDocumentExport(request);
        assert.deepStrictEqual(without.ok && without.data.warnings, [...picturesLeftOut(1)]);
      }),
    ),
  );

  it.effect("says when a whiteboard's or a deck's picture is not in the file", () =>
    inStudio(() =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const imported = yield* studio.importDocImage({
          expectedScope: scopeA,
          name: "bars.png",
          bytes: barsPng(),
        });
        assert.isTrue(imported.ok);
        if (!imported.ok) return;
        const { libraryFileId } = imported.data;
        const initialAssets = [{ assetId: "bars", libraryFileId }];
        const ydoc = studioBoardToYDoc(emptyStudioBoardBody);
        addWhiteboardItems(ydoc, [
          { id: "p", type: "picture", box: [0, 0, 40, 30], assetId: "bars" },
        ]);
        const board = yield* create("whiteboard", "Plan", {
          initialBody: studioBoardFromYDoc(ydoc),
          initialAssets,
        });
        const deck = yield* create("slides", "Deck", {
          initialBody: {
            deck: {
              schemaVersion: studioSlidesSchemaVersion,
              width: studioSlideWidth,
              height: studioSlideHeight,
              theme: { ...defaultStudioSlideTheme },
              slides: [
                {
                  id: "one",
                  title: "One",
                  elements: [newStudioSlideImage("el", "bars", { width: 3, height: 2 })],
                },
              ],
            },
          },
          initialAssets,
        });
        const warningsOf = (fileId: string, format: "png" | "pptx" | "pdf") =>
          studio
            .saveDocumentExport({ expectedScope: scopeA, fileId, format })
            .pipe(Effect.map((saved) => (saved.ok ? (saved.data.warnings ?? []) : saved.message)));
        assert.deepStrictEqual(yield* warningsOf(board, "png"), []);
        assert.deepStrictEqual(yield* warningsOf(deck, "pptx"), []);
        yield* studio.deleteLibraryFile({ expectedScope: scopeA, fileId: libraryFileId });
        assert.deepStrictEqual(yield* warningsOf(board, "png"), [
          `${picturesLeftOut(1)[0]} Try downloading it from the open whiteboard.`,
        ]);
        assert.deepStrictEqual(yield* warningsOf(deck, "pptx"), picturesLeftOut(1));
        assert.deepStrictEqual(yield* warningsOf(deck, "pdf"), picturesLeftOut(1));
      }),
    ),
  );

  it.effect("says why a whiteboard could not be drawn", () =>
    Effect.gen(function* () {
      yield* inStudio(() =>
        Effect.gen(function* () {
          const empty = yield* answerOf(yield* create("whiteboard", "Empty"));
          assert.deepInclude(empty, {
            ok: false,
            message: "There is nothing on this whiteboard yet.",
          });
        }),
      );
      yield* inStudio(
        () =>
          Effect.gen(function* () {
            const fileId = yield* create("whiteboard", "Plan", { initialBody: boardBody() });
            assert.deepInclude(yield* answerOf(fileId), {
              ok: false,
              message: "Zeke couldn't download this whiteboard. Try again.",
            });
          }),
        { draws: false },
      );
    }),
  );
});
