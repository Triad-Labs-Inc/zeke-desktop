import { assert, describe, it } from "@effect/vitest";
import type { StudioSheetsWorkbook } from "@zeke/shared";
import { Effect } from "effect";
import { afterEach } from "vitest";
import { Studio } from "../src/main/studio/Studio.ts";
import { cleanupTempDirs } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness } from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

const sampleWorkbook: StudioSheetsWorkbook = {
  schemaVersion: 1,
  sheets: [
    {
      sheetId: "sheet-1",
      name: "Summary",
      index: 0,
      frozenRows: 1,
      cells: {
        A1: { input: "Item", style: { bold: true } },
        B1: { input: "Value", style: { bold: true } },
        A2: { input: "Alpha" },
        B2: { input: "100" },
        A3: { input: "Beta" },
        B3: { input: "=B2*2" },
      },
    },
  ],
  charts: [
    {
      id: "summary-chart",
      sheetId: "sheet-1",
      kind: "column",
      title: "Summary",
      categoriesRange: "A2:A3",
      seriesRanges: [{ id: "vals", name: "Value", range: "B2:B3" }],
    },
  ],
};

describe("Native Sheets preview reader (Main -> StudioLibraryFileSheetsPreviewPayload)", () => {
  it.effect(
    "returns validated kind='sheets' preview payload with evaluated workbook, bound charts, and historical read-only metadata",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const created = yield* studio.createDocument({
            kind: "sheets",
            title: "Summary Model",
            initialBody: { workbook: sampleWorkbook },
          });
          assert.isTrue(created.ok, !created.ok ? created.message : "");
          if (!created.ok) return;

          const fileId = created.data.file.fileId;
          const previewV1 = yield* studio.readLibraryFilePreview({ fileId });
          assert.isTrue(previewV1.ok, !previewV1.ok ? previewV1.message : "");
          if (!previewV1.ok) return;
          assert.strictEqual(previewV1.data.kind, "sheets");
          if (previewV1.data.kind !== "sheets") return;

          assert.strictEqual(previewV1.data.isLatest, true);
          assert.strictEqual(previewV1.data.versionNumber, 1);
          assert.strictEqual(previewV1.data.workbook.sheets[0]?.cells.B3?.value, 200);
          assert.strictEqual(previewV1.data.charts.length, 1);
          assert.deepStrictEqual(previewV1.data.charts[0]?.series[0]?.values, [100, 200]);

          // Patch B2 -> 250 (creates v2) and confirm historical v1 preview reports isLatest=false.
          const patched = yield* studio.patchDocument({
            fileId,
            expectedBaseVersionId: created.data.version.versionId,
            expectedBaseVersionNumber: 1,
            ops: [
              {
                op: "replace_body",
                body: {
                  sheetOps: [
                    { op: "set_cells", sheetId: "sheet-1", cells: { B2: { input: "250" } } },
                  ],
                },
              },
            ],
          });
          assert.isTrue(patched.ok);

          const latestPreview = yield* studio.readLibraryFilePreview({ fileId });
          assert.isTrue(latestPreview.ok);
          if (latestPreview.ok && latestPreview.data.kind === "sheets") {
            assert.strictEqual(latestPreview.data.isLatest, true);
            assert.strictEqual(latestPreview.data.versionNumber, 2);
            assert.strictEqual(latestPreview.data.workbook.sheets[0]?.cells.B3?.value, 500);
            assert.deepStrictEqual(latestPreview.data.charts[0]?.series[0]?.values, [250, 500]);
          }

          const historicalPreview = yield* studio.readLibraryFilePreview({
            fileId,
            versionNumber: 1,
          });
          assert.isTrue(historicalPreview.ok);
          if (historicalPreview.ok && historicalPreview.data.kind === "sheets") {
            assert.strictEqual(historicalPreview.data.isLatest, false);
            assert.strictEqual(historicalPreview.data.versionNumber, 1);
            assert.strictEqual(historicalPreview.data.workbook.sheets[0]?.cells.B3?.value, 200);
          }

          // Stale optimistic base version returns structured `version_conflict` with latest v2 metadata.
          const conflict = yield* studio.patchDocument({
            fileId,
            expectedBaseVersionId: created.data.version.versionId,
            expectedBaseVersionNumber: 1,
            ops: [
              {
                op: "replace_body",
                body: {
                  sheetOps: [
                    { op: "set_cells", sheetId: "sheet-1", cells: { B2: { input: "999" } } },
                  ],
                },
              },
            ],
          });
          assert.isFalse(conflict.ok);
          if (!conflict.ok) {
            assert.strictEqual(conflict.error, "version_conflict");
            assert.strictEqual(conflict.latestVersion?.versionNumber, 2);
          }
        }).pipe(Effect.provide(harness.layer));
      }),
  );
});
