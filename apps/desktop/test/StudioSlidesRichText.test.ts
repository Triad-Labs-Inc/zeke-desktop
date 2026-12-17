import { assert, describe, it } from "@effect/vitest";
import {
  extractSlidesDeckFromEnvelope,
  studioDocumentSchemaVersion,
  type StudioSlidesDeck,
  type StudioSlideTextElement,
} from "@zeke/shared";
import { Effect } from "effect";
import { afterEach } from "vitest";
import { Studio } from "../src/main/studio/Studio.ts";
import type { StudioSlidesPdfPrintRequest } from "../src/main/studio/studioSlidesPdfExport.ts";
import { openSafeZip } from "../src/office/ooxmlZip.ts";
import {
  parseSafeXml,
  xmlChild,
  xmlChildren,
  xmlCollectText,
  type XmlNode,
} from "../src/office/safeXml.ts";
import { cleanupTempDirs } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness } from "./studioServiceTestHelpers.ts";
import { makeRichDeck, makeViewerDeckV1, richBody } from "./studioSlidesFixtures.ts";

afterEach(() => {
  cleanupTempDirs();
});

const initialDocumentFor = (deck: unknown) => ({
  schemaVersion: studioDocumentSchemaVersion,
  kind: "slides" as const,
  docId: "rich-deck",
  title: "Rich Deck",
  elements: [],
  assets: [],
  charts: [],
  metadata: {},
  body: { deck },
});

/** The schema version as written to disk, before any reader migrates it. */
const storedSchemaVersion = (body: Readonly<Record<string, unknown>> | undefined): unknown => {
  const deck = body?.deck;
  return typeof deck === "object" && deck !== null && "schemaVersion" in deck
    ? deck.schemaVersion
    : undefined;
};

const runsOf = (paragraph: XmlNode) =>
  xmlChildren(paragraph, "r").map((run) => ({
    text: xmlCollectText(run),
    props: xmlChild(run, "rPr")!,
  }));

const collectByLocalName = (node: XmlNode, localName: string): Array<XmlNode> => {
  const found: Array<XmlNode> = [];
  const walk = (current: XmlNode) => {
    if (current.local === localName) {
      found.push(current);
    }
    for (const child of current.children) {
      walk(child);
    }
  };
  walk(node);
  return found;
};

