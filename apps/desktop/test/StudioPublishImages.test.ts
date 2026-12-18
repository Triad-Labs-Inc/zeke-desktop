import { assert, describe, it } from "@effect/vitest";
import { workbookToYjsUpdate } from "@zeke/doc-format/workbookEditing";
import {
  extractSheetsWorkbookFromEnvelope,
  PublishToSpaceRequest,
  spacePublishImagePath,
  spacePublishPath,
  type StudioDocumentAssetRef,
  type StudioSheetsWorkbook,
} from "@zeke/shared";
import { Effect, Fiber, Schema } from "effect";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { makeSpacesApi } from "../src/main/serverApi/spacesApi.ts";
import { makeServerApiTransport } from "../src/main/serverApi/transport.ts";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import {
  makeStudioPublisher,
  makeStudioSourceDeps,
  publishImageSlotId,
  type StudioPublisherDeps,
} from "../src/main/studio/studioPublish.ts";
import type { StudioPublishSeedBuilder } from "../src/main/studio/studioPublishSeeds.ts";
import { studioPublishNotices } from "../src/studioPublishKinds.ts";
import { cleanupTempDirs, makeTempDir, waitForEffect } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA, wsAId } from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

/**
 * Publishing a Studio document with images into a Space, the same for
 * every kind (`studioPublish.ts`): each image the document shows is read
 * from the library and checked before anything is sent, staged on its
 * own under a slot made from the request id and its bytes' hash alone,
 * and the seed names the ids the server gave. Workbooks hold no images, so
 * a test builder for them names the document's declared images in a seed
 * of its own; the server is a fake `fetch` behind the real Spaces client.
 */

const spaceId = "space-gallery";
const serverAddress = "https://zeke.test";
const requestId = "0b7e7c4a-2f7d-4c3e-9a51-6f0a3a6f1d01";

interface SentRequest {
  readonly url: URL;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string;
  readonly bytes: Uint8Array | undefined;
  readonly signal: AbortSignal | undefined;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const docAnswer = (title: string) => ({
  _tag: "Doc",
  id: "doc-published-1",
  kind: "sheets",
  spaceId,
  title,
  ownerId: "user-ada",
  ownerName: "Ada",
  isOwner: true,
  isShared: true,
  hasPublicLink: false,
  role: "edit",
  folderId: null,
  sharedChannelIds: [],
  sharedChannels: [],
  sharedPeople: [],
  formatVersion: 2,
  createdAt: "2026-12-18T10:00:00.000Z",
  updatedAt: "2026-12-18T10:00:00.000Z",
  editedAt: "2026-12-18T10:00:00.000Z",
});

const decodeSent = Schema.decodeUnknownSync(PublishToSpaceRequest, {
  onExcessProperty: "error",
});

const isStage = (sent: SentRequest) => sent.url.pathname.includes("/images/");
const isPublish = (sent: SentRequest) => sent.method === "POST" && !isStage(sent);
const isDrop = (sent: SentRequest) => sent.method === "DELETE";

/** A fake server: staging answers an id per slot (the same id for the same slot), publishing a doc. */
const makeServer = (
  answer: (sent: SentRequest, index: number) => Promise<Response> | undefined = () => undefined,
) => {
  const sent: Array<SentRequest> = [];
  const idsBySlot = new Map<string, string>();
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const request: SentRequest = {
      url,
      method: init?.method ?? "GET",
      headers: Object.fromEntries(Object.entries(init?.headers ?? {})),
      body: typeof init?.body === "string" ? init.body : "",
      bytes: init?.body instanceof Uint8Array ? init.body : undefined,
      signal: init?.signal ?? undefined,
    };
    sent.push(request);
    const custom = answer(request, sent.length - 1);
    if (custom !== undefined) {
      return custom;
    }
    if (isDrop(request)) {
      return new Response(null, { status: 204 });
    }
    if (isStage(request)) {
      const slot = url.pathname.split("/").at(-1) ?? "";
      const imageId = idsBySlot.get(slot) ?? crypto.randomUUID();
      idsBySlot.set(slot, imageId);
      return json(200, { _tag: "SpacePublishImageStaged", imageId });
    }
    return json(200, docAnswer(decodeSent(JSON.parse(request.body)).title ?? ""));
  };
  const api = makeSpacesApi(makeServerApiTransport({ serverAddress, scheme: "zeke-test", fetch }));
  return { sent, api, idsBySlot };
};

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

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/**
 * A seed builder for workbooks that holds images: the workbook, then a
 * line naming each declared image the document shows (`alt` is not
 * "unused"), by the id it is given.
 */
