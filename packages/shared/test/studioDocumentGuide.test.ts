import { assert, describe, it } from "@effect/vitest";
import { Option, Schema } from "effect";
import {
  applyStudioSheetPatchOps,
  checkStudioDeckOverflow,
  getStudioDocumentGuide,
  StudioDocumentCreateRequestSchema,
  StudioDocumentGuideResultSchema,
  StudioDocumentPatchRequestSchema,
  studioDocumentToolNames,
  studioDocumentToolSchemas,
  validateStudioSheetsWorkbook,
  validateStudioSlidesDeck,
} from "../src/index.ts";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

describe("studioDocumentGuide", () => {
  it("slides guide validates against its wire schema and its create/patch examples pass deck + overflow validation", () => {
    const guide = getStudioDocumentGuide("slides");
    const decodedGuide = Schema.decodeUnknownOption(StudioDocumentGuideResultSchema)(guide);
    assert.isTrue(Option.isSome(decodedGuide));
    assert.strictEqual(guide.kind, "slides");

    const decodedCreate = Schema.decodeUnknownOption(StudioDocumentCreateRequestSchema)(
      guide.examples.create,
    );
    assert.isTrue(Option.isSome(decodedCreate));
    if (Option.isNone(decodedCreate)) return;

    const validatedCreateDeck = validateStudioSlidesDeck(decodedCreate.value.initialBody?.deck);
    assert.isTrue(
      validatedCreateDeck.ok,
      validatedCreateDeck.ok ? undefined : JSON.stringify(validatedCreateDeck.issues),
    );
    if (validatedCreateDeck.ok) {
      const overflow = checkStudioDeckOverflow(validatedCreateDeck.value);
      assert.deepStrictEqual(overflow, []);
    }

    const patchExample = guide.examples.patch;
    assert.isTrue(isRecord(patchExample));
    if (!isRecord(patchExample)) return;
    const decodedPatch = Schema.decodeUnknownOption(StudioDocumentPatchRequestSchema)({
      ...patchExample,
      fileId: "file-example-1",
    });
    assert.isTrue(Option.isSome(decodedPatch));
    if (Option.isNone(decodedPatch)) return;

    const firstOp = decodedPatch.value.ops[0];
    assert.isDefined(firstOp);
    assert.strictEqual(firstOp.op, "replace_body");
    if (firstOp.op !== "replace_body") return;

    const validatedPatchDeck = validateStudioSlidesDeck(firstOp.body.deck);
    assert.isTrue(
      validatedPatchDeck.ok,
      validatedPatchDeck.ok ? undefined : JSON.stringify(validatedPatchDeck.issues),
    );
    if (validatedPatchDeck.ok) {
      assert.deepStrictEqual(checkStudioDeckOverflow(validatedPatchDeck.value), []);
    }
  });

  it("sheets guide validates against its wire schema and its create/patch examples pass workbook + sheetOps validation", () => {
    const guide = getStudioDocumentGuide("sheets");
    const decodedGuide = Schema.decodeUnknownOption(StudioDocumentGuideResultSchema)(guide);
    assert.isTrue(Option.isSome(decodedGuide));
    assert.strictEqual(guide.kind, "sheets");

    const decodedCreate = Schema.decodeUnknownOption(StudioDocumentCreateRequestSchema)(
      guide.examples.create,
    );
    assert.isTrue(Option.isSome(decodedCreate));
    if (Option.isNone(decodedCreate)) return;

    const validatedWorkbook = validateStudioSheetsWorkbook(
      decodedCreate.value.initialBody?.workbook,
    );
    assert.isTrue(
      validatedWorkbook.ok,
      validatedWorkbook.ok ? undefined : JSON.stringify(validatedWorkbook.issues),
    );
    if (!validatedWorkbook.ok) return;

    const patchExample = guide.examples.patch;
    assert.isTrue(isRecord(patchExample));
    if (!isRecord(patchExample)) return;
    const decodedPatch = Schema.decodeUnknownOption(StudioDocumentPatchRequestSchema)({
      ...patchExample,
      fileId: "file-example-2",
    });
    assert.isTrue(Option.isSome(decodedPatch));
    if (Option.isNone(decodedPatch)) return;

    const firstOp = decodedPatch.value.ops[0];
    assert.isDefined(firstOp);
    assert.strictEqual(firstOp.op, "replace_body");
    if (firstOp.op !== "replace_body") return;

    const applied = applyStudioSheetPatchOps(validatedWorkbook.value, firstOp.body.sheetOps);
    assert.isTrue(applied.ok, applied.ok ? undefined : applied.message);
    if (applied.ok) {
      const revalidated = validateStudioSheetsWorkbook(applied.workbook);
      assert.isTrue(revalidated.ok);
    }
  });

  it("exposes guide and preview tools in canonical schemas and points create/patch at studio_document_guide", () => {
    const names = studioDocumentToolSchemas.map((schema) => schema.name);
    assert.include(names, studioDocumentToolNames.guide);
    assert.include(names, studioDocumentToolNames.preview);

    const createSchema = studioDocumentToolSchemas.find(
      (schema) => schema.name === studioDocumentToolNames.create,
    );
    const patchSchema = studioDocumentToolSchemas.find(
      (schema) => schema.name === studioDocumentToolNames.patch,
    );
    assert.isDefined(createSchema);
    assert.isDefined(patchSchema);
    assert.include(createSchema.description, studioDocumentToolNames.guide);
    assert.include(patchSchema.description, studioDocumentToolNames.guide);
  });

  it("documents exact numeric bounds matching slide element validators", () => {
    const guide = getStudioDocumentGuide("slides");
    const serialized = JSON.stringify(guide.contract);
    assert.include(serialized, "[0, 40]");
    assert.include(serialized, "[0, 200]");
    assert.include(serialized, "[0, 120]");
    assert.include(serialized, "[8, 160]");
    assert.include(serialized, "[8, 64]");
    assert.include(serialized, "[0.8, 3]");

    // Verify boundary values documented in the guide are accepted and values just past them are rejected.
    const atLimit = validateStudioSlidesDeck({
      schemaVersion: 2,
      width: 1280,
      height: 720,
      slides: [
        {
          id: "s1",
          elements: [
            {
              id: "t1",
              kind: "text",
              x: 40,
              y: 40,
              width: 500,
              height: 300,
              fontSize: 160,
              borderRadius: 200,
              padding: 120,
              lineHeight: 3,
              paragraphs: [{ runs: [{ text: "Hi" }] }],
            },
            {
              id: "sh1",
              kind: "shape",
              shape: "roundRect",
              x: 600,
              y: 40,
              width: 200,
              height: 200,
              stroke: "#111111",
              strokeWidth: 40,
              borderRadius: 200,
            },
            {
              id: "tb1",
              kind: "table",
              x: 40,
              y: 400,
              width: 400,
              height: 200,
              fontSize: 64,
              rows: [["A"]],
            },
          ],
        },
      ],
    });
    assert.isTrue(atLimit.ok, atLimit.ok ? undefined : JSON.stringify(atLimit.issues));

    const overLimit = validateStudioSlidesDeck({
      schemaVersion: 2,
      width: 1280,
      height: 720,
      slides: [
        {
          id: "s1",
          elements: [
            {
              id: "t1",
              kind: "text",
              x: 40,
              y: 40,
              width: 500,
              height: 300,
              padding: 121,
              borderRadius: 201,
              paragraphs: [{ runs: [{ text: "Hi" }] }],
            },
            {
              id: "sh1",
              kind: "shape",
              shape: "roundRect",
              x: 600,
              y: 40,
              width: 200,
              height: 200,
              strokeWidth: 41,
            },
          ],
        },
      ],
    });
    assert.isFalse(overLimit.ok);
    if (!overLimit.ok) {
      assert.isAtLeast(overLimit.issues.length, 3);
    }
  });
});
