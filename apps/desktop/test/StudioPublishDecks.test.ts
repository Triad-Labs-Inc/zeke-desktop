import { assert, describe, it } from "@effect/vitest";
import {
  collectDeckImageIdsFromYjsUpdate,
  deckFromYjsUpdate,
  deckRootNames,
} from "@zeke/doc-format/deckEditing";
import { PublishToSpaceRequest, spacePublishImagePath, spacePublishPath } from "@zeke/shared";
import { docStartFormatVersion } from "@zeke/shared/docRules";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import type { StudioChartSpec } from "@zeke/shared/studioCharts";
import type {
  StudioDocumentAssetRef,
  StudioDocumentEnvelope,
} from "@zeke/shared/studioDocumentContracts";
import {
  defaultStudioSlideTheme,
  type StudioSlide,
  type StudioSlidesDeck,
  studioMaxSlideNotesLength,
  studioMaxSlideTextLength,
  studioSlideHeight,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { Effect, Fiber, Schema } from "effect";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import * as Y from "yjs";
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
import { buildStudioPublishSeed } from "../src/main/studio/studioPublishSeeds.ts";
import { studioPublishKindOf } from "../src/studioPublishKinds.ts";
import { cleanupTempDirs, makeTempDir, waitForEffect } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA, wsAId } from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

/**
 * Publishing a Studio deck into a Space (`studioPublishSeeds.ts`): the seed
 * is the deck in the Space deck layout, with the pictures its slides show
 * named by the ids the Space gave them, and nothing else of the file, the
 * library, its chats or its history. The server is a fake `fetch` behind
 * the real Spaces client.
 */

const spaceId = "space-leadership";
const serverAddress = "https://zeke.test";
const requestId = "6d1f6f0e-3c7b-4d8e-9f2a-1b5c7d9e0a11";

const run = (text: string) => ({ runs: [{ text }] });

const outsideChart: StudioChartSpec = {
  id: "chart-outside",
  kind: "column",
  title: "Pricing by tier",
  categories: ["Starter", "Team"],
  series: [{ id: "s1", name: "Monthly", values: [12, 30] }],
};

const unusedChart: StudioChartSpec = {
  id: "chart-unused",
  kind: "bar",
  title: "MARKER-UNUSED-CHART",
  categories: ["A"],
  series: [{ id: "s1", name: "MARKER-UNUSED-SERIES", values: [1] }],
};

const slides = (assets: { readonly shown: string; readonly background: string }) =>
  [
    {
      id: "slide-1",
      title: "Competitor pricing",
      notes: "Say that Northbeam doesn't publish prices.",
      background: { assetId: assets.background },
      elements: [
        {
          id: "el-title",
          kind: "text",
          x: 40,
          y: 40,
          width: 600,
          height: 80,
          paragraphs: [run("Competitor pricing")],
        },
        {
          id: "el-picture",
          kind: "image",
          x: 40,
          y: 160,
          width: 200,
          height: 200,
          assetId: assets.shown,
          alt: "Price table",
        },
      ],
    },
    {
      id: "slide-2",
      elements: [
        {
          id: "el-chart",
          kind: "chart",
          x: 40,
          y: 40,
          width: 600,
          height: 360,
          chartId: outsideChart.id,
        },
        // A second object showing the same chart follows the first.
        {
          id: "el-chart-again",
          kind: "chart",
          x: 660,
          y: 40,
          width: 200,
          height: 200,
          chartId: outsideChart.id,
        },
        // The same picture again is one image.
        {
          id: "el-picture-again",
          kind: "image",
          x: 40,
          y: 420,
          width: 80,
          height: 80,
          assetId: assets.shown,
        },
      ],
    },
  ] satisfies ReadonlyArray<StudioSlide>;

const deckOf = (deckSlides: ReadonlyArray<StudioSlide>): StudioSlidesDeck => ({
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: defaultStudioSlideTheme,
  slides: deckSlides,
});