describe("Slides deck format 2", () => {
  it.effect(
    "keeps rich text through save, reopen, agent edits to another slide, PDF and PowerPoint export",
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
          const deck = makeRichDeck();

          const created = yield* studio.createDocument({
            kind: "slides",
            title: "Rich Deck",
            initialDocument: initialDocumentFor(deck),
          });
          assert.isTrue(created.ok);
          if (!created.ok) return;
          const fileId = created.data.file.fileId;

          // Reopen: the stored deck is version 2 and identical.
          const reopened = yield* studio.readDocument({ fileId });
          assert.isTrue(reopened.ok);
          if (!reopened.ok) return;
          assert.strictEqual(storedSchemaVersion(reopened.data.document.body), 2);
          const storedDeck = extractSlidesDeckFromEnvelope(reopened.data.document);
          assert.deepStrictEqual(storedDeck, deck);
          if (storedDeck === null) return;

          // An agent edits slide 2, still writing version 1 text.
          const agentDeck = {
            ...storedDeck,
            slides: [
              storedDeck.slides[0],
              {
                ...storedDeck.slides[1],
                elements: [
                  {
                    id: "s2-title",
                    kind: "text",
                    x: 64,
                    y: 64,
                    width: 900,
                    height: 100,
                    text: "Edited by an agent",
                    bullets: ["First point"],
                  },
                ],
              },
            ],
          };
          const agentPatch = yield* studio.patchDocument({
            fileId,
            expectedBaseVersionId: reopened.data.version.versionId,
            ops: [{ op: "replace_body", body: { deck: agentDeck } }],
          });
          assert.isTrue(agentPatch.ok);
          if (!agentPatch.ok) return;

          const afterAgent = yield* studio.readDocument({ fileId });
          assert.isTrue(afterAgent.ok);
          if (!afterAgent.ok) return;
          assert.strictEqual(storedSchemaVersion(afterAgent.data.document.body), 2);
          const afterDeck = extractSlidesDeckFromEnvelope(afterAgent.data.document);
          assert.isNotNull(afterDeck);
          if (afterDeck === null) return;
          assert.deepStrictEqual(afterDeck.slides[0], deck.slides[0]);
          assert.deepStrictEqual(afterDeck.slides[1]!.elements[0], {
            id: "s2-title",
            kind: "text",
            x: 64,
            y: 64,
            width: 900,
            height: 100,
            paragraphs: [
              { runs: [{ text: "Edited by an agent" }] },
              { bullet: true, runs: [{ text: "First point" }] },
            ],
          });

          // A whole version 1 deck from an agent is accepted and stored as version 2.
          const v1Accepted = yield* studio.patchDocument({
            fileId,
            expectedBaseVersionId: afterAgent.data.version.versionId,
            ops: [
              {
                op: "replace_body",
                body: {
                  deck: {
                    ...makeViewerDeckV1("unused"),
                    slides: makeViewerDeckV1("unused").slides.slice(0, 1),
                  },
                },
              },
            ],
          });
          assert.isTrue(v1Accepted.ok);
          const afterV1 = yield* studio.readDocument({ fileId });
          assert.isTrue(afterV1.ok);
          if (!afterV1.ok) return;
          assert.strictEqual(storedSchemaVersion(afterV1.data.document.body), 2);

          // Put the rich deck back and export it.
          const restored = yield* studio.patchDocument({
            fileId,
            expectedBaseVersionId: afterV1.data.version.versionId,
            ops: [{ op: "replace_body", body: { deck: afterDeck } }],
          });
          assert.isTrue(restored.ok);

          const pdf = yield* studio.exportDocument({ fileId, format: "pdf" });
          assert.isTrue(pdf.ok);
          assert.strictEqual(printRequests.length, 1);
          const html = printRequests[0]!.html;
          assert.include(
            html,
            `<tspan font-style="italic" text-decoration="underline" fill="#C2603F">Lead</tspan> text`,
          );
          assert.include(html, `<tspan font-weight="700">Bridge</tspan> line`);
          assert.include(html, "Edited by an agent");
          assert.isAbove(
            html.indexOf(`data-element-id="cover"`),
            html.indexOf(`data-element-id="rich-body"`),
          );
          assert.isFalse(html.includes("Rich text notes."), "speaker notes stay out of the PDF");

          const pptx = yield* studio.exportDocument({ fileId, format: "pptx" });
          assert.isTrue(pptx.ok);
          if (!pptx.ok || pptx.data.contentBase64 === undefined) return;
          const zip = openSafeZip(new Uint8Array(Buffer.from(pptx.data.contentBase64, "base64")));
          const slideXml = yield* Effect.promise(() => zip.readEntryText("ppt/slides/slide1.xml"));
          const root = parseSafeXml(slideXml);

          for (const paragraph of collectByLocalName(root, "p")) {
            const propertyIndexes = paragraph.children
              .map((child, index) => (child.local === "pPr" ? index : -1))
              .filter((index) => index >= 0);
            assert.isAtMost(propertyIndexes.length, 1);
            if (propertyIndexes.length === 1) {
              assert.strictEqual(propertyIndexes[0], 0);
            }
          }

          const body = collectByLocalName(root, "txBody").find((node) =>
            xmlCollectText(node).includes("Lead"),
          );
          assert.isDefined(body);
          if (body === undefined) return;
          const paragraphs = xmlChildren(body, "p");
          assert.strictEqual(paragraphs.length, 4);
          assert.deepStrictEqual(
            paragraphs.map((p) => {
              const props = xmlChild(p, "pPr");
              return props !== undefined && xmlChild(props, "buChar") !== undefined;
            }),
            [false, true, false, true],
          );
          const lead = runsOf(paragraphs[0]!);
          assert.deepStrictEqual(
            lead.map((r) => r.text),
            ["Lead", " text"],
          );
          assert.strictEqual(lead[0]!.props.attrs.i, "1");
          assert.strictEqual(lead[0]!.props.attrs.u, "sng");
          assert.strictEqual(
            xmlChild(xmlChild(lead[0]!.props, "solidFill")!, "srgbClr")!.attrs.val,
            "C2603F",
          );
          assert.isUndefined(lead[1]!.props.attrs.u);

          const bulletA = runsOf(paragraphs[1]!);
          assert.deepStrictEqual(
            bulletA.map((r) => r.text),
            ["Bullet", " A"],
          );
          assert.strictEqual(bulletA[0]!.props.attrs.b, "1");
          assert.notStrictEqual(bulletA[1]!.props.attrs.b, "1");

          assert.strictEqual(runsOf(paragraphs[2]!)[0]!.props.attrs.b, "1");
          const bulletB = runsOf(paragraphs[3]!);
          assert.deepStrictEqual(
            bulletB.map((r) => r.text),
            ["Bullet ", "B"],
          );
          assert.strictEqual(bulletB[1]!.props.attrs.i, "1");

          // The shape above the text box comes after it in the slide's shape tree.
          assert.isAbove(slideXml.indexOf("111111"), slideXml.indexOf("Lead"));

          const notesXml = yield* Effect.promise(() =>
            zip.readEntryText("ppt/notesSlides/notesSlide1.xml"),
          );
          assert.include(notesXml, "Rich text notes.");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "accepts a heavily formatted 100-slide deck within the document limits, and still scans the rest of the body",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const deck = makeHeavilyFormattedDeck();
          // The generic scan counts every JSON value; this deck is far past its 20,000.
          assert.isAbove(countJsonValues(deck), 20_000);

          const started = performance.now();
          const created = yield* studio.createDocument({
            kind: "slides",
            title: "Heavy Deck",
            initialDocument: { ...initialDocumentFor(deck), docId: "heavy-deck" },
          });
          const elapsedMs = performance.now() - started;
          assert.isTrue(created.ok);
          assert.isBelow(elapsedMs, 5_000);

          // A person can type a web address in a text box.
          const withLink = yield* studio.createDocument({
            kind: "slides",
            title: "Links",
            initialDocument: {
              ...initialDocumentFor({
                ...makeRichDeck(),
                slides: [
                  {
                    id: "s1",
                    elements: [
                      {
                        ...richBody,
                        paragraphs: [{ runs: [{ text: "See https://example.com/notes" }] }],
                      },
                    ],
                  },
                ],
              }),
              docId: "links-deck",
            },
          });
          assert.isTrue(withLink.ok);

          // Keys beside the deck are still scanned for host paths and URLs.
          const smuggled = yield* studio.createDocument({
            kind: "slides",
            title: "Smuggled",
            initialDocument: {
              ...initialDocumentFor(makeRichDeck()),
              docId: "smuggled-deck",
              body: { deck: makeRichDeck(), backgroundImage: "file:///etc/passwd" },
            },
          });
          assert.isFalse(smuggled.ok);
          if (!smuggled.ok) {
            assert.strictEqual(smuggled.error, "unauthorized_asset");
          }
        }).pipe(Effect.provide(harness.layer));
      }),
  );
});