const imageSeedBuilder: StudioPublishSeedBuilder = {
  build: (envelope, imageIdOf) => {
    const workbook = extractSheetsWorkbookFromEnvelope(envelope);
    if (workbook === null) return null;
    const shown = envelope.assets.filter((asset) => asset.alt !== "unused");
    const names = shown.map((asset) => imageIdOf?.(asset.assetId) ?? asset.assetId);
    const update = workbookToYjsUpdate(workbook);
    const tail = new TextEncoder().encode(`\nIMAGES:${names.join(",")}`);
    const out = new Uint8Array(update.byteLength + tail.byteLength);
    out.set(update);
    out.set(tail, update.byteLength);
    return out;
  },
  contentOf: (update) => Buffer.from(update).toString("latin1").split("\nIMAGES:")[1] ?? "",
  imagesOf: (envelope) =>
    envelope.assets
      .filter((asset) => asset.alt !== "unused")
      .map((asset) => ({ localId: asset.assetId, libraryFileId: asset.libraryFileId })),
};

const workbook: StudioSheetsWorkbook = {
  schemaVersion: 1,
  sheets: [{ sheetId: "sheet-1", name: "Gallery", index: 0, cells: { A1: { input: "Pics" } } }],
  charts: [],
};

/** Adds `images` to the library and answers their file ids. */
const addImages = (images: ReadonlyArray<Uint8Array>) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const imported = yield* studio.importDocImages({ expectedScope: scopeA, images });
    if (!imported.ok) return yield* Effect.die(new Error(imported.message));
    const fileIds = imported.data.images.map((image) => image.libraryFileId);
    yield* studio.showImportedDocImages({ expectedScope: scopeA, fileIds });
    return fileIds;
  });

/** A workbook declaring `assets`, as a kind with images would. */
const createWith = (assets: ReadonlyArray<StudioDocumentAssetRef>) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const created = yield* studio.createDocument({
      kind: "sheets",
      title: "Gallery",
      initialBody: { workbook },
      initialAssets: assets,
    });
    if (!created.ok) return yield* Effect.die(new Error(created.message));
    return created.data.file.fileId;
  });

const makeDeps = (server: ReturnType<typeof makeServer>, seedShas: Array<string> = []) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const store = yield* StudioStore;
    const source = makeStudioSourceDeps(studio, store);
    const deps: StudioPublisherDeps = {
      ...source,
      claimPending: (scope, key, attempt) => {
        seedShas.push(attempt.seedSha256);
        return source.claimPending(scope, key, attempt);
      },
      tokenFor: () => Effect.succeed({ found: true, token: "session-token-secret" } as const),
      send: (token, workspaceId, target, request) =>
        server.api.publishToSpace(token, workspaceId, target, request),
      stageImage: (token, workspaceId, target, request, slot, kind, bytes) =>
        server.api.stageSpacePublishImage(token, workspaceId, target, request, slot, kind, bytes),
      dropStaged: (token, workspaceId, target, request) =>
        server.api.dropSpacePublish(token, workspaceId, target, request),
      seedBuilders: { sheets: imageSeedBuilder },
      spaceNameOf: () => Effect.succeed("Gallery"),
      published: () => Effect.void,
      spacesChanged: () => Effect.void,
      now: () => new Date("2026-12-18T10:00:00.000Z"),
    };
    return deps;
  });

const request = (fileId: string) => ({
  requestId,
  fileId,
  spaceId,
  title: "Gallery",
  expectedScope: scopeA,
});