/** A Studio deck envelope as Studio stores one, with private markers around the deck. */
const envelopeOf = (
  deck: StudioSlidesDeck,
  assets: ReadonlyArray<StudioDocumentAssetRef>,
): StudioDocumentEnvelope => ({
  schemaVersion: 1,
  kind: "slides",
  docId: "MARKER-ENVELOPE-ID",
  title: "MARKER-ENVELOPE-TITLE",
  elements: [],
  assets,
  charts: [outsideChart, unusedChart],
  metadata: { importedFrom: "MARKER-METADATA.pptx" },
  body: { deck },
});

const markedAssets = [
  { assetId: "asset-shown-MARKER", libraryFileId: "lib-shown-MARKER", mimeType: "image/png" },
  { assetId: "asset-bg-MARKER", libraryFileId: "lib-bg-MARKER", mimeType: "image/png" },
  {
    assetId: "asset-unused-MARKER",
    libraryFileId: "lib-unused-MARKER",
    mimeType: "image/png",
    alt: "MARKER-ASSET-ALT",
  },
];

const markedEnvelope = envelopeOf(
  deckOf(slides({ shown: "asset-shown-MARKER", background: "asset-bg-MARKER" })),
  markedAssets,
);

/** `length` CJK characters that do not repeat soon, so the state does not shrink. */
const filler = (seed: number, length: number) =>
  Array.from({ length }, (_, index) =>
    String.fromCharCode(0x4e00 + ((seed * 31 + index) % 9000)),
  ).join("");

const latin1 = (bytes: Uint8Array) => Buffer.from(bytes).toString("latin1");

