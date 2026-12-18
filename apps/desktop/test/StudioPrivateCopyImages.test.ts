import { assert, describe, it } from "@effect/vitest";
import type { StudioSheetsWorkbook } from "@zeke/shared";
import { Effect } from "effect";
import fs from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { StudioStoreIOError } from "../src/main/studio/store/studioStoreErrors.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { makeStudioPrivateCopier } from "../src/main/studio/studioPrivateCopy.ts";
import type { StudioPrivateCopyConverters } from "../src/main/studio/studioPrivateCopyConverters.ts";
import type { StudioPrivateCopyRequest } from "../src/studioPrivateCopyIpc.ts";
import { studioPrivateCopyNotices } from "../src/studioPrivateCopyKinds.ts";
import { cleanupTempDirs } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA, scopeB, wsAId } from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

/**
 * Taking a private copy of a Space document with images, the same for
 * every kind (`studioPrivateCopy.ts`): every image the state names is
 * downloaded with the session in the main process and checked by its
 * bytes before Studio is touched, added to the library, and named by the
 * new document; any failure leaves nothing in Studio. Workbooks hold no
 * images, so a test converter for them reads a state of its own that names
 * some; the rest is the real Studio, library and disk.
 */

const spaceDocId = "6f1c2b8e-1d4a-4e7b-9c3a-2b5d8e9f0a11";
const redId = "11111111-1111-4111-8111-111111111111";
const blueId = "22222222-2222-4222-8222-222222222222";

/** A PNG's signature and `IHDR` chunk, `width` by `height`, and `tag` after it. */
const png = (width: number, height: number, tag = "") => {
  const bytes = new Uint8Array(33 + tag.length);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  bytes.set(new TextEncoder().encode(tag), 33);
  return bytes;
};

const workbook: StudioSheetsWorkbook = {
  schemaVersion: 1,
  sheets: [{ sheetId: "sheet-1", name: "Gallery", index: 0, cells: { A1: { input: "Pics" } } }],
  charts: [],
};

/** A state of the test converter: the image ids it names. */
const stateNaming = (imageIds: ReadonlyArray<string>) =>
  new TextEncoder().encode(JSON.stringify({ imageIds }));

const idsOf = (state: Uint8Array): ReadonlyArray<string> => {
  const parsed: unknown = JSON.parse(new TextDecoder().decode(state));
  const ids =
    typeof parsed === "object" && parsed !== null && "imageIds" in parsed ? parsed.imageIds : [];
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
};

/** Names each image by its library file; `null` when one was not added or `refuse` says so. */
const converters = (refuse = false): StudioPrivateCopyConverters => ({
  sheets: {
    collectImageIds: idsOf,
    convert: (state, images) => {
      // Each image once, by the lowercase id the copy downloaded it under.
      const assets = [...new Set(idsOf(state).map((id) => id.toLowerCase()))].map((id) =>
        images.get(id),
      );
      if (refuse || assets.some((asset) => asset === undefined)) return null;
      return {
        initialBody: { workbook },
        assets: assets.flatMap((asset) =>
          asset === undefined
            ? []
            : [
                {
                  assetId: asset.assetId,
                  libraryFileId: asset.libraryFileId,
                  mimeType: asset.mimeType,
                },
              ],
        ),
      };
    },
  },
});

const takeRequest = (imageIds: ReadonlyArray<string>): StudioPrivateCopyRequest => ({
  expectedScope: scopeA,
  docId: spaceDocId,
  docKind: "sheets",
  title: "Gallery",
  spaceId: "space-gallery",
  spaceName: "Gallery",
  state: stateNaming(imageIds),
});

/** Every regular file under `root`, relative to it. */
const filesUnder = (root: string): ReadonlyArray<string> => {
  const found: Array<string> = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) found.push(path.relative(root, full));
    }
  };
  if (fs.existsSync(root)) walk(root);
  return found.toSorted();
};

const makeCopier = (
  images: ReadonlyMap<string, Uint8Array | null>,
  reads: Array<string>,
  options: { readonly refuse?: boolean; readonly signedIn?: boolean } = {},
) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const store = yield* StudioStore;
    return makeStudioPrivateCopier({
      studio,
      store,
      now: () => new Date("2026-12-18T12:00:00.000Z"),
      converters: converters(options.refuse),
      tokenFor: () =>
        Effect.succeed(
          options.signedIn === false
            ? ({ found: false, notice: "Sign in again." } as const)
            : ({ found: true, token: "session-token-secret" } as const),
        ),
      readImage: (token, workspaceId, docId, imageId) =>
        Effect.sync(() => {
          reads.push(`${token} ${workspaceId} ${docId} ${imageId}`);
          return images.get(imageId) ?? null;
        }),
    });
  });

/** What a failed copy must leave as it was: the library's files and the disk. */
const studioState = (studioRoot: string) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    const files = yield* store.listLibraryFiles(scopeA);
    return { files: files.map((file) => file.fileId).toSorted(), disk: filesUnder(studioRoot) };
  });

