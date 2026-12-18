import { assert, describe, it } from "@effect/vitest";
import { extractSlidesDeckFromEnvelope, studioDocumentSchemaVersion } from "@zeke/shared";
import { applyStudioSlidesCommand, studioSlidesDeckOnly } from "@zeke/shared/studioSlidesCommands";
import { elementsBottomUp } from "@zeke/shared/studioSlidesGeometry";
import {
  defaultStudioSlideTheme,
  type StudioSlideElement,
  studioSlideHeight,
  type StudioSlidesDeck,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { Effect } from "effect";
import { afterEach } from "vitest";
import { Studio } from "../src/main/studio/Studio.ts";
import type { StudioSlidesPdfPrintRequest } from "../src/main/studio/studioSlidesPdfExport.ts";
import { openSafeZip } from "../src/office/ooxmlZip.ts";
import { cleanupTempDirs } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness } from "./studioServiceTestHelpers.ts";

afterEach(() => {
  cleanupTempDirs();
});

const labelled = (id: string, zIndex?: number): StudioSlideElement => ({
  id,
  kind: "shape",
  shape: "rect",
  x: 100,
  y: 100,
  width: 300,
  height: 200,
  label: { text: `Layer ${id}` },
  ...(zIndex !== undefined ? { zIndex } : {}),
});

const deckWith = (elements: ReadonlyArray<StudioSlideElement>): StudioSlidesDeck => ({
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [{ id: "s1", elements }],
});

/** The order the labels appear in, which is the order they are drawn. */
const orderIn = (text: string) =>
  ["a", "b", "c"]
    .map((id) => ({ id, at: text.indexOf(`Layer ${id}`) }))
    .toSorted((x, y) => x.at - y.at)
    .map((entry) => entry.id);

describe("layer order after arranging", () => {
  it.effect("is the same in the PDF and PowerPoint exports as on the canvas", () =>
    Effect.gen(function* () {
      const printRequests: Array<StudioSlidesPdfPrintRequest> = [];
      const harness = makeStudioHarness({
        slidesPdfPrinter: async (request) => {
          printRequests.push(request);
          return new TextEncoder().encode("%PDF-1.7\n%%EOF\n");
        },
      });
      // c is on top by its zIndex; bring a to the front.
      const arranged = applyStudioSlidesCommand(
        deckWith([labelled("c", 3), labelled("a"), labelled("b")]),
        {
          type: "arrange_elements",
          slideId: "s1",
          elementIds: ["a"],
          to: "front",
        },
        studioSlidesDeckOnly,
      );
      assert.isTrue(arranged.ok);
      if (!arranged.ok) return;

      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const created = yield* studio.createDocument({
          kind: "slides",
          title: "Layers",
          initialDocument: {
            schemaVersion: studioDocumentSchemaVersion,
            kind: "slides",
            docId: "layers",
            title: "Layers",
            elements: [],
            assets: [],
            charts: [],
            metadata: {},
            body: { deck: arranged.deck },
          },
        });
        assert.isTrue(created.ok);
        if (!created.ok) return;
        const fileId = created.data.file.fileId;

        const pdf = yield* studio.exportDocument({ fileId, format: "pdf" });
        assert.isTrue(pdf.ok);
        assert.deepStrictEqual(orderIn(printRequests[0]!.html), ["b", "c", "a"]);

        const pptx = yield* studio.exportDocument({ fileId, format: "pptx" });
        assert.isTrue(pptx.ok);
        if (!pptx.ok || pptx.data.contentBase64 === undefined) return;
        const zip = openSafeZip(new Uint8Array(Buffer.from(pptx.data.contentBase64, "base64")));
        const slideXml = yield* Effect.promise(() => zip.readEntryText("ppt/slides/slide1.xml"));
        assert.deepStrictEqual(orderIn(slideXml), ["b", "c", "a"]);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "keeps an old deck's zIndex stacking, and accepts an agent's patch that sets zIndex",
    () =>
      Effect.gen(function* () {
        const printRequests: Array<StudioSlidesPdfPrintRequest> = [];
        const harness = makeStudioHarness({
          slidesPdfPrinter: async (request) => {
            printRequests.push(request);
            return new TextEncoder().encode("%PDF-1.7\n%%EOF\n");
          },
        });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          // c comes first in the list but is drawn on top by its zIndex.
          const created = yield* studio.createDocument({
            kind: "slides",
            title: "Old layers",
            initialDocument: {
              schemaVersion: studioDocumentSchemaVersion,
              kind: "slides",
              docId: "old-layers",
              title: "Old layers",
              elements: [],
              assets: [],
              charts: [],
              metadata: {},
              body: { deck: deckWith([labelled("c", 3), labelled("a"), labelled("b")]) },
            },
          });
          assert.isTrue(created.ok);
          if (!created.ok) return;
          const fileId = created.data.file.fileId;
          const read = yield* studio.readDocument({ fileId });
          assert.isTrue(read.ok);
          if (!read.ok) return;
          const deck = extractSlidesDeckFromEnvelope(read.data.document);
          assert.deepStrictEqual(
            elementsBottomUp(deck!.slides[0]!.elements).map((el) => el.id),
            ["a", "b", "c"],
          );
          const pdf = yield* studio.exportDocument({ fileId, format: "pdf" });
          assert.isTrue(pdf.ok);
          assert.deepStrictEqual(orderIn(printRequests[0]!.html), ["a", "b", "c"]);

          // An agent patch that sends b under everything with zIndex.
          const patched = yield* studio.patchDocument({
            fileId,
            expectedBaseVersionId: read.data.version.versionId,
            ops: [
              {
                op: "replace_body",
                body: { deck: deckWith([labelled("c", 3), labelled("a"), labelled("b", -1)]) },
              },
            ],
          });
          assert.isTrue(patched.ok);
          const pptx = yield* studio.exportDocument({ fileId, format: "pptx" });
          assert.isTrue(pptx.ok);
          if (!pptx.ok || pptx.data.contentBase64 === undefined) return;
          const zip = openSafeZip(new Uint8Array(Buffer.from(pptx.data.contentBase64, "base64")));
          const slideXml = yield* Effect.promise(() => zip.readEntryText("ppt/slides/slide1.xml"));
          assert.deepStrictEqual(orderIn(slideXml), ["b", "a", "c"]);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("exports grouped objects to PowerPoint ungrouped", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const created = yield* studio.createDocument({
          kind: "slides",
          title: "Grouped",
          initialDocument: {
            schemaVersion: studioDocumentSchemaVersion,
            kind: "slides",
            docId: "grouped",
            title: "Grouped",
            elements: [],
            assets: [],
            charts: [],
            metadata: {},
            body: {
              deck: deckWith([
                { ...labelled("a"), groupId: "g1" },
                { ...labelled("b"), groupId: "g1" },
                labelled("c"),
              ]),
            },
          },
        });
        assert.isTrue(created.ok);
        if (!created.ok) return;
        const pptx = yield* studio.exportDocument({
          fileId: created.data.file.fileId,
          format: "pptx",
        });
        assert.isTrue(pptx.ok);
        if (!pptx.ok || pptx.data.contentBase64 === undefined) return;
        const zip = openSafeZip(new Uint8Array(Buffer.from(pptx.data.contentBase64, "base64")));
        const slideXml = yield* Effect.promise(() => zip.readEntryText("ppt/slides/slide1.xml"));
        // Each object is its own shape; there is no group shape.
        assert.notInclude(slideXml, "<p:grpSp>");
        assert.deepStrictEqual(orderIn(slideXml), ["a", "b", "c"]);
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});