describe("A Studio deck's publish seed", () => {
  it("is a deck, at the first stored format, offered with its own words", () => {
    const kind = studioPublishKindOf("slides");
    assert.strictEqual(kind?.docKind, "slides");
    assert.strictEqual(kind?.noun, "deck");
    assert.deepStrictEqual(kind?.neverIncluded, [
      "This chat and your prompts",
      "Other files in your library",
      "The deck's version history",
    ]);
    const seed = buildStudioPublishSeed(markedEnvelope);
    assert.isTrue(seed.ok);
    if (!seed.ok) return;
    assert.strictEqual(seed.kind.docKind, "slides");
    assert.strictEqual(seed.formatVersion, docStartFormatVersion);
  });

  it("names only the pictures the slides show, each once, by the ids it is given", () => {
    const seed = buildStudioPublishSeed(markedEnvelope);
    assert.isTrue(seed.ok);
    if (!seed.ok) return;
    assert.deepStrictEqual(seed.images, [
      { localId: "asset-bg-MARKER", libraryFileId: "lib-bg-MARKER" },
      { localId: "asset-shown-MARKER", libraryFileId: "lib-shown-MARKER" },
    ]);
    const serverIds = new Map([
      ["asset-bg-MARKER", "11111111-1111-4111-8111-111111111111"],
      ["asset-shown-MARKER", "22222222-2222-4222-8222-222222222222"],
    ]);
    const update = seed.withImageIds((localId) => serverIds.get(localId) ?? "missing");
    assert.isNotNull(update);
    if (update === null) return;
    assert.deepStrictEqual(collectDeckImageIdsFromYjsUpdate(update), [...serverIds.values()]);
    const deck = deckFromYjsUpdate(update);
    assert.strictEqual(deck.slides[0]?.background?.assetId, serverIds.get("asset-bg-MARKER"));
    // What the deck says is kept: its text, notes, alt text and charts.
    assert.strictEqual(deck.slides[0]?.notes, "Say that Northbeam doesn't publish prices.");
    const picture = deck.slides[0]?.elements.find((element) => element.id === "el-picture");
    assert.deepInclude(picture, { kind: "image", alt: "Price table" });

    // No local id, library file id, unshown picture, envelope field or unused chart leaves.
    for (const marker of ["MARKER", "lib-", "asset-", "chart-unused"]) {
      assert.notInclude(latin1(update), marker);
    }
  });

  it("writes the data of a chart from outside the deck into the first object that shows it", () => {
    const seed = buildStudioPublishSeed(markedEnvelope);
    assert.isTrue(seed.ok);
    if (!seed.ok) return;
    const deck = deckFromYjsUpdate(seed.update);
    const [first, second] = deck.slides[1]?.elements ?? [];
    assert.deepInclude(first, { kind: "chart", chartId: outsideChart.id, chart: outsideChart });
    assert.deepInclude(second, { kind: "chart", chartId: outsideChart.id });
    assert.isUndefined(second?.kind === "chart" ? second.chart : undefined);
  });

  it("holds no comment anchors and no history", () => {
    const seed = buildStudioPublishSeed(markedEnvelope);
    assert.isTrue(seed.ok);
    if (!seed.ok) return;
    const ydoc = new Y.Doc();
    try {
      Y.applyUpdate(ydoc, seed.update);
      assert.strictEqual(ydoc.getMap(deckRootNames.commentAnchors).size, 0);
      // A fresh document: nothing deleted in it.
      assert.strictEqual(Y.snapshot(ydoc).ds.clients.size, 0);
    } finally {
      ydoc.destroy();
    }
  });

  it("hashes the same deck the same, whatever its pictures and library files are called", () => {
    const renamed = envelopeOf(deckOf(slides({ shown: "other-shown", background: "other-bg" })), [
      { assetId: "other-shown", libraryFileId: "lib-x" },
      { assetId: "other-bg", libraryFileId: "lib-y" },
    ]);
    const a = buildStudioPublishSeed(markedEnvelope);
    const again = buildStudioPublishSeed(markedEnvelope);
    const b = buildStudioPublishSeed(renamed);
    assert.isTrue(a.ok && again.ok && b.ok);
    if (!a.ok || !again.ok || !b.ok) return;
    // Each build writes under a new Yjs client id; the hash does not change.
    assert.notDeepEqual(a.update, again.update);
    assert.strictEqual(a.sha256, again.sha256);
    assert.strictEqual(a.sha256, b.sha256);

    // Swapping which picture shows where is a change.
    const swapped = buildStudioPublishSeed(
      envelopeOf(
        deckOf(slides({ shown: "asset-bg-MARKER", background: "asset-shown-MARKER" })),
        markedAssets,
      ),
    );
    assert.isTrue(swapped.ok);
    if (!swapped.ok) return;
    assert.notStrictEqual(swapped.sha256, a.sha256);

    // So is a word of the deck.
    const edited = buildStudioPublishSeed(
      envelopeOf(
        deckOf(
          slides({ shown: "asset-shown-MARKER", background: "asset-bg-MARKER" }).map((slide) =>
            slide.id === "slide-1" ? { ...slide, notes: "Changed." } : slide,
          ),
        ),
        markedAssets,
      ),
    );
    assert.isTrue(edited.ok);
    if (!edited.ok) return;
    assert.notStrictEqual(edited.sha256, a.sha256);
  });

  it("refuses a deck that does not read, has no slides, or is over the size limit", () => {
    const unread = buildStudioPublishSeed({ ...markedEnvelope, body: { deck: { slides: 3 } } });
    assert.deepStrictEqual(unread, { ok: false, reason: "not-publishable" });
    const empty = buildStudioPublishSeed(envelopeOf(deckOf([]), []));
    assert.deepStrictEqual(empty, { ok: false, reason: "not-publishable" });
    // A picture the deck does not declare.
    const undeclared = buildStudioPublishSeed(
      envelopeOf(
        deckOf(slides({ shown: "asset-shown-MARKER", background: "asset-bg-MARKER" })),
        [],
      ),
    );
    assert.deepStrictEqual(undeclared, { ok: false, reason: "not-publishable" });

    // Within Studio's limits, but past what one shared document holds.
    const huge = deckOf(
      Array.from({ length: 100 }, (_, index) => ({
        id: `slide-${index}`,
        notes: filler(index, studioMaxSlideNotesLength),
        elements: [
          {
            id: `el-${index}`,
            kind: "text" as const,
            x: 0,
            y: 0,
            width: 100,
            height: 100,
            paragraphs: [run(filler(index + 1000, studioMaxSlideTextLength))],
          },
        ],
      })),
    );
    const tooLarge = buildStudioPublishSeed(envelopeOf(huge, []));
    assert.deepStrictEqual(tooLarge, { ok: false, reason: "too-large" });
  });
});

