import { assert, describe, it } from "@effect/vitest";
import {
  createDefaultStudioSheetsWorkbook,
  createDefaultStudioSlidesDeck,
  type StudioDocumentPatchOp,
  type StudioSlidesDeck,
} from "@zeke/shared";
import { Effect } from "effect";
import { rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { studioMaxSlidesUnusedAssetsPreviewBytes } from "../src/main/studio/studioSlidesAssets.ts";
import { cleanupTempDirs, makeTempDir } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA, scopeB } from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

const tinyPngBytes = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

const withPicture = (deck: StudioSlidesDeck, assetId: string): StudioSlidesDeck => ({
  ...deck,
  slides: deck.slides.map((slide, index) =>
    index === 0
      ? {
          ...slide,
          elements: [
            ...slide.elements,
            { id: "picture", kind: "image", x: 40, y: 40, width: 200, height: 200, assetId },
          ],
        }
      : slide,
  ),
});

describe("a save never fails because a picture's file is gone", () => {
  it.effect(
    "keeps a shown picture whose file is gone, drops it once unshown, still refuses another scope's or an escaping file, and opens the deck",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        const externalDir = makeTempDir("zeke-slides-missing-");
        const pngA = path.join(externalDir, "a.png");
        const pngB = path.join(externalDir, "b.png");
        writeFileSync(pngA, tinyPngBytes);
        writeFileSync(pngB, tinyPngBytes);

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;

          yield* harness.selectWorkspace(scopeB.accountId, scopeB.workspaceId);
          const importedB = yield* studio.importAttachments({ chatId: null, filePaths: [pngB] });
          assert.isTrue(importedB.ok);
          if (!importedB.ok) return;
          const otherScopeFileId = importedB.data[0]!.fileId!;
          yield* harness.selectWorkspace(scopeA.accountId, scopeA.workspaceId);

          const importedA = yield* studio.importAttachments({ chatId: null, filePaths: [pngA] });
          assert.isTrue(importedA.ok);
          if (!importedA.ok) return;
          const pictureFileId = importedA.data[0]!.fileId!;

          const plain = createDefaultStudioSlidesDeck("Missing picture");
          const shown = withPicture(plain, "pic");
          const created = yield* studio.createDocument({
            kind: "slides",
            title: "Missing picture",
            initialDocument: {
              schemaVersion: 1,
              kind: "slides",
              docId: "missing-picture",
              title: "Missing picture",
              elements: [],
              assets: [{ assetId: "pic", libraryFileId: pictureFileId, mimeType: "image/png" }],
              charts: [],
              metadata: {},
              body: { deck: shown },
            },
          });
          assert.isTrue(created.ok);
          if (!created.ok) return;
          const fileId = created.data.file.fileId;
          let versionId = created.data.version.versionId;

          const patch = (ops: ReadonlyArray<StudioDocumentPatchOp>) =>
            studio.patchDocument({ fileId, expectedBaseVersionId: versionId, ops: [...ops] });

          // The picture's file is gone from disk.
          const pictureRecord = yield* store.getLibraryFile(scopeA, pictureFileId);
          assert.isDefined(pictureRecord);
          if (pictureRecord === undefined) return;
          rmSync(path.join(dirs.scopeDir(scopeA), ...pictureRecord.storagePath.split("/")));

          // Opening the deck still works; the picture shows as unavailable.
          const opened = yield* studio.readLibraryFilePreview({ fileId, expectedScope: scopeA });
          assert.isTrue(opened.ok);
          assert.isTrue(opened.ok && opened.data.kind === "slides");
          if (!opened.ok || opened.data.kind !== "slides") return;
          assert.isUndefined(opened.data.resolvedAssets["pic"]);
          assert.deepStrictEqual(opened.data.unavailableAssetIds, ["pic"]);

          // A save of a deck that still shows it succeeds.
          const retitled = { ...shown, slides: shown.slides.map((s) => ({ ...s, title: "New" })) };
          const saved = yield* patch([{ op: "replace_body", body: { deck: retitled } }]);
          assert.isTrue(saved.ok);
          if (!saved.ok) return;
          versionId = saved.data.version.versionId;

          // A deleted library record counts as gone too.
          yield* store.deleteLibraryFile(scopeA, pictureFileId);
          const savedAgain = yield* patch([{ op: "replace_body", body: { deck: shown } }]);
          assert.isTrue(savedAgain.ok);
          if (!savedAgain.ok) return;
          versionId = savedAgain.data.version.versionId;

          // Once nothing shows it, the save drops its declaration.
          const dropped = yield* patch([{ op: "replace_body", body: { deck: plain } }]);
          assert.isTrue(dropped.ok);
          if (!dropped.ok) return;
          assert.deepStrictEqual(dropped.data.document.assets, []);
          versionId = dropped.data.version.versionId;
          const reread = yield* studio.readDocument({ fileId });
          assert.isTrue(reread.ok && reread.data.document.assets.length === 0);

          // Another scope's file stays refused, shown or not.
          for (const deck of [withPicture(plain, "other"), plain]) {
            const otherScope = yield* patch([
              {
                op: "upsert_asset",
                asset: { assetId: "other", libraryFileId: otherScopeFileId, mimeType: "image/png" },
              },
              { op: "replace_body", body: { deck } },
            ]);
            assert.isFalse(otherScope.ok);
            if (!otherScope.ok) assert.strictEqual(otherScope.error, "unauthorized_asset");
          }

          // A missing file whose recorded path leaves this scope's folder is never gone.
          for (const [escapeFileId, storagePath] of [
            ["escape-up", "library/../../escape/current/missing.png"],
            ["escape-absolute", path.join(externalDir, "missing.png")],
          ] as const) {
            yield* store.commitLibraryFileWithVersion(scopeA, {
              file: {
                fileId: escapeFileId,
                sourceChatId: null,
                origin: "generated",
                relativePath: "missing.png",
                storagePath,
                originalPath: storagePath,
                displayName: "missing.png",
                mimeType: "image/png",
                sizeBytes: 10,
              },
              version: {
                versionNumber: 1,
                runId: null,
                snapshotPath: `library/${escapeFileId}/versions/v1.png`,
                sha256: `escape-sha-${escapeFileId}`,
                sizeBytes: 10,
                pinned: true,
              },
            });
            for (const deck of [withPicture(plain, "escaped"), plain]) {
              const escaped = yield* patch([
                {
                  op: "upsert_asset",
                  asset: { assetId: "escaped", libraryFileId: escapeFileId, mimeType: "image/png" },
                },
                { op: "replace_body", body: { deck } },
              ]);
              assert.isFalse(escaped.ok);
              if (!escaped.ok) assert.strictEqual(escaped.error, "unauthorized_asset");
            }
          }
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "drops more unshown pictures whose file is gone than a patch holds, refuses a symlink, and leaves Sheets as it was",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        const externalDir = makeTempDir("zeke-slides-many-gone-");
        const png = path.join(externalDir, "a.png");
        writeFileSync(png, tinyPngBytes);

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;

          const imported = yield* studio.importAttachments({ chatId: null, filePaths: [png] });
          assert.isTrue(imported.ok);
          if (!imported.ok) return;
          const record = yield* store.getLibraryFile(scopeA, imported.data[0]!.fileId!);
          assert.isDefined(record);
          if (record === undefined) return;
          const libraryDir = path.posix.dirname(record.storagePath);
          const addRecord = (fileId: string) =>
            store.commitLibraryFileWithVersion(scopeA, {
              file: {
                fileId,
                sourceChatId: null,
                origin: "generated",
                relativePath: `${fileId}.png`,
                storagePath: `${libraryDir}/${fileId}.png`,
                originalPath: `${libraryDir}/${fileId}.png`,
                displayName: `${fileId}.png`,
                mimeType: "image/png",
                sizeBytes: 10,
              },
              version: {
                versionNumber: 1,
                runId: null,
                snapshotPath: `library/${fileId}/versions/v1.png`,
                sha256: `sha-${fileId}`,
                sizeBytes: 10,
                pinned: true,
              },
            });

          // Each record's file is missing from this scope's own library.
          const goneIds = Array.from({ length: 250 }, (_, i) => `gone-${i}`);
          for (const id of goneIds) yield* addRecord(id);

          const plain = createDefaultStudioSlidesDeck("Many gone");
          const showingAll: StudioSlidesDeck = {
            ...plain,
            slides: Array.from({ length: Math.ceil(goneIds.length / 64) }, (_, s) => ({
              ...plain.slides[0]!,
              id: `pictures-${s}`,
              elements: goneIds.slice(s * 64, s * 64 + 64).map((assetId) => ({
                id: `photo-${assetId}`,
                kind: "image" as const,
                x: 0,
                y: 0,
                width: 10,
                height: 10,
                assetId,
              })),
            })),
          };
          const created = yield* studio.createDocument({
            kind: "slides",
            title: "Many gone",
            initialDocument: {
              schemaVersion: 1,
              kind: "slides",
              docId: "many-gone",
              title: "Many gone",
              elements: [],
              assets: goneIds.map((id) => ({
                assetId: id,
                libraryFileId: id,
                mimeType: "image/png",
              })),
              charts: [],
              metadata: {},
              body: { deck: showingAll },
            },
          });
          assert.isTrue(created.ok);
          if (!created.ok) return;
          assert.strictEqual(created.data.document.assets.length, goneIds.length);
          const fileId = created.data.file.fileId;

          // One save unshows all 250 without removing any; each declaration is dropped.
          const saved = yield* studio.patchDocument({
            fileId,
            expectedBaseVersionId: created.data.version.versionId,
            ops: [{ op: "replace_body", body: { deck: plain } }],
          });
          assert.isTrue(saved.ok);
          if (!saved.ok) return;
          assert.deepStrictEqual(saved.data.document.assets, []);

          // A symlink in this scope's library is never gone, even unshown.
          yield* addRecord("linked");
          symlinkSync(
            png,
            path.join(dirs.scopeDir(scopeA), ...libraryDir.split("/"), "linked.png"),
          );
          const linked = yield* studio.patchDocument({
            fileId,
            expectedBaseVersionId: saved.data.version.versionId,
            ops: [
              {
                op: "upsert_asset",
                asset: { assetId: "linked", libraryFileId: "linked", mimeType: "image/png" },
              },
              { op: "replace_body", body: { deck: plain } },
            ],
          });
          assert.isFalse(linked.ok);
          if (!linked.ok) assert.strictEqual(linked.error, "unauthorized_asset");

          // Sheets shows no pictures, so it still refuses one whose file is gone.
          const workbook = createDefaultStudioSheetsWorkbook("Sheet");
          const sheets = yield* studio.createDocument({
            kind: "sheets",
            title: "Sheet",
            initialBody: { workbook },
          });
          assert.isTrue(sheets.ok);
          if (!sheets.ok) return;
          const sheetsSaved = yield* studio.patchDocument({
            fileId: sheets.data.file.fileId,
            expectedBaseVersionId: sheets.data.version.versionId,
            ops: [
              {
                op: "upsert_asset",
                asset: { assetId: "gone", libraryFileId: "gone-0", mimeType: "image/png" },
              },
              { op: "replace_body", body: { workbook } },
            ],
          });
          assert.isFalse(sheetsSaved.ok);
          if (!sheetsSaved.ok) assert.strictEqual(sheetsSaved.error, "unauthorized_asset");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "refuses a gone picture nothing shows that the request itself declares, and drops one the base version declared",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        const externalDir = makeTempDir("zeke-slides-new-gone-");
        const liveA = path.join(externalDir, "live.png");
        const gonePng = path.join(externalDir, "gone.png");
        writeFileSync(liveA, tinyPngBytes);
        writeFileSync(gonePng, tinyPngBytes);

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;

          const imported = yield* studio.importAttachments({
            chatId: null,
            filePaths: [liveA, gonePng],
          });
          assert.isTrue(imported.ok);
          if (!imported.ok) return;
          const liveFileId = imported.data[0]!.fileId!;
          const goneFileId = imported.data[1]!.fileId!;
          yield* store.deleteLibraryFile(scopeA, goneFileId);

          const plain = createDefaultStudioSlidesDeck("New gone");
          const envelope = (assets: ReadonlyArray<{ assetId: string; libraryFileId: string }>) => ({
            schemaVersion: 1 as const,
            kind: "slides" as const,
            docId: "new-gone",
            title: "New gone",
            elements: [],
            assets: assets.map((asset) => ({ ...asset, mimeType: "image/png" })),
            charts: [],
            metadata: {},
            body: { deck: plain },
          });

          // A new document has no base, so declaring the gone picture is refused.
          const createdGone = yield* studio.createDocument({
            kind: "slides",
            title: "New gone",
            initialDocument: envelope([{ assetId: "gone", libraryFileId: goneFileId }]),
          });
          assert.isFalse(createdGone.ok);
          if (!createdGone.ok) assert.strictEqual(createdGone.error, "unauthorized_asset");

          const created = yield* studio.createDocument({
            kind: "slides",
            title: "New gone",
            initialDocument: envelope([{ assetId: "pic", libraryFileId: liveFileId }]),
          });
          assert.isTrue(created.ok);
          if (!created.ok) return;
          const fileId = created.data.file.fileId;
          const versionId = created.data.version.versionId;
          const patch = (ops: ReadonlyArray<StudioDocumentPatchOp>) =>
            studio.patchDocument({ fileId, expectedBaseVersionId: versionId, ops: [...ops] });

          // A patch that declares it, under a new id or one the base points elsewhere, is refused.
          for (const assetId of ["gone", "pic"]) {
            const declared = yield* patch([
              {
                op: "upsert_asset",
                asset: { assetId, libraryFileId: goneFileId, mimeType: "image/png" },
              },
            ]);
            assert.isFalse(declared.ok);
            if (!declared.ok) assert.strictEqual(declared.error, "unauthorized_asset");
          }

          // Once the base's own picture is gone, a save drops its declaration.
          yield* store.deleteLibraryFile(scopeA, liveFileId);
          const dropped = yield* patch([{ op: "replace_body", body: { deck: plain } }]);
          assert.isTrue(dropped.ok);
          if (dropped.ok) assert.deepStrictEqual(dropped.data.document.assets, []);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "reports an unshown picture whose file is gone even after the others used up the preview budget",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        const externalDir = makeTempDir("zeke-slides-budget-");
        const bigPng = path.join(externalDir, "big.png");
        const gonePng = path.join(externalDir, "gone.png");
        // Only the magic bytes are sniffed, so padding makes a picture as large as the budget.
        writeFileSync(
          bigPng,
          Buffer.concat([
            tinyPngBytes,
            Buffer.alloc(studioMaxSlidesUnusedAssetsPreviewBytes - tinyPngBytes.byteLength),
          ]),
        );
        writeFileSync(gonePng, tinyPngBytes);

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;

          const imported = yield* studio.importAttachments({
            chatId: null,
            filePaths: [gonePng, bigPng],
          });
          assert.isTrue(imported.ok);
          if (!imported.ok) return;
          const goneFileId = imported.data[0]!.fileId!;
          const bigFileId = imported.data[1]!.fileId!;

          const deck = createDefaultStudioSlidesDeck("Budget");
          const created = yield* studio.createDocument({
            kind: "slides",
            title: "Budget",
            initialDocument: {
              schemaVersion: 1,
              kind: "slides",
              docId: "budget",
              title: "Budget",
              elements: [],
              // Unshown pictures load newest first: the big one spends the budget before this one.
              assets: [
                { assetId: "gone", libraryFileId: goneFileId, mimeType: "image/png" },
                { assetId: "big", libraryFileId: bigFileId, mimeType: "image/png" },
              ],
              charts: [],
              metadata: {},
              body: { deck },
            },
          });
          assert.isTrue(created.ok);
          if (!created.ok) return;

          const goneRecord = yield* store.getLibraryFile(scopeA, goneFileId);
          assert.isDefined(goneRecord);
          if (goneRecord === undefined) return;
          rmSync(path.join(dirs.scopeDir(scopeA), ...goneRecord.storagePath.split("/")));

          const opened = yield* studio.readLibraryFilePreview({
            fileId: created.data.file.fileId,
            expectedScope: scopeA,
          });
          assert.isTrue(opened.ok && opened.data.kind === "slides");
          if (!opened.ok || opened.data.kind !== "slides") return;
          assert.deepStrictEqual(Object.keys(opened.data.resolvedAssets), ["big"]);
          assert.deepStrictEqual(opened.data.unavailableAssetIds, ["gone"]);
        }).pipe(Effect.provide(harness.layer));
      }),
  );
});