describe("Taking a private copy of a Space document with images", () => {
  it.effect("downloads each image once, adds it to the library, and the copy names it", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const store = yield* StudioStore;
        const red = png(4, 4, "red");
        const blue = png(8, 2, "blue");
        const reads: Array<string> = [];
        const copier = yield* makeCopier(
          new Map([
            [redId, red],
            [blueId, blue],
          ]),
          reads,
        );
        const answer = yield* copier.take(takeRequest([redId, blueId, redId.toUpperCase()]));
        assert.strictEqual(answer.status, "saved", JSON.stringify(answer));
        if (answer.status !== "saved") return;
        assert.deepStrictEqual(reads, [
          `session-token-secret ${wsAId} ${spaceDocId} ${redId}`,
          `session-token-secret ${wsAId} ${spaceDocId} ${blueId}`,
        ]);

        const read = yield* studio.readDocument({ fileId: answer.fileId, expectedScope: scopeA });
        assert.isTrue(read.ok);
        if (!read.ok) return;
        const assets = read.data.document.assets;
        assert.strictEqual(assets.length, 2);
        for (const [index, bytes] of [red, blue].entries()) {
          const asset = assets[index]!;
          assert.strictEqual(asset.mimeType, "image/png");
          const stored = yield* studio.readLibraryDocImage({
            expectedScope: scopeA,
            libraryFileId: asset.libraryFileId,
          });
          assert.deepStrictEqual(stored.ok ? stored.data : null, bytes);
        }
        const listed = (yield* store.listLibraryFiles(scopeA)).map((file) => file.displayName);
        assert.sameMembers(listed, ["Gallery.sheets.json", "image-1.png", "image-2.png"]);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("an image that cannot be downloaded or is not a picture fails before Studio", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const before = yield* studioState(harness.studioRoot);
        for (const images of [
          new Map([[redId, png(4, 4)]]),
          new Map([
            [redId, png(4, 4)],
            [blueId, new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>")],
          ]),
          new Map([
            [redId, png(4, 4)],
            [blueId, png(100_000, 100_000)],
          ]),
        ]) {
          const copier = yield* makeCopier(images, []);
          assert.deepStrictEqual(yield* copier.take(takeRequest([redId, blueId])), {
            status: "failed",
            reason: "failed",
            message: studioPrivateCopyNotices.imagesUnavailable,
          });
        }
        const signedOut = yield* makeCopier(new Map([[redId, png(4, 4)]]), [], {
          signedIn: false,
        });
        assert.strictEqual((yield* signedOut.take(takeRequest([redId]))).status, "failed");
        // Ids that are not a Space image's are refused outright.
        const odd = yield* makeCopier(new Map(), []);
        assert.strictEqual(
          (yield* odd.take(takeRequest(["../../etc/passwd"]))).status === "failed",
          true,
        );
        assert.deepStrictEqual(yield* studioState(harness.studioRoot), before);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("a save that fails after the images were added takes them away again", () =>
    Effect.gen(function* () {
      let commits = 0;
      let failAt = Number.POSITIVE_INFINITY;
      const harness = makeStudioHarness({
        wrapStore: (real) => ({
          commitLibraryFileWithVersion: (scope, input) => {
            commits += 1;
            return commits >= failAt
              ? Effect.fail(
                  new StudioStoreIOError({
                    dbPath: "studio.sqlite",
                    operation: "commit_library_file",
                    code: "SQLITE_FULL",
                  }),
                )
              : real.commitLibraryFileWithVersion(scope, input);
          },
        }),
      });
      yield* Effect.gen(function* () {
        const images = new Map([
          [redId, png(4, 4, "red")],
          [blueId, png(4, 4, "blue")],
        ]);
        const before = yield* studioState(harness.studioRoot);

        // The document's save fails, after both images were added.
        commits = 0;
        failAt = 3;
        const copier = yield* makeCopier(images, []);
        const failedSave = yield* copier.take(takeRequest([redId, blueId]));
        assert.strictEqual(failedSave.status, "failed");
        assert.isAtLeast(commits, 3);
        assert.deepStrictEqual(yield* studioState(harness.studioRoot), before);

        // The second image's import fails: the first is taken away.
        commits = 0;
        failAt = 2;
        assert.strictEqual((yield* copier.take(takeRequest([redId, blueId]))).status, "failed");
        assert.deepStrictEqual(yield* studioState(harness.studioRoot), before);

        // The kind's converter refuses once the images are in: they go too.
        failAt = Number.POSITIVE_INFINITY;
        const refusing = yield* makeCopier(images, [], { refuse: true });
        const refused = yield* refusing.take(takeRequest([redId, blueId]));
        assert.strictEqual(refused.status === "failed" ? refused.reason : "", "not-copyable");
        assert.deepStrictEqual(yield* studioState(harness.studioRoot), before);

        // Then it works, with nothing left over from the failed tries.
        const saved = yield* copier.take(takeRequest([redId, blueId]));
        assert.strictEqual(saved.status, "saved");
        const after = yield* studioState(harness.studioRoot);
        assert.strictEqual(after.files.length, before.files.length + 3);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("a workspace switched while the copy runs still takes its images away", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const store = yield* StudioStore;
        const before = yield* studioState(harness.studioRoot);
        const copier = makeStudioPrivateCopier({
          studio: {
            ...studio,
            // The person picks another workspace right after the images are added.
            importDocImages: (request) =>
              Effect.tap(studio.importDocImages(request), () =>
                harness.selectWorkspace(scopeB.accountId, scopeB.workspaceId),
              ),
          },
          store,
          now: () => new Date("2026-12-18T12:00:00.000Z"),
          converters: converters(),
          tokenFor: () => Effect.succeed({ found: true, token: "session-token-secret" } as const),
          readImage: (_token, _workspaceId, _docId, imageId) =>
            Effect.succeed(imageId === redId ? png(4, 4, "red") : png(4, 4, "blue")),
        });
        const answer = yield* copier.take(takeRequest([redId, blueId]));
        assert.strictEqual(answer.status, "failed");
        // Nothing of the copy is left in the workspace it started in.
        assert.deepStrictEqual(yield* studioState(harness.studioRoot), before);
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});