// ---- Publishing through the publisher, with Studio and a fake server -------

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

const decodeSent = Schema.decodeUnknownSync(PublishToSpaceRequest, { onExcessProperty: "error" });

const isStage = (sent: SentRequest) => sent.url.pathname.includes("/images/");
const isPublish = (sent: SentRequest) => sent.method === "POST" && !isStage(sent);
const isDrop = (sent: SentRequest) => sent.method === "DELETE";

const docAnswer = (title: string) => ({
  _tag: "Doc",
  id: "doc-deck-1",
  kind: "slides",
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
  formatVersion: docStartFormatVersion,
  createdAt: "2026-12-18T10:00:00.000Z",
  updatedAt: "2026-12-18T10:00:00.000Z",
  editedAt: "2026-12-18T10:00:00.000Z",
});

/** A fake server: staging answers an id per slot (the same id for the same slot), publishing a doc. */
const makeServer = (
  answer: (sent: SentRequest) => Promise<Response> | undefined = () => undefined,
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
    const custom = answer(request);
    if (custom !== undefined) return custom;
    if (isDrop(request)) return new Response(null, { status: 204 });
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

const addImages = (images: ReadonlyArray<Uint8Array>) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const imported = yield* studio.importDocImages({ expectedScope: scopeA, images });
    if (!imported.ok) return yield* Effect.die(new Error(imported.message));
    const fileIds = imported.data.images.map((image) => image.libraryFileId);
    yield* studio.showImportedDocImages({ expectedScope: scopeA, fileIds });
    return fileIds;
  });

const createDeck = (deck: StudioSlidesDeck, assets: ReadonlyArray<StudioDocumentAssetRef>) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const created = yield* studio.createDocument({
      kind: "slides",
      title: "Leadership deck",
      initialDocument: { ...envelopeOf(deck, assets), title: "Leadership deck" },
      initialBody: { deck },
      initialAssets: assets,
    });
    if (!created.ok) return yield* Effect.die(new Error(created.message));
    return created.data;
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
      spaceNameOf: () => Effect.succeed("Leadership"),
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
  title: "Competitor pricing for leadership",
  expectedScope: scopeA,
});

/** Everything a request carried: its address, body, bytes and decoded seed. */
const everythingSent = (sent: ReadonlyArray<SentRequest>) =>
  sent
    .map((each) => {
      const seed =
        each.body === ""
          ? ""
          : latin1(Buffer.from(decodeSent(JSON.parse(each.body)).seed.snapshot, "base64"));
      return `${each.url.href}\n${each.body}\n${each.bytes === undefined ? "" : latin1(each.bytes)}\n${seed}`;
    })
    .join("\n");