const countJsonValues = (value: unknown): number => {
  if (Array.isArray(value)) {
    return 1 + value.reduce((sum: number, item) => sum + countJsonValues(item), 0);
  }
  if (typeof value === "object" && value !== null) {
    return 1 + Object.values(value).reduce((sum: number, item) => sum + countJsonValues(item), 0);
  }
  return 1;
};

/** 100 slides, each with 10 text boxes of 8 paragraphs of 4 formatted runs. */
const makeHeavilyFormattedDeck = (): StudioSlidesDeck => ({
  ...makeRichDeck(),
  slides: Array.from({ length: 100 }, (_slide, s) => ({
    id: `slide-${s}`,
    title: `Slide ${s}`,
    notes: "Speaker notes for this slide.",
    elements: Array.from({ length: 10 }, (_, e): StudioSlideTextElement => ({
      ...richBody,
      id: `s${s}-t${e}`,
      y: e * 70,
      height: 60,
      paragraphs: Array.from({ length: 8 }, (_paragraph, p) => ({
        ...(p % 2 === 1 ? { bullet: true as const } : {}),
        runs: [
          { text: "Bold ", bold: true as const },
          { text: "italic ", italic: true as const },
          { text: "underlined ", underline: true as const },
          { text: `coloured ${p}`, color: "#C2603F" },
        ],
      })),
    })),
  })),
});
