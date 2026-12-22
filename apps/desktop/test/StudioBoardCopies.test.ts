import { assert, describe, it } from "@effect/vitest";
import {
  addWhiteboardItems,
  type NewWhiteboardItem,
  readWhiteboardFromYDoc,
  setWhiteboardLook,
  whiteboardFromYjsUpdate,
} from "@zeke/doc-format/whiteboardEditing";
import { PublishToSpaceRequest } from "@zeke/shared";
import { docStartFormatVersion } from "@zeke/shared/docRules";
import {
  extractStudioBoardBodyFromEnvelope,
  readStudioFrozenCard,
} from "@zeke/shared/studioBoards";
import type { StudioDocumentEnvelope } from "@zeke/shared/studioDocumentContracts";
import type { WhiteboardCardTarget } from "@zeke/shared/whiteboard";
import { Effect, Schema } from "effect";
import fs from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import * as Y from "yjs";
import { makeSpacesApi } from "../src/main/serverApi/spacesApi.ts";
import { makeServerApiTransport } from "../src/main/serverApi/transport.ts";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import {
  type CheckedPrivateCopyRequest,
  makeStudioPrivateCopier,
} from "../src/main/studio/studioPrivateCopy.ts";
import { makeStudioPublisher, makeStudioSourceDeps } from "../src/main/studio/studioPublish.ts";
import { buildStudioPublishSeed } from "../src/main/studio/studioPublishSeeds.ts";
import type { PrivateCopyCards } from "../src/studioPrivateCopyIpc.ts";
import { cardUuid } from "./boardCardFixtures.ts";
import { cleanupTempDirs } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA, scopeB } from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

/**
 * A Space whiteboard copied into Studio, where its cards keep what one
 * person could see, and published into a Space, where nothing of that may
 * go. The Studio, library and disk are real; the server is a fake `fetch`
 * behind the real Spaces client, and all it is sent is searched.
 */

const photoId = "11111111-1111-4111-8111-111111111111";
const spaceId = "space-planning";
const requestId = "6d1f6f0e-3c7b-4d8e-9f2a-1b5c7d9e0a11";
const copiedAt = "2026-12-22T09:30:00.000Z";

const png = (tag: string) => {
  const bytes = new Uint8Array(33 + tag.length);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, 8);
  view.setUint32(20, 4);
  bytes.set(new TextEncoder().encode(tag), 33);
  return bytes;
};

const targets = {
  doc: { kind: "doc", docId: cardUuid(1) },
  slide: { kind: "slides", docId: cardUuid(2), slideId: "slide-2" },
  cells: { kind: "sheets", docId: cardUuid(3), sheetId: "sheet-1", range: "A1:B2" },
  chart: { kind: "sheets", docId: cardUuid(3), chartId: "chart-1" },
  message: { kind: "message", channelId: cardUuid(4), messageId: cardUuid(5) },
  missed: { kind: "doc", docId: cardUuid(6) },
  locked: { kind: "doc", docId: cardUuid(7) },
} as const satisfies Record<string, WhiteboardCardTarget>;

const items: ReadonlyArray<NewWhiteboardItem> = [
  { id: "note", type: "sticky", box: [0, 0, 120, 120], color: "yellow", text: "Setup is slow" },
  { id: "frame", type: "frame", box: [-50, -50, 900, 900], color: "white", text: "Week one" },
  {
    id: "arrow",
    type: "arrow",
    color: "ink",
    from: { itemId: "note", at: [0, 0] },
    to: { itemId: "card-doc", at: [9, 9] },
  },
  { id: "photo", type: "picture", box: [200, 0, 80, 40], assetId: photoId },
  ...Object.entries(targets).map(([name, target], index) => ({
    id: `card-${name}`,
    type: "card" as const,
    box: [index * 320, 300, 300, 140] as const,
    target,
  })),
];

const boardState = (added: ReadonlyArray<NewWhiteboardItem> = items) => {
  const ydoc = new Y.Doc();
  setWhiteboardLook(ydoc, "sketchy");
  addWhiteboardItems(ydoc, added);
  // Comments stay in the Space.
  ydoc.getMap("commentAnchors").set("comment-1", { at: "MARKER-COMMENT" });
  return Y.encodeStateAsUpdate(ydoc);
};

const chart = {
  id: "chart-1",
  kind: "line",
  title: "MARKER chart title",
  categories: ["MARKER monday"],
  series: [{ id: "s1", name: "MARKER series", values: [31] }],
} as const;

