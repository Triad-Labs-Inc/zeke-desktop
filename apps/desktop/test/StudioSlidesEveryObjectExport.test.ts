import { assert, describe, it } from "@effect/vitest";
import { studioDocumentSchemaVersion } from "@zeke/shared";
import { Effect } from "effect";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { Studio } from "../src/main/studio/Studio.ts";
import {
  exportSlidesToPdfEffect,
  type StudioSlidesPdfPrintRequest,
} from "../src/main/studio/studioSlidesPdfExport.ts";
import { exportSlidesToPptxEffect } from "../src/main/studio/studioSlidesPptxExport.ts";
import { openSafeZip } from "../src/office/ooxmlZip.ts";
import { cleanupTempDirs, makeTempDir } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";
import {
  everyObjectAssets,
  everyObjectChartKinds,
  everyObjectNotes,
  everyObjectPictureBytes,
  firstThemeAccent,
  makeEveryObjectDeck,
  secondThemeAccent,
} from "./studioSlidesEveryObject.ts";

afterEach(cleanupTempDirs);

const fakePdfBytes = new TextEncoder().encode("%PDF-1.4\n%%EOF\n");

const deck = makeEveryObjectDeck();
const allNotes = Object.values(everyObjectNotes);

/** Entries named `<folder>/<stem><n>.xml`, in the order of `n`. */
const numberedEntries = (names: Iterable<string>, folder: string, stem: string) =>
  [...names]
    .flatMap((name) => {
      const match = new RegExp(`^${folder}/${stem}(\\d+)\\.xml$`).exec(name);
      return match === null ? [] : [{ name, n: Number(match[1]) }];
    })
    .toSorted((a, b) => a.n - b.n)
    .map((entry) => entry.name);

/** The kind of chart an OOXML chart part draws. */
const chartKindOf = (xml: string): string => {
  if (xml.includes("<c:doughnutChart>")) return "doughnut";
  if (xml.includes("<c:pieChart>")) return "pie";
  if (xml.includes("<c:scatterChart>")) return "scatter";
  if (xml.includes("<c:areaChart>")) return "area";
  if (xml.includes("<c:lineChart>")) return "line";
  if (xml.includes('<c:barDir val="bar"/>')) return "bar";
  if (xml.includes('<c:barDir val="col"/>')) return "column";
  return "unknown";
};