describe("Publishing a Studio deck to a Space", () => {
  it.effect(
    "sends the deck and the pictures it shows, by the Space's ids: no private marker leaves",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        const tmp = makeTempDir("zeke-publish-deck-");
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          // A chat and its prompt.
          const chat = yield* studio.createChat({ title: "chat-title-MARKER-CHAT" });
          assert.isTrue(chat.ok);
          if (!chat.ok) return;
          yield* studio.updateDraft({
            chatId: chat.data.chatId,
            draftText: "use MARKER-PROMPT for the pricing slide",
          });
          // Another file in the library.
          const otherPath = path.join(tmp, "brief-MARKER-OTHERNAME.pdf");
          fs.writeFileSync(otherPath, "secret MARKER-OTHERFILE contents");
          const attached = yield* studio.importAttachments({
            chatId: chat.data.chatId,
            filePaths: [otherPath],
            expectedScope: scopeA,
          });
          assert.isTrue(attached.ok);
          if (!attached.ok) return;
          const otherFileId = attached.data[0]?.fileId ?? "";

          const shown = png(4, 4, "shown");
          const background = png(8, 4, "background");
          const unused = png(2, 2, "MARKER-UNUSED-PICTURE");
          const [shownId, backgroundId, unusedId] = yield* addImages([shown, background, unused]);
          const assets = [
            { assetId: "asset-shown-MARKER", libraryFileId: shownId!, mimeType: "image/png" },
            { assetId: "asset-bg-MARKER", libraryFileId: backgroundId!, mimeType: "image/png" },
            { assetId: "asset-unused-MARKER", libraryFileId: unusedId!, mimeType: "image/png" },
          ];
          const created = yield* createDeck(
            deckOf(slides({ shown: "asset-shown-MARKER", background: "asset-bg-MARKER" })),
            assets,
          );
          const fileId = created.file.fileId;
          // Version history: a note typed, then taken out; only history holds it.
          const v2 = yield* studio.patchDocument({
            fileId,
            expectedBaseVersionId: created.version.versionId,
            ops: [
              {
                op: "replace_body",
                body: {
                  deck: deckOf(
                    slides({ shown: "asset-shown-MARKER", background: "asset-bg-MARKER" }).map(
                      (slide) =>
                        slide.id === "slide-2" ? { ...slide, notes: "MARKER-HISTORY" } : slide,
                    ),
                  ),
                },
              },
            ],
          });
          assert.isTrue(v2.ok, v2.ok ? "" : v2.message);
          if (!v2.ok) return;
          const v3 = yield* studio.patchDocument({
            fileId,
            expectedBaseVersionId: v2.data.version.versionId,
            ops: [
              {
                op: "replace_body",
                body: {
                  deck: deckOf(
                    slides({ shown: "asset-shown-MARKER", background: "asset-bg-MARKER" }),
                  ),
                },
              },
            ],
          });
          assert.isTrue(v3.ok, v3.ok ? "" : v3.message);
          if (!v3.ok) return;

          const server = makeServer();
          const publisher = makeStudioPublisher(yield* makeDeps(server), yield* Effect.scope);
          const answer = yield* publisher.publish(request(fileId));
          assert.strictEqual(answer.status, "published", JSON.stringify(answer));

          // The two pictures the slides show, each staged once, as bytes only.
          const stages = server.sent.filter(isStage);
          assert.deepStrictEqual(
            stages.map((sent) => `${sent.url.pathname}${sent.url.search}`),
            [background, shown].map((bytes) =>
              spacePublishImagePath(
                wsAId,
                spaceId,
                requestId,
                publishImageSlotId(requestId, sha256(bytes)),
                "slides",
              ),
            ),
          );
          assert.deepStrictEqual(
            stages.map((sent) => sent.bytes),
            [background, shown],
          );
          const publish = server.sent.at(-1)!;
          assert.strictEqual(publish.url.pathname, spacePublishPath(wsAId, spaceId));
          const body = decodeSent(JSON.parse(publish.body));
          assert.strictEqual(body.kind, "slides");
          assert.strictEqual(body.seed.formatVersion, docStartFormatVersion);
          const update = new Uint8Array(Buffer.from(body.seed.snapshot, "base64"));
          assert.isAtMost(update.byteLength, docMaxEncodedBytes);
          assert.deepStrictEqual(collectDeckImageIdsFromYjsUpdate(update), [
            ...server.idsBySlot.values(),
          ]);
          const published = deckFromYjsUpdate(update);
          assert.strictEqual(published.slides.length, 2);
          assert.strictEqual(
            published.slides[0]?.notes,
            "Say that Northbeam doesn't publish prices.",
          );

          const everything = everythingSent(server.sent);
          for (const marker of [
            "MARKER",
            fileId,
            shownId!,
            backgroundId!,
            unusedId!,
            otherFileId,
            chat.data.chatId,
            created.version.versionId,
            v3.data.version.versionId,
            tmp,
          ]) {
            assert.notInclude(everything, marker, `the publish carries ${marker}`);
          }
        }).pipe(Effect.scoped, Effect.provide(harness.layer));
      }),
  );

  it.effect("Try again stages the same slots and sends the same publish, never a second", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const [shownId, backgroundId] = yield* addImages([png(4, 4, "a"), png(4, 4, "b")]);
        const created = yield* createDeck(deckOf(slides({ shown: "s", background: "b" })), [
          { assetId: "s", libraryFileId: shownId!, mimeType: "image/png" },
          { assetId: "b", libraryFileId: backgroundId!, mimeType: "image/png" },
        ]);
        // The first try stops after staging one picture; the next after sending the seed.
        let failures = ["stage", "publish"];
        const server = makeServer((sent) => {
          const step = isStage(sent) ? "stage" : isPublish(sent) ? "publish" : "";
          if (
            failures[0] === step &&
            (step === "publish" || server.sent.filter(isStage).length === 2)
          ) {
            failures = failures.slice(1);
            return Promise.reject(new Error("offline"));
          }
          return undefined;
        });
        const seedShas: Array<string> = [];
        const publisher = makeStudioPublisher(
          yield* makeDeps(server, seedShas),
          yield* Effect.scope,
        );
        const first = yield* publisher.publish(request(created.file.fileId));
        assert.strictEqual(first.status, "failed");
        const second = yield* publisher.publish(request(created.file.fileId));
        assert.strictEqual(second.status, "failed");
        const third = yield* publisher.publish(request(created.file.fileId));
        assert.strictEqual(third.status, "published", JSON.stringify(third));

        const publishes = server.sent.filter(isPublish);
        // Every try sent under the one request id, with the same seed hash.
        assert.isTrue(
          publishes.every((sent) => decodeSent(JSON.parse(sent.body)).requestId === requestId),
        );
        assert.strictEqual(new Set(seedShas).size, 1);
        // Each slot always got the same image id, so the seeds name the same images.
        const named = publishes.map((sent) =>
          collectDeckImageIdsFromYjsUpdate(
            new Uint8Array(Buffer.from(decodeSent(JSON.parse(sent.body)).seed.snapshot, "base64")),
          ),
        );
        assert.deepStrictEqual(named[0], named.at(-1));
        assert.strictEqual(server.idsBySlot.size, 2);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "Cancel while a picture is staged stops before the seed and drops what was staged",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const [shownId, backgroundId] = yield* addImages([png(4, 4, "a"), png(4, 4, "b")]);
          const created = yield* createDeck(deckOf(slides({ shown: "s", background: "b" })), [
            { assetId: "s", libraryFileId: shownId!, mimeType: "image/png" },
            { assetId: "b", libraryFileId: backgroundId!, mimeType: "image/png" },
          ]);
          const started = Promise.withResolvers<void>();
          const server = makeServer((sent) =>
            isStage(sent) && server.sent.filter(isStage).length === 2
              ? new Promise<Response>((_resolve, reject) => {
                  started.resolve();
                  sent.signal?.addEventListener("abort", () => reject(new Error("aborted")));
                })
              : undefined,
          );
          const publisher = makeStudioPublisher(yield* makeDeps(server), yield* Effect.scope);
          const running = yield* Effect.forkChild(publisher.publish(request(created.file.fileId)));
          yield* Effect.promise(() => started.promise);
          assert.isTrue(yield* publisher.cancel(requestId));
          assert.deepStrictEqual(yield* Fiber.join(running), { status: "cancelled" });
          assert.strictEqual(server.sent.filter(isPublish).length, 0);
          yield* waitForEffect(() => Effect.sync(() => server.sent.some(isDrop)));
          assert.strictEqual(
            server.sent.find(isDrop)?.url.pathname,
            `${spacePublishPath(wsAId, spaceId)}/${requestId}`,
          );
        }).pipe(Effect.scoped, Effect.provide(harness.layer));
      }),
  );
});