/** What the window froze of every kind of card; `card-locked` is not among them. */
const frozen: PrivateCopyCards = {
  cards: [
    {
      itemId: "card-doc",
      title: "MARKER doc title",
      place: "Doc",
      body: { kind: "text", text: "MARKER opening text" },
    },
    {
      itemId: "card-slide",
      title: "MARKER deck title",
      place: "Slides",
      body: { kind: "picture", assetId: "slide-1", width: 1280, height: 720 },
    },
    {
      itemId: "card-cells",
      title: "MARKER sheet title",
      place: "Sheet",
      body: {
        kind: "cells",
        rows: [[{ text: "MARKER 31%", align: "right", bold: true, isNumber: true }]],
      },
    },
    {
      itemId: "card-chart",
      title: "MARKER other sheet",
      place: "Sheet",
      body: { kind: "chart", chart },
    },
    {
      itemId: "card-message",
      title: "MARKER Dev Malhotra",
      place: "# MARKER-support",
      body: { kind: "text", text: "MARKER they thought it worked" },
    },
    {
      itemId: "card-missed",
      title: "Couldn’t load this",
      place: "Doc",
      body: { kind: "note", text: "MARKER couldn’t be loaded" },
    },
  ],
  pictures: [{ id: "slide-1", bytes: png("MARKER slide") }],
};

const copyRequest = (more: Partial<CheckedPrivateCopyRequest> = {}): CheckedPrivateCopyRequest => ({
  expectedScope: scopeA,
  docId: cardUuid(100),
  docKind: "whiteboard",
  title: "Why new users leave",
  copyTitle: "Why new users leave (my copy)",
  spaceId,
  spaceName: "Q1 planning",
  state: boardState(),
  cards: frozen,
  ...more,
});

const makeCopier = (studio?: Partial<Studio["Service"]>) =>
  Effect.gen(function* () {
    const real = yield* Studio;
    return makeStudioPrivateCopier({
      studio: { ...real, ...studio },
      store: yield* StudioStore,
      now: () => new Date(copiedAt),
      tokenFor: () => Effect.succeed({ found: true, token: "session-token" } as const),
      readImage: (_token, _workspaceId, _docId, imageId) =>
        Effect.succeed(imageId === photoId ? png("photo") : null),
    });
  });

const filesUnder = (root: string): ReadonlyArray<string> =>
  fs.existsSync(root)
    ? fs
        .readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => path.join(entry.parentPath, entry.name))
        .toSorted()
    : [];

const studioState = (studioRoot: string) =>
  Effect.gen(function* () {
    const files = yield* (yield* StudioStore).listLibraryFiles(scopeA);
    return { files: files.map((file) => file.fileId).toSorted(), disk: filesUnder(studioRoot) };
  });

const readCopy = (fileId: string) =>
  Effect.gen(function* () {
    const read = yield* (yield* Studio).readDocument({ fileId, expectedScope: scopeA });
    return read.ok ? read.data.document : yield* Effect.die(new Error(read.message));
  });

const taken = (request = copyRequest()) =>
  Effect.gen(function* () {
    const answer = yield* (yield* makeCopier()).take(request);
    if (answer.status !== "saved") return assert.fail(JSON.stringify(answer));
    return { answer, document: yield* readCopy(answer.fileId) };
  });

const bodyOf = (document: StudioDocumentEnvelope) =>
  extractStudioBoardBodyFromEnvelope(document) ?? assert.fail("Not a whiteboard.");

const boardItems = (document: StudioDocumentEnvelope) =>
  new Map(bodyOf(document).items.map((item) => [item.id, item]));