describe("exports of a hand-built deck holding every kind of object", () => {
  it.effect("writes every object to PowerPoint, with the speaker notes in its notes", () =>
    Effect.gen(function* () {
      const exported = yield* exportSlidesToPptxEffect({
        title: "Every object",
        deck,
        charts: [],
        resolvedAssets: everyObjectAssets,
      });
      const zip = openSafeZip(exported.bytes);
      const read = (name: string) => Effect.promise(() => zip.readEntryText(name));
      const slides = numberedEntries(zip.entries.keys(), "ppt/slides", "slide");
      assert.lengthOf(slides, deck.slides.length);
      const [text, shapes, picture, table] = yield* Effect.forEach(slides.slice(0, 4), read);

      // Rich text: bold, italic, underlined and coloured runs, and bullets.
      assert.include(text, "Revenue grew 18% in Q4");
      assert.match(text!, /<a:rPr[^>]* b="1"[^>]*>(?:(?!<\/a:r>).)*<a:t>Three<\/a:t>/s);
      assert.match(text!, /<a:rPr[^>]* i="1"[^>]*>(?:(?!<\/a:r>).)*<a:t>things<\/a:t>/s);
      assert.match(text!, /<a:rPr[^>]* u="sng"[^>]*>(?:(?!<\/a:r>).)*<a:t>stood<\/a:t>/s);
      assert.include(text, "buChar");

      // Each shape, the arrow's two ends, both members of the group, and both themes' colours.
      for (const geometry of ["rect", "roundRect", "ellipse", "line"]) {
        assert.include(shapes, `prst="${geometry}"`, geometry);
      }
      assert.include(shapes, "Team plan");
      assert.include(shapes, '<a:headEnd type="triangle"/>');
      assert.include(shapes, '<a:tailEnd type="triangle"/>');
      assert.include(shapes, firstThemeAccent.slice(1).toUpperCase());
      assert.include(shapes, secondThemeAccent.slice(1).toUpperCase());

      // The cropped picture with rounded corners.
      assert.include(picture, 'descr="Four coloured quarters"');
      assert.match(picture!, /<a:srcRect [^>]*l="25000"/);
      assert.match(picture!, /<a:srcRect [^>]*b="25000"/);
      assert.include(picture, 'prst="roundRect"');
      const media = [...zip.entries.keys()].filter((name) => name.startsWith("ppt/media/"));
      assert.lengthOf(media, 1);
      const embedded = yield* Effect.promise(() => zip.readEntryBytes(media[0]!));
      assert.deepStrictEqual(Buffer.from(embedded), everyObjectPictureBytes);

      // The table: its header row and its centred and right-aligned columns.
      assert.include(table, "<a:tbl>");
      assert.include(table, "North America");
      assert.include(table, 'algn="ctr"');
      assert.include(table, 'algn="r"');

      // Every chart type, found by the order the export wrote them.
      const charts = numberedEntries(zip.entries.keys(), "ppt/charts", "chart");
      const chartXml = yield* Effect.forEach(charts, read);
      assert.deepStrictEqual(chartXml.map(chartKindOf), [...everyObjectChartKinds]);

      // Each slide's notes, in its own notes page and nowhere else.
      const notesPages = numberedEntries(zip.entries.keys(), "ppt/notesSlides", "notesSlide");
      const notesXml = yield* Effect.forEach(notesPages, read);
      assert.lengthOf(notesXml, deck.slides.length);
      allNotes.forEach((notes, i) => assert.include(notesXml[i], notes));
      for (const slideXml of yield* Effect.forEach(slides, read)) {
        for (const notes of allNotes) {
          assert.notInclude(slideXml, notes);
        }
      }
    }),
  );

  it.effect("leaves the speaker notes out of the PDF", () =>
    Effect.gen(function* () {
      const printed: Array<StudioSlidesPdfPrintRequest> = [];
      yield* exportSlidesToPdfEffect({
        title: "Every object",
        file: { fileId: "every-object" },
        version: { versionId: "v1", versionNumber: 1, sha256: "0".repeat(64) },
        deck,
        charts: [],
        resolvedAssets: everyObjectAssets,
        printer: async (request) => {
          printed.push(request);
          return fakePdfBytes;
        },
      });
      const html = printed[0]?.html ?? "";
      assert.strictEqual(printed[0]?.slideCount, deck.slides.length);
      assert.include(html, "Revenue grew 18% in Q4");
      assert.include(html, "North America");
      assert.include(html, "Team plan");
      for (const kind of everyObjectChartKinds) {
        assert.include(html, `data-chart-kind="${kind}"`, kind);
      }
      for (const notes of allNotes) {
        assert.notInclude(html, notes);
      }
    }),
  );

  it.effect("exports to the Downloads folder under a free name and shows it in Finder", () =>
    Effect.gen(function* () {
      const downloads = makeTempDir("zeke-downloads-");
      writeFileSync(path.join(downloads, "Every-object.pptx"), "someone else's file");
      const harness = makeStudioHarness({ downloadsFolder: downloads });
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const created = yield* studio.createDocument({
          kind: "slides",
          title: "Every object",
          initialDocument: {
            schemaVersion: studioDocumentSchemaVersion,
            kind: "slides",
            docId: "every-object",
            title: "Every object",
            elements: [],
            assets: [],
            charts: [],
            metadata: {},
            body: {
              deck: { ...deck, slides: deck.slides.filter((s) => s.id !== "slide-picture") },
            },
          },
        });
        assert.isTrue(created.ok);
        if (!created.ok) return;
        const saved = yield* studio.saveDocumentExportToDownloads({
          fileId: created.data.file.fileId,
          format: "pptx",
          expectedScope: scopeA,
        });
        assert.isTrue(saved.ok);
        if (!saved.ok) return;
        assert.strictEqual(saved.data.fileName, "Every-object (1).pptx");
        assert.strictEqual(saved.data.folderName, "Downloads");
        assert.strictEqual(
          readFileSync(path.join(downloads, "Every-object.pptx"), "utf8"),
          "someone else's file",
        );
        assert.deepStrictEqual(readdirSync(downloads).toSorted(), [
          "Every-object (1).pptx",
          "Every-object.pptx",
        ]);

        const shown = yield* studio.showDocumentExport({ exportId: saved.data.exportId });
        assert.deepStrictEqual(shown, { ok: true, data: { shown: true } });
        assert.deepStrictEqual(harness.revealedPaths, [
          path.join(downloads, "Every-object (1).pptx"),
        ]);
        const unknown = yield* studio.showDocumentExport({ exportId: "not-one" });
        assert.deepStrictEqual(unknown, { ok: true, data: { shown: false } });

        // Once there is a newer save, only the latest copy is kept to export; earlier states
        // are silent checkpoints an agent restores, never exported by revision number.
        const patched = yield* studio.patchDocument({
          fileId: created.data.file.fileId,
          expectedBaseVersionId: created.data.version.versionId,
          ops: [{ op: "set_title", title: "Every object, again" }],
        });
        assert.isTrue(patched.ok);
        const older = yield* studio.saveDocumentExportToDownloads({
          fileId: created.data.file.fileId,
          format: "pptx",
          versionNumber: 1,
          expectedScope: scopeA,
        });
        assert.isFalse(older.ok);
        if (!older.ok) {
          assert.strictEqual(older.error, "not_found");
          assert.notInclude(older.message, "v1");
        }
        const latest = yield* studio.saveDocumentExportToDownloads({
          fileId: created.data.file.fileId,
          format: "pptx",
          versionNumber: 2,
          expectedScope: scopeA,
        });
        assert.isTrue(
          latest.ok && latest.data.isLatestVersion && !latest.data.fileName.includes("-v2"),
        );
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});
