import { assert, describe, it } from "@effect/vitest";
import {
  createDefaultStudioSlidesDeck,
  type StudioDocumentPatchOp,
  type StudioSlidesDeck,
} from "@zeke/shared";
import { Effect } from "effect";
import { rmSync, writeFileSync } from "node:fs";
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
    "keeps a shown picture whose file is gone, drops it once unshown, still refuses another scope's file, and opens the deck",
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

          // Once nothing shows it, keeping the declaration is refused; dropping it saves.
          const keptUnshown = yield* patch([{ op: "replace_body", body: { deck: plain } }]);
          assert.isFalse(keptUnshown.ok);
          if (!keptUnshown.ok) assert.strictEqual(keptUnshown.error, "unauthorized_asset");
          const dropped = yield* patch([
            { op: "remove_asset", assetId: "pic" },
            { op: "replace_body", body: { deck: plain } },
          ]);
          assert.isTrue(dropped.ok);
          if (!dropped.ok) return;
          versionId = dropped.data.version.versionId;

          // Another scope's file stays refused even while a slide shows it.
          const otherScope = yield* patch([
            {
              op: "upsert_asset",
              asset: { assetId: "other", libraryFileId: otherScopeFileId, mimeType: "image/png" },
            },
            { op: "replace_body", body: { deck: withPicture(plain, "other") } },
          ]);
          assert.isFalse(otherScope.ok);
          if (!otherScope.ok) assert.strictEqual(otherScope.error, "unauthorized_asset");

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
            const escaped = yield* patch([
              {
                op: "upsert_asset",
                asset: { assetId: "escaped", libraryFileId: escapeFileId, mimeType: "image/png" },
              },
              { op: "replace_body", body: { deck: withPicture(plain, "escaped") } },
            ]);
            assert.isFalse(escaped.ok);
            if (!escaped.ok) assert.strictEqual(escaped.error, "unauthorized_asset");
          }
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