describe("Taking a private copy of a Space whiteboard into Studio", () => {
  it.effect("keeps the board, its pictures and what each card showed, with the day", () => {
    const harness = makeStudioHarness();
    return Effect.gen(function* () {
      const store = yield* StudioStore;
      const { answer, document } = yield* taken();
      assert.strictEqual(document.title, "Why new users leave (my copy)");
      const held = boardItems(document);
      assert.strictEqual(held.size, items.length);
      assert.strictEqual(bodyOf(document).look, "sketchy");
      for (const { itemId, title, place, body } of frozen.cards) {
        const card = readStudioFrozenCard(held.get(itemId)?.["frozen"]) ?? assert.fail(itemId);
        assert.deepInclude(card, { copiedAt, title, place }, itemId);
        if (body.kind !== "picture") assert.deepStrictEqual(card.body, body);
      }
      assert.isFalse("frozen" in held.get("card-locked")!);
      assert.isFalse(JSON.stringify(document).includes("MARKER-COMMENT"));

      const bytesOf = (assetId: unknown) =>
        Effect.gen(function* () {
          const asset = document.assets.find((each) => each.assetId === assetId);
          const read = yield* (yield* Studio).readLibraryDocImage({
            expectedScope: scopeA,
            libraryFileId: asset?.libraryFileId ?? "",
          });
          return read.ok ? read.data : null;
        });
      const slide = readStudioFrozenCard(held.get("card-slide")!["frozen"])?.body;
      assert.deepStrictEqual(
        yield* bytesOf(slide?.kind === "picture" ? slide.assetId : ""),
        png("MARKER slide"),
      );
      assert.deepStrictEqual(yield* bytesOf(held.get("photo")!["assetId"]), png("photo"));
      assert.strictEqual(document.assets.length, 2);

      const from = yield* store.getCopiedFrom(scopeA, answer.fileId);
      assert.strictEqual(from?.title, "Why new users leave");
      assert.strictEqual(from?.spaceName, "Q1 planning");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("never keeps what the Space's own board says is copied", () => {
    const harness = makeStudioHarness();
    return Effect.gen(function* () {
      const ydoc = new Y.Doc();
      addWhiteboardItems(ydoc, items);
      const card = ydoc.getMap<Y.Map<unknown>>("items").get("card-locked")!;
      card.set("frozen", {
        copiedAt,
        title: "Forged",
        place: "Doc",
        body: { kind: "note", text: "" },
      });
      const { document } = yield* taken(copyRequest({ state: Y.encodeStateAsUpdate(ydoc) }));
      assert.isFalse(JSON.stringify(document).includes("Forged"));
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect(
    "holds a board as full as one can be",
    () => {
      const harness = makeStudioHarness();
      return Effect.gen(function* () {
        const many = Array.from({ length: 10_000 }, (_, index) => ({
          id: `card-${index}`,
          type: "card" as const,
          box: [index, 0, 300, 140] as const,
          target: targets.doc,
        }));
        const cards = many.map(({ id }) => ({
          itemId: id,
          title: "A doc",
          place: "Doc",
          body: { kind: "text" as const, text: "x".repeat(400) },
        }));
        const { document } = yield* taken(
          copyRequest({ state: boardState(many), cards: { cards, pictures: [] } }),
        );
        assert.strictEqual(boardItems(document).size, 10_000);
      }).pipe(Effect.provide(harness.layer));
    },
    30_000,
  );

  it.effect("leaves nothing in Studio when it fails part way or the workspace is switched", () => {
    const harness = makeStudioHarness();
    return Effect.gen(function* () {
      const studio = yield* Studio;
      const before = yield* studioState(harness.studioRoot);
      const copier = yield* makeCopier();
      const refused: ReadonlyArray<Partial<CheckedPrivateCopyRequest>> = [
        { cards: { ...frozen, pictures: [] } },
        { cards: { ...frozen, pictures: [{ id: "slide-1", bytes: new Uint8Array(40) }] } },
        {
          cards: { cards: [{ itemId: "card-doc", title: "", place: "", body: {} }], pictures: [] },
        },
        {
          cards: {
            cards: [],
            pictures: Array.from({ length: 256 }, (_, id) => ({ id: `${id}`, bytes: png("a") })),
          },
        },
        { state: boardState([]) },
        { expectedScope: scopeB },
      ];
      for (const more of refused) {
        const answer = yield* copier.take(copyRequest(more));
        assert.strictEqual(answer.status, "failed", JSON.stringify(Object.keys(more)));
        assert.deepStrictEqual(yield* studioState(harness.studioRoot), before);
      }
      const switching = yield* makeCopier({
        importDocImages: (request) =>
          Effect.tap(studio.importDocImages(request), () =>
            harness.selectWorkspace(scopeB.accountId, scopeB.workspaceId),
          ),
      });
      assert.strictEqual((yield* switching.take(copyRequest())).status, "failed");
      assert.deepStrictEqual(yield* studioState(harness.studioRoot), before);
    }).pipe(Effect.provide(harness.layer));
  });
});

interface Sent {
  readonly url: string;
  readonly method: string;
  readonly body: string;
  readonly bytes: Uint8Array | undefined;
}

const decodeSent = Schema.decodeUnknownSync(PublishToSpaceRequest, { onExcessProperty: "error" });
const isStage = ({ url }: Sent) => url.includes("/images/");
const isPublish = (sent: Sent) => sent.method === "POST" && !isStage(sent);
const seedOf = ({ body }: Sent) =>
  new Uint8Array(Buffer.from(decodeSent(JSON.parse(body)).seed.snapshot, "base64"));

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

/** Stages every picture it is sent; `goesDown` says which requests it never answers. */
const makeServer = (goesDown: (sent: Sent, all: ReadonlyArray<Sent>) => boolean = () => false) => {
  const sent: Array<Sent> = [];
  const idsBySlot = new Map<string, string>();
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request: Sent = {
      url: input instanceof Request ? input.url : String(input),
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? init.body : "",
      bytes: init?.body instanceof Uint8Array ? init.body : undefined,
    };
    sent.push(request);
    if (goesDown(request, sent)) throw new Error("offline");
    if (request.method === "DELETE") return new Response(null, { status: 204 });
    if (isStage(request)) {
      const slot = request.url.split("?")[0]!;
      const imageId = idsBySlot.get(slot) ?? crypto.randomUUID();
      idsBySlot.set(slot, imageId);
      return json({ _tag: "SpacePublishImageStaged", imageId });
    }
    return json({
      _tag: "Doc",
      id: "doc-board-1",
      kind: "whiteboard",
      spaceId,
      title: decodeSent(JSON.parse(request.body)).title,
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
      createdAt: copiedAt,
      updatedAt: copiedAt,
      editedAt: copiedAt,
    });
  };
  const api = makeSpacesApi(
    makeServerApiTransport({ serverAddress: "https://zeke.test", scheme: "zeke-test", fetch }),
  );
  return { sent, api, idsBySlot };
};

const makePublisher = (server: ReturnType<typeof makeServer>) =>
  Effect.gen(function* () {
    return makeStudioPublisher(
      {
        ...makeStudioSourceDeps(yield* Studio, yield* StudioStore),
        tokenFor: () => Effect.succeed({ found: true, token: "session-token" } as const),
        send: (...sent) => server.api.publishToSpace(...sent),
        stageImage: (...sent) => server.api.stageSpacePublishImage(...sent),
        dropStaged: (...sent) => server.api.dropSpacePublish(...sent),
        spaceNameOf: () => Effect.succeed("Q1 planning"),
        published: () => Effect.void,
        spacesChanged: () => Effect.void,
        now: () => new Date(copiedAt),
      },
      yield* Effect.scope,
    );
  });

const publishRequest = (fileId: string) => ({
  requestId,
  fileId,
  spaceId,
  title: "Why new users leave, sorted",
  expectedScope: scopeA,
});

/** Every byte the server was sent: addresses, JSON, pictures, and each seed's own bytes. */
const allSent = (sent: ReadonlyArray<Sent>) =>
  Buffer.concat(
    sent.flatMap((each) => [
      Buffer.from(`${each.url}\n${each.body}\n`),
      Buffer.from(each.bytes ?? []),
      isPublish(each) ? Buffer.from(seedOf(each)) : Buffer.alloc(0),
    ]),
  );

describe("Publishing a private whiteboard to a Space", () => {
  it.effect("sends nothing a card froze, on the first try and on every retry", () => {
    const harness = makeStudioHarness();
    return Effect.gen(function* () {
      const { answer, document } = yield* taken();
      // Down for the second picture request, then for the first seed.
      const server = makeServer((sent, all) =>
        isStage(sent)
          ? all.filter(isStage).length === 1
          : isPublish(sent) && all.filter(isPublish).length === 1,
      );
      const publisher = yield* makePublisher(server);
      const statuses = [];
      for (let attempt = 0; attempt < 3; attempt += 1) {
        statuses.push((yield* publisher.publish(publishRequest(answer.fileId))).status);
      }
      assert.deepStrictEqual(statuses, ["failed", "failed", "published"]);
      const publishes = server.sent.filter(isPublish);
      assert.strictEqual(publishes.length, 2);

      const bytes = allSent(server.sent);
      const libraryIds = document.assets.flatMap((asset) => [asset.assetId, asset.libraryFileId]);
      for (const secret of [
        "MARKER",
        "frozen",
        copiedAt,
        "2026-12-22",
        "Couldn’t load this",
        ...libraryIds,
      ]) {
        assert.isFalse(bytes.includes(secret), secret);
      }
      // One picture, the board's own, under the one id its slot got.
      assert.strictEqual(server.idsBySlot.size, 1);
      assert.isTrue(
        server.sent
          .filter(isStage)
          .every(({ bytes: sent }) => Buffer.from(sent!).equals(png("photo"))),
      );

      const original = whiteboardFromYjsUpdate(boardState());
      const [serverId] = server.idsBySlot.values();
      for (const sent of publishes) {
        const board = whiteboardFromYjsUpdate(seedOf(sent));
        assert.strictEqual(board.look, "sketchy");
        // The round trip changes nothing but the picture's id.
        assert.deepStrictEqual(
          board.items.map(({ order: _order, ...item }) => item),
          original.items.map(({ order: _order, ...item }) =>
            item.type === "picture" ? { ...item, assetId: serverId } : item,
          ),
        );
      }
      // The private one stays as it was.
      assert.deepStrictEqual(yield* readCopy(answer.fileId), document);
    }).pipe(Effect.scoped, Effect.provide(harness.layer));
  });

  it.effect("sends nothing once another workspace is open", () => {
    const harness = makeStudioHarness();
    return Effect.gen(function* () {
      const { answer } = yield* taken();
      const server = makeServer();
      const publisher = yield* makePublisher(server);
      yield* harness.selectWorkspace(scopeB.accountId, scopeB.workspaceId);
      const published = yield* publisher.publish(publishRequest(answer.fileId));
      assert.strictEqual(published.status === "failed" && published.reason, "studio-unavailable");
      assert.strictEqual(server.sent.length, 0);
    }).pipe(Effect.scoped, Effect.provide(harness.layer));
  });
});

const envelope = (
  body: Record<string, unknown>,
  assets: StudioDocumentEnvelope["assets"] = [],
): StudioDocumentEnvelope => ({
  schemaVersion: 1,
  kind: "whiteboard",
  docId: "MARKER-envelope",
  title: "MARKER-title",
  elements: [],
  assets,
  charts: [],
  metadata: {},
  body: { version: 1, look: "clean", ...body },
});

const sticky = (id: string, text: string) => ({
  id,
  type: "sticky",
  order: "a1",
  box: [0, 0, 90, 90],
  color: "yellow",
  text,
});

const refusal = (document: StudioDocumentEnvelope) => {
  const seed = buildStudioPublishSeed(document);
  return seed.ok ? null : seed.reason;
};

const hashOf = (item: Record<string, unknown>) => {
  const seed = buildStudioPublishSeed(envelope({ items: [item] }));
  return seed.ok ? seed.sha256 : seed.reason;
};

describe("A private whiteboard's publish seed", () => {
  it("leaves out what this app cannot read, wherever it is", () => {
    const seed = buildStudioPublishSeed(
      envelope({
        extra: "MARKER on the board",
        items: [
          { ...sticky("a", "Kept"), extra: "MARKER on an item", frozen: { title: "MARKER" } },
          { id: "b", type: "hologram", order: "a2", text: "MARKER unknown", frozen: "MARKER" },
          {
            id: "c",
            type: "card",
            order: "a3",
            box: [0, 0, 300, 140],
            target: { ...targets.doc, title: "MARKER beside the ids" },
            frozen: { body: { kind: "video", text: "MARKER from a newer app" } },
          },
        ],
      }),
    );
    if (!seed.ok) throw new Error(seed.reason);
    assert.isFalse(Buffer.from(seed.update).includes("MARKER"));
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, seed.update);
    const { items: sent, unreadable } = readWhiteboardFromYDoc(ydoc);
    assert.strictEqual(unreadable, 0);
    assert.deepStrictEqual(
      sent.map(({ id }) => id),
      ["a", "c"],
    );
  });

  it("refuses a newer format, an undeclared picture, and a board over the size limit", () => {
    assert.strictEqual(refusal(envelope({ version: 2, items: [] })), "not-publishable");
    const picture = { id: "p", type: "picture", order: "a1", box: [0, 0, 9, 9], assetId: "gone" };
    assert.strictEqual(refusal(envelope({ items: [picture] })), "not-publishable");
    const long = Array.from({ length: 200 }, (_, n) => sticky(`s${n}`, "x".repeat(9_000)));
    assert.strictEqual(refusal(envelope({ items: long })), "too-large");
  });

  it("hashes the same board the same, whatever its cards froze", () => {
    const card = { id: "c", type: "card", order: "a1", box: [0, 0, 9, 9], target: targets.doc };
    assert.strictEqual(hashOf(card), hashOf({ ...card, frozen: { title: "MARKER" } }));
    assert.notStrictEqual(hashOf(card), hashOf({ ...card, target: targets.message }));
  });
});