const seedText = (sent: SentRequest) =>
  Buffer.from(decodeSent(JSON.parse(sent.body)).seed.snapshot, "base64").toString("latin1");

describe("Publishing a Studio document with images to a Space", () => {
  it.effect(
    "stages each shown image once, as bytes only, under slots from the request id and its hash",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const red = png(4, 4, "red");
          const blue = png(8, 2, "blue");
          const unused = png(2, 2, "unused-MARKER");
          const [redId, blueId, unusedId] = yield* addImages([red, blue, unused]);
          const assets = [
            { assetId: "asset-red-MARKER", libraryFileId: redId!, mimeType: "image/png" },
            // The same file shown twice is staged once.
            { assetId: "asset-red-again", libraryFileId: redId!, mimeType: "image/png" },
            { assetId: "asset-blue-MARKER", libraryFileId: blueId!, mimeType: "image/png" },
            {
              assetId: "asset-unused",
              libraryFileId: unusedId!,
              mimeType: "image/png",
              alt: "unused",
            },
          ];
          const fileId = yield* createWith(assets);
          const server = makeServer();
          const publisher = makeStudioPublisher(yield* makeDeps(server), yield* Effect.scope);
          const answer = yield* publisher.publish(request(fileId));
          assert.strictEqual(answer.status, "published");

          const stages = server.sent.filter(isStage);
          assert.strictEqual(stages.length, 2);
          assert.deepStrictEqual(
            stages.map((sent) => `${sent.url.pathname}${sent.url.search}`),
            [red, blue].map((bytes) =>
              spacePublishImagePath(
                wsAId,
                spaceId,
                requestId,
                publishImageSlotId(requestId, sha256(bytes)),
                "sheets",
              ),
            ),
          );
          for (const [index, sent] of stages.entries()) {
            assert.strictEqual(sent.headers["content-type"], "application/octet-stream");
            assert.deepStrictEqual(sent.bytes, [red, blue][index]);
          }
          const publish = server.sent.at(-1)!;
          assert.strictEqual(publish.url.pathname, spacePublishPath(wsAId, spaceId));
          const serverIds = [...server.idsBySlot.values()];
          assert.include(
            seedText(publish),
            `IMAGES:${serverIds[0]},${serverIds[0]},${serverIds[1]}`,
          );

          // No library file id, asset id or name ever leaves.
          const everything = server.sent
            .map(
              (sent) =>
                `${sent.url.href}\n${sent.body}\n${sent.bytes === undefined ? "" : Buffer.from(sent.bytes).toString("latin1")}\n${sent.body === "" ? "" : seedText(sent)}`,
            )
            .join("\n");
          for (const marker of [
            redId!,
            blueId!,
            unusedId!,
            "asset-red",
            "asset-blue",
            "MARKER",
            "image-1",
            fileId,
          ]) {
            assert.notInclude(everything, marker);
          }
          // The slot is a uuid made from the request id and the hash alone.
          assert.match(
            publishImageSlotId(requestId, sha256(red)),
            /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
          );
          assert.notStrictEqual(
            publishImageSlotId(requestId, sha256(red)),
            publishImageSlotId(crypto.randomUUID(), sha256(red)),
          );
        }).pipe(Effect.scoped, Effect.provide(harness.layer));
      }),
  );

  it.effect("Try again stages the same slots; a changed image is a new copy", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const [redId, greenId] = yield* addImages([png(4, 4, "red"), png(4, 4, "green")]);
        const first = yield* createWith([
          { assetId: "a1", libraryFileId: redId!, mimeType: "image/png" },
        ]);
        const second = yield* createWith([
          { assetId: "a1", libraryFileId: greenId!, mimeType: "image/png" },
        ]);
        let failPublish = true;
        const server = makeServer((sent) =>
          isPublish(sent) && failPublish ? Promise.reject(new Error("offline")) : undefined,
        );
        const seedShas: Array<string> = [];
        const publisher = makeStudioPublisher(
          yield* makeDeps(server, seedShas),
          yield* Effect.scope,
        );
        const unsure = yield* publisher.publish(request(first));
        assert.strictEqual(unsure.status === "failed" ? unsure.reason : "", "unreachable");
        failPublish = false;
        const again = yield* publisher.publish(request(first));
        assert.strictEqual(again.status, "published");
        const slots = server.sent.filter(isStage).map((sent) => sent.url.pathname);
        assert.strictEqual(slots.length, 2);
        assert.strictEqual(slots[0], slots[1]);
        // Same workbook, another image: another seed hash, so another copy.
        yield* publisher.publish(request(second));
        assert.strictEqual(seedShas.length, 3);
        // The seed was in flight when it failed: its publish is kept for Try again.
        assert.isFalse(server.sent.some(isDrop));
        assert.strictEqual(seedShas[0], seedShas[1]);
        assert.notStrictEqual(seedShas[2], seedShas[0]);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("a missing or invalid image stops the publish before anything is sent", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      const tmp = makeTempDir("zeke-publish-images-");
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const store = yield* StudioStore;
        const [goneId] = yield* addImages([png(4, 4, "gone")]);
        const notAnImage = path.join(tmp, "picture.png");
        fs.writeFileSync(notAnImage, "<svg xmlns='http://www.w3.org/2000/svg'/>");
        const attached = yield* studio.importAttachments({
          chatId: null,
          filePaths: [notAnImage],
          expectedScope: scopeA,
        });
        assert.isTrue(attached.ok);
        if (!attached.ok) return;
        const svgId = attached.data[0]?.fileId ?? "";
        const missing = yield* createWith([
          { assetId: "a1", libraryFileId: goneId!, mimeType: "image/png" },
        ]);
        const invalid = yield* createWith([
          { assetId: "a1", libraryFileId: svgId, mimeType: "image/png" },
        ]);
        yield* store.deleteLibraryFile(scopeA, goneId!);

        const server = makeServer();
        const publisher = makeStudioPublisher(yield* makeDeps(server), yield* Effect.scope);
        for (const fileId of [missing, invalid]) {
          assert.deepStrictEqual(yield* publisher.publish(request(fileId)), {
            status: "failed",
            reason: "not-publishable",
            message: studioPublishNotices.imageUnavailable,
          });
        }
        assert.deepStrictEqual(server.sent, []);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("a full storage pool is a sure refusal, and nothing is published", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const [redId] = yield* addImages([png(4, 4, "red")]);
        const fileId = yield* createWith([
          { assetId: "a1", libraryFileId: redId!, mimeType: "image/png" },
        ]);
        const server = makeServer((sent) =>
          isStage(sent)
            ? Promise.resolve(
                json(409, { _tag: "StoragePoolFull", message: "The file storage is full." }),
              )
            : undefined,
        );
        const publisher = makeStudioPublisher(yield* makeDeps(server), yield* Effect.scope);
        assert.deepStrictEqual(yield* publisher.publish(request(fileId)), {
          status: "failed",
          reason: "refused",
          message: studioPublishNotices.storageFull,
        });
        assert.strictEqual(server.sent.filter(isPublish).length, 0);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("a publish an earlier try finished stops staging and collects that copy", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const [redId, blueId] = yield* addImages([png(4, 4, "red"), png(4, 4, "blue")]);
        const fileId = yield* createWith([
          { assetId: "asset-red", libraryFileId: redId!, mimeType: "image/png" },
          { assetId: "asset-blue", libraryFileId: blueId!, mimeType: "image/png" },
        ]);
        const server = makeServer((sent) =>
          isStage(sent)
            ? Promise.resolve(json(200, { _tag: "SpacePublishImageFinished" }))
            : undefined,
        );
        const publisher = makeStudioPublisher(yield* makeDeps(server), yield* Effect.scope);
        assert.strictEqual((yield* publisher.publish(request(fileId))).status, "published");
        assert.strictEqual(server.sent.filter(isStage).length, 1);
        const text = seedText(server.sent.at(-1)!);
        assert.notInclude(text, "asset-");
        assert.notInclude(text, redId!);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("Cancel while an image is staged stops before the seed is sent", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const [redId] = yield* addImages([png(4, 4, "red")]);
        const fileId = yield* createWith([
          { assetId: "a1", libraryFileId: redId!, mimeType: "image/png" },
        ]);
        const started = Promise.withResolvers<void>();
        const server = makeServer((sent) =>
          isStage(sent)
            ? new Promise<Response>((_resolve, reject) => {
                started.resolve();
                sent.signal?.addEventListener("abort", () => reject(new Error("aborted")));
              })
            : undefined,
        );
        const publisher = makeStudioPublisher(yield* makeDeps(server), yield* Effect.scope);
        const running = yield* Effect.forkChild(publisher.publish(request(fileId)));
        yield* Effect.promise(() => started.promise);
        assert.isTrue(yield* publisher.cancel(requestId));
        assert.deepStrictEqual(yield* Fiber.join(running), { status: "cancelled" });
        assert.strictEqual(server.sent[0]?.signal?.aborted, true);
        assert.strictEqual(server.sent.filter(isPublish).length, 0);
        // What was staged is dropped at once, not a day later.
        yield* waitForEffect(() => Effect.sync(() => server.sent.some(isDrop)));
        const drop = server.sent.find(isDrop);
        assert.strictEqual(drop?.url.pathname, `${spacePublishPath(wsAId, spaceId)}/${requestId}`);
        assert.strictEqual(drop?.headers["content-type"], "application/json");
        assert.strictEqual(drop?.headers.authorization, "Bearer session-token-secret");
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("an image changed part way through staging drops what was staged", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const [redId, blueId] = yield* addImages([png(4, 4, "red"), png(4, 4, "blue")]);
        const fileId = yield* createWith([
          { assetId: "asset-red", libraryFileId: redId!, mimeType: "image/png" },
          { assetId: "asset-blue", libraryFileId: blueId!, mimeType: "image/png" },
        ]);
        const server = makeServer();
        const deps = yield* makeDeps(server);
        const reads = new Map<string, number>();
        const publisher = makeStudioPublisher(
          {
            ...deps,
            // Blue is read whole when the publish starts, then changes before it is staged.
            readLibraryImage: (scope, libraryFileId) => {
              const count = (reads.get(libraryFileId) ?? 0) + 1;
              reads.set(libraryFileId, count);
              return libraryFileId === blueId && count > 1
                ? Effect.succeed(png(4, 4, "changed"))
                : deps.readLibraryImage!(scope, libraryFileId);
            },
          },
          yield* Effect.scope,
        );
        assert.deepStrictEqual(yield* publisher.publish(request(fileId)), {
          status: "failed",
          reason: "not-publishable",
          message: studioPublishNotices.imageUnavailable,
        });
        assert.strictEqual(server.sent.filter(isStage).length, 1);
        assert.strictEqual(server.sent.filter(isPublish).length, 0);
        const drops = server.sent.filter(isDrop);
        assert.strictEqual(drops.length, 1);
        assert.strictEqual(
          drops[0]?.url.pathname,
          `${spacePublishPath(wsAId, spaceId)}/${requestId}`,
        );
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("a seed already sent is never dropped, so Try again finds the same publish", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const [redId] = yield* addImages([png(4, 4, "red")]);
        const fileId = yield* createWith([
          { assetId: "a1", libraryFileId: redId!, mimeType: "image/png" },
        ]);
        const started = Promise.withResolvers<void>();
        const server = makeServer((sent) =>
          isPublish(sent)
            ? new Promise<Response>((_resolve, reject) => {
                started.resolve();
                sent.signal?.addEventListener("abort", () => reject(new Error("aborted")));
              })
            : undefined,
        );
        const publisher = makeStudioPublisher(yield* makeDeps(server), yield* Effect.scope);
        const running = yield* Effect.forkChild(publisher.publish(request(fileId)));
        yield* Effect.promise(() => started.promise);
        assert.isTrue(yield* publisher.cancel(requestId));
        assert.deepStrictEqual(yield* Fiber.join(running), { status: "cancelled" });
        assert.isFalse(server.sent.some(isDrop));
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );
});
