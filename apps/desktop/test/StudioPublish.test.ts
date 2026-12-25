import { assert, describe, it } from "@effect/vitest";
import {
  decodeYDocFromUpdate,
  extractDocBlocks,
  readProseMirrorDocFromYDoc,
} from "@zeke/doc-format";
import { maxMarkdownFileChars } from "@zeke/doc-format/markdown";
import { workbookFromYjsUpdate } from "@zeke/doc-format/workbookEditing";
import {
  extractSheetsWorkbookFromEnvelope,
  PublishToSpaceRequest,
  spacePublishPath,
  type StudioSheetsWorkbook,
} from "@zeke/shared";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import { Effect, Fiber, Schema } from "effect";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach } from "vitest";
import { makeSpacesApi } from "../src/main/serverApi/spacesApi.ts";
import { makeServerApiTransport } from "../src/main/serverApi/transport.ts";
import { StudioStore, studioDbPath } from "../src/main/studio/store/StudioStore.ts";
import { studioMigrations } from "../src/main/studio/store/studioMigrations.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import {
  makeStudioPublisher,
  makeStudioSourceDeps,
  StudioPublish,
  type StudioPublisherDeps,
} from "../src/main/studio/studioPublish.ts";
import { makeStudioPublishIpcHandlers } from "../src/main/studio/studioPublishIpcHandlers.ts";
import {
  initialStudioPublishState,
  type StudioPublishState,
  studioPublishReducer,
} from "../src/renderer/lib/studioPublish.ts";
import {
  type StudioPublishAnswer,
  StudioPublishIpcChannel,
  type StudioPublishRequest,
} from "../src/studioPublishIpc.ts";
import { cleanupTempDirs, makeTempDir } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA, wsAId } from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

/**
 * Publishing a Studio workbook into a Space from the main process: what
 * leaves this computer (byte for byte), the size check before anything is
 * sent, Cancel, Try again under one request id, and the local record of
 * where it went. The server is a fake `fetch` behind the real Spaces client.
 */

const spaceId = "space-finance";
const docId = "doc-published-1";
const serverAddress = "https://zeke.test";

interface SentRequest {
  readonly url: URL;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string;
  readonly signal: AbortSignal | undefined;
}

const docAnswer = (title: string) => ({
  _tag: "Doc",
  id: docId,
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
  formatVersion: 1,
  createdAt: "2026-12-18T10:00:00.000Z",
  updatedAt: "2026-12-18T10:00:00.000Z",
  editedAt: "2026-12-18T10:00:00.000Z",
});

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** A fake server: records each request and answers with `answer`. */
const makeServer = (answer: (request: SentRequest, index: number) => Promise<Response>) => {
  const sent: Array<SentRequest> = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const request: SentRequest = {
      url,
      method: init?.method ?? "GET",
      headers: Object.fromEntries(Object.entries(init?.headers ?? {})),
      body: typeof init?.body === "string" ? init.body : "",
      signal: init?.signal ?? undefined,
    };
    sent.push(request);
    return answer(request, sent.length - 1);
  };
  const api = makeSpacesApi(makeServerApiTransport({ serverAddress, scheme: "zeke-test", fetch }));
  return { sent, api };
};

/** A request body exactly as the wire contract says: an extra field fails. */
const decodeSent = Schema.decodeUnknownSync(PublishToSpaceRequest, {
  onExcessProperty: "error",
});

const publishedAnswer = (request: SentRequest) =>
  Promise.resolve(json(200, docAnswer(decodeSent(JSON.parse(request.body)).title ?? "")));

/** The real Studio deps of the publisher, with a fake server and session. */
const makePublisherDeps = (
  server: ReturnType<typeof makeServer>,
  counts: { published: number; spacesChanged: number },
  now: () => Date = () => new Date("2026-12-18T10:00:00.000Z"),
) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const store = yield* StudioStore;
    const deps: StudioPublisherDeps = {
      ...makeStudioSourceDeps(studio, store),
      tokenFor: () => Effect.succeed({ found: true, token: "session-token-secret" } as const),
      send: (token, workspaceId, target, request) =>
        server.api.publishToSpace(token, workspaceId, target, request),
      spaceNameOf: () => Effect.succeed("Finance"),
      published: () =>
        Effect.sync(() => {
          counts.published += 1;
        }),
      spacesChanged: () =>
        Effect.sync(() => {
          counts.spacesChanged += 1;
        }),
      now,
    };
    return deps;
  });

const sampleWorkbook: StudioSheetsWorkbook = {
  schemaVersion: 1,
  sheets: [
    {
      sheetId: "sheet-1",
      name: "Summary",
      index: 0,
      cells: {
        A1: { input: "Item", style: { bold: true } },
        B1: { input: "Value", numberFormat: "#,##0.00" },
        A2: { input: "Alpha" },
        B2: { input: "100" },
        B3: { input: "=B2*2" },
      },
    },
  ],
  charts: [
    {
      id: "summary-chart",
      sheetId: "sheet-1",
      kind: "column",
      categoriesRange: "A2:A2",
      seriesRanges: [{ id: "vals", name: "Value", range: "B2:B3" }],
    },
  ],
};

const createWorkbook = (title: string, workbook: StudioSheetsWorkbook) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const created = yield* studio.createDocument({
      kind: "sheets",
      title,
      initialBody: { workbook },
    });
    if (!created.ok) {
      return yield* Effect.die(new Error(created.message));
    }
    return created.data;
  });

const request = (fileId: string, overrides?: Partial<StudioPublishRequest>) => ({
  requestId: "0b7e7c4a-2f7d-4c3e-9a51-6f0a3a6f1d01",
  fileId,
  spaceId,
  title: "Q4 forecast",
  expectedScope: scopeA,
  ...overrides,
});

/** The bytes a request sent: its JSON body, and the Yjs update in its seed. */
const bytesOf = (sent: SentRequest) => {
  const body = decodeSent(JSON.parse(sent.body));
  const update = Buffer.from(body.seed.snapshot, "base64");
  return { body, update, text: `${sent.body}\n${update.toString("latin1")}` };
};

describe("Publishing a Studio workbook to a Space", () => {
  it.effect("sends only sheets, formats and charts: no private marker leaves", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      const tmp = makeTempDir("zeke-publish-src-");
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const server = makeServer(publishedAnswer);
        const counts = { published: 0, spacesChanged: 0 };
        const deps = yield* makePublisherDeps(server, counts);

        // A chat and its prompt.
        const chat = yield* studio.createChat({ title: "chat-title-MARKER-CHAT" });
        assert.isTrue(chat.ok);
        if (!chat.ok) return;
        yield* studio.updateDraft({
          chatId: chat.data.chatId,
          draftText: "please use MARKER-PROMPT for the forecast",
        });

        // Another file in the library.
        const otherPath = path.join(tmp, "notes-MARKER-OTHERNAME.txt");
        fs.writeFileSync(otherPath, "secret MARKER-OTHERFILE contents");
        // The original imported file: its name and path must never leave.
        const originalPath = path.join(tmp, "budget-MARKER-ORIGINAL.csv");
        fs.writeFileSync(originalPath, "Item,Value\nAlpha,100\nBeta,250\n");
        const attached = yield* studio.importAttachments({
          chatId: chat.data.chatId,
          filePaths: [otherPath, originalPath],
          expectedScope: scopeA,
        });
        assert.isTrue(attached.ok, attached.ok ? "" : attached.message);
        if (!attached.ok) return;
        const originalFileId = attached.data[1]?.fileId;
        const otherFileId = attached.data[0]?.fileId;
        assert.isString(originalFileId);
        assert.isString(otherFileId);
        if (originalFileId === undefined || otherFileId === undefined) return;

        const imported = yield* studio.importSpreadsheetCopy({
          fileId: originalFileId,
          expectedScope: scopeA,
        });
        assert.isTrue(imported.ok, imported.ok ? "" : imported.message);
        if (!imported.ok) return;
        const fileId = imported.data.file.fileId;
        const firstRead = yield* studio.readDocument({ fileId, expectedScope: scopeA });
        assert.isTrue(firstRead.ok);
        if (!firstRead.ok) return;
        const firstSheet = extractSheetsWorkbookFromEnvelope(firstRead.data.document)?.sheets[0]
          ?.sheetId;
        assert.isString(firstSheet);
        if (firstSheet === undefined) return;

        // Version history: a cell typed, then cleared; only history holds it.
        const v2 = yield* studio.patchDocument({
          fileId,
          expectedBaseVersionId: firstRead.data.version.versionId,
          ops: [
            {
              op: "replace_body",
              body: {
                sheetOps: [
                  // A CSV's tab is named after its file: a name the person
                  // sees and keeps is the workbook's own. Renamed, the file's
                  // name is left only where it must never leak from.
                  { op: "rename_sheet", sheetId: firstSheet, name: "Budget" },
                  {
                    op: "set_cells",
                    sheetId: firstSheet,
                    cells: {
                      D1: { input: "MARKER-HISTORY" },
                      // Calculated only: its value is never stored in a Space.
                      E1: { input: '="MARKER-"&"CALCULATED"' },
                    },
                  },
                ],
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
                sheetOps: [{ op: "set_cells", sheetId: firstSheet, cells: { D1: null } }],
              },
            },
          ],
        });
        assert.isTrue(v3.ok, v3.ok ? "" : v3.message);
        if (!v3.ok) return;

        // What Studio holds locally does have the calculated value and snapshot.
        const local = yield* studio.readDocument({ fileId, expectedScope: scopeA });
        assert.isTrue(local.ok);
        if (!local.ok) return;
        const localWorkbook = extractSheetsWorkbookFromEnvelope(local.data.document);
        assert.strictEqual(localWorkbook?.sheets[0]?.cells["E1"]?.value, "MARKER-CALCULATED");
        const snapshot = localWorkbook?.ironCalcSnapshotBase64;

        const publisher = yield* Effect.map(Effect.scope, (scope) =>
          makeStudioPublisher(deps, scope),
        );
        const answer = yield* publisher.publish(request(fileId));
        assert.strictEqual(answer.status, "published");

        assert.strictEqual(server.sent.length, 1);
        const sent = server.sent[0]!;
        assert.strictEqual(sent.method, "POST");
        assert.strictEqual(sent.url.pathname, spacePublishPath(wsAId, spaceId));
        assert.strictEqual(sent.headers["authorization"], "Bearer session-token-secret");
        const { body, update, text } = bytesOf(sent);
        assert.deepStrictEqual(Object.keys(body).toSorted(), [
          "kind",
          "requestId",
          "seed",
          "title",
        ]);
        assert.deepStrictEqual(Object.keys(body.seed).toSorted(), ["formatVersion", "snapshot"]);
        assert.isAtMost(update.byteLength, docMaxEncodedBytes);

        const privateMarkers = [
          "MARKER-CHAT",
          "MARKER-PROMPT",
          "MARKER-OTHERNAME",
          "MARKER-OTHERFILE",
          "MARKER-ORIGINAL",
          "MARKER-HISTORY",
          "MARKER-CALCULATED",
          fileId,
          originalFileId,
          otherFileId,
          chat.data.chatId,
          firstRead.data.version.versionId,
          v3.data.version.versionId,
          tmp,
        ];
        for (const marker of privateMarkers) {
          assert.notInclude(text, marker, `the publish request carries ${marker}`);
        }
        if (snapshot !== undefined) {
          assert.notInclude(text, snapshot.slice(0, 64));
        }

        // What it does carry: the inputs, formats and the chart binding.
        const published = workbookFromYjsUpdate(new Uint8Array(update));
        const cells = published.sheets[0]?.cells ?? {};
        assert.strictEqual(cells["A2"]?.input, "Alpha");
        assert.strictEqual(cells["E1"]?.input, '="MARKER-"&"CALCULATED"');
        assert.isUndefined(cells["E1"]?.value);
        assert.isUndefined(cells["D1"]);
        assert.isUndefined(published.ironCalcSnapshotBase64);
        assert.strictEqual(counts.published, 1);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("keeps inputs, formats and chart bindings in the copy", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const server = makeServer(publishedAnswer);
        const deps = yield* makePublisherDeps(server, { published: 0, spacesChanged: 0 });
        const created = yield* createWorkbook("Summary", sampleWorkbook);
        const publisher = makeStudioPublisher(deps, yield* Effect.scope);
        const answer = yield* publisher.publish(request(created.file.fileId));
        assert.strictEqual(answer.status, "published");
        const { body, update } = bytesOf(server.sent[0]!);
        assert.deepStrictEqual(
          { ...body, seed: undefined },
          {
            requestId: request("").requestId,
            kind: "sheets",
            title: "Q4 forecast",
            seed: undefined,
          },
        );
        const published = workbookFromYjsUpdate(new Uint8Array(update));
        const cells = published.sheets[0]?.cells ?? {};
        assert.strictEqual(cells["B3"]?.input, "=B2*2");
        assert.strictEqual(cells["B1"]?.numberFormat, "#,##0.00");
        assert.strictEqual(cells["A1"]?.style?.bold, true);
        assert.strictEqual(published.charts.length, 1);
        assert.strictEqual(published.charts[0]?.seriesRanges[0]?.range, "B2:B3");
        assert.isUndefined(published.charts[0]?.spec);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("refuses a workbook over the size limit before sending anything", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const server = makeServer(publishedAnswer);
        const deps = yield* makePublisherDeps(server, { published: 0, spacesChanged: 0 });
        const long = "x".repeat(1_000);
        const cells: Record<string, { input: string }> = {};
        for (let row = 1; row <= 1_700; row += 1) {
          cells[`A${row}`] = { input: `${row}-${long}` };
        }
        const created = yield* createWorkbook("Large", {
          schemaVersion: 1,
          sheets: [{ sheetId: "sheet-1", name: "Data", index: 0, cells }],
          charts: [],
        });
        const publisher = makeStudioPublisher(deps, yield* Effect.scope);
        const answer = yield* publisher.publish(request(created.file.fileId));
        assert.strictEqual(answer.status, "failed");
        if (answer.status !== "failed") return;
        assert.strictEqual(answer.reason, "too-large");
        assert.include(answer.message, "too large to publish");
        assert.include(answer.message, "1.5 MB");
        assert.strictEqual(server.sent.length, 0);
        const copies = yield* deps.listCopies(created.file.fileId, scopeA);
        assert.deepStrictEqual(copies, []);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("Cancel aborts the request in flight and answers cancelled", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const started = Promise.withResolvers<void>();
        const server = makeServer(
          (sent) =>
            new Promise<Response>((_resolve, reject) => {
              started.resolve();
              sent.signal?.addEventListener("abort", () => reject(new Error("aborted")));
            }),
        );
        const counts = { published: 0, spacesChanged: 0 };
        const deps = yield* makePublisherDeps(server, counts);
        const created = yield* createWorkbook("Summary", sampleWorkbook);
        const publisher = makeStudioPublisher(deps, yield* Effect.scope);
        const running = yield* Effect.forkChild(publisher.publish(request(created.file.fileId)));
        yield* Effect.promise(() => started.promise);
        assert.isTrue(yield* publisher.cancel(request("").requestId));
        const answer = yield* Fiber.join(running);
        assert.deepStrictEqual(answer, { status: "cancelled" });
        assert.strictEqual(server.sent[0]?.signal?.aborted, true);
        assert.isFalse(yield* publisher.cancel(request("").requestId));
        assert.deepStrictEqual(yield* deps.listCopies(created.file.fileId, scopeA), []);
        assert.strictEqual(counts.published, 0);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("Try again sends the same request id, and a double click sends once", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const server = makeServer((sent, index) =>
          index === 0 ? Promise.resolve(json(503, {})) : publishedAnswer(sent),
        );
        const deps = yield* makePublisherDeps(server, { published: 0, spacesChanged: 0 });
        const created = yield* createWorkbook("Summary", sampleWorkbook);
        const publisher = makeStudioPublisher(deps, yield* Effect.scope);

        const first = yield* publisher.publish(request(created.file.fileId));
        assert.strictEqual(first.status, "failed");
        if (first.status === "failed") {
          assert.strictEqual(first.reason, "unreachable");
          // The server may have taken it: never "nothing was published".
          assert.notInclude(first.message, "Nothing was published");
          assert.include(first.message, "may already be in the Space");
        }
        // Try again, twice at once: one request, under the same id.
        const [second, third] = yield* Effect.all(
          [
            publisher.publish(request(created.file.fileId)),
            publisher.publish(request(created.file.fileId)),
          ],
          { concurrency: "unbounded" },
        );
        assert.strictEqual(second.status, "published");
        assert.deepStrictEqual(second, third);
        assert.strictEqual(server.sent.length, 2);
        assert.deepStrictEqual(
          server.sent.map((sent) => bytesOf(sent).body.requestId),
          [request("").requestId, request("").requestId],
        );
        const copies = yield* deps.listCopies(created.file.fileId, scopeA);
        assert.strictEqual(copies.length, 1);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "after an unsure end (unreachable or Cancel), opening the dialog again reuses the request id until a sure answer",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const started = Promise.withResolvers<void>();
          const server = makeServer((sent, index) => {
            if (index === 0) {
              return Promise.resolve(json(503, {}));
            }
            if (index === 1) {
              return new Promise<Response>((_resolve, reject) => {
                started.resolve();
                sent.signal?.addEventListener("abort", () => reject(new Error("aborted")));
              });
            }
            return publishedAnswer(sent);
          });
          const deps = yield* makePublisherDeps(server, { published: 0, spacesChanged: 0 });
          const created = yield* createWorkbook("Summary", sampleWorkbook);
          const fileId = created.file.fileId;
          const publisher = makeStudioPublisher(deps, yield* Effect.scope);
          const firstId = crypto.randomUUID();

          const unreachable = yield* publisher.publish(request(fileId, { requestId: firstId }));
          assert.strictEqual(
            unreachable.status === "failed" ? unreachable.reason : "",
            "unreachable",
          );

          // The dialog closed and opened again, with a new id: then Cancel.
          const reopenedId = crypto.randomUUID();
          const running = yield* Effect.forkChild(
            publisher.publish(request(fileId, { requestId: reopenedId })),
          );
          yield* Effect.promise(() => started.promise);
          assert.isTrue(yield* publisher.cancel(reopenedId));
          assert.deepStrictEqual(yield* Fiber.join(running), { status: "cancelled" });

          // Opened once more: still the first id, so the server never makes a second copy.
          const finalId = crypto.randomUUID();
          const done = yield* publisher.publish(request(fileId, { requestId: finalId }));
          assert.strictEqual(done.status, "published");
          assert.strictEqual(done.status === "published" ? done.copy.requestId : "", firstId);
          assert.deepStrictEqual(
            server.sent.map((sent) => bytesOf(sent).body.requestId),
            [firstId, firstId, firstId],
          );

          // Published: the next publish of the file is a new one, under the window's id.
          const nextId = crypto.randomUUID();
          yield* publisher.publish(request(fileId, { requestId: nextId }));
          assert.strictEqual(bytesOf(server.sent[3]!).body.requestId, nextId);
          // Another Space never shares the file's kept id.
          const otherId = crypto.randomUUID();
          yield* publisher.publish(request(fileId, { requestId: otherId, spaceId: "space-other" }));
          assert.strictEqual(bytesOf(server.sent[4]!).body.requestId, otherId);
        }).pipe(Effect.scoped, Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "a kept request id whose copy was deleted is forgotten, said plainly, and the next publish makes a new copy",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const answers = [
            () => Promise.resolve(json(503, {})),
            () => Promise.resolve(json(404, { _tag: "DocNotFound", message: "No such doc." })),
          ];
          const server = makeServer((sent, index) => answers[index]?.() ?? publishedAnswer(sent));
          const deps = yield* makePublisherDeps(server, { published: 0, spacesChanged: 0 });
          const created = yield* createWorkbook("Summary", sampleWorkbook);
          const fileId = created.file.fileId;
          const publisher = makeStudioPublisher(deps, yield* Effect.scope);
          const [first, second, third] = [
            crypto.randomUUID(),
            crypto.randomUUID(),
            crypto.randomUUID(),
          ];

          yield* publisher.publish(request(fileId, { requestId: first }));
          // Meanwhile the server finished the first publish, and its copy was deleted.
          const deleted = yield* publisher.publish(request(fileId, { requestId: second }));
          assert.deepStrictEqual(deleted, {
            status: "failed",
            reason: "copy-deleted",
            message:
              "The earlier copy was deleted from the Space. Publish again to create a new one.",
          });
          const published = yield* publisher.publish(request(fileId, { requestId: third }));
          assert.strictEqual(published.status, "published");
          assert.deepStrictEqual(
            server.sent.map((sent) => bytesOf(sent).body.requestId),
            [first, first, third],
          );
        }).pipe(Effect.scoped, Effect.provide(harness.layer));
      }),
  );

  it.effect("a changed workbook or title after an unsure end is a new copy, under a new id", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const server = makeServer((sent, index) =>
          index < 3 ? Promise.resolve(json(503, {})) : publishedAnswer(sent),
        );
        const deps = yield* makePublisherDeps(server, { published: 0, spacesChanged: 0 });
        const created = yield* createWorkbook("Summary", sampleWorkbook);
        const fileId = created.file.fileId;
        const publisher = makeStudioPublisher(deps, yield* Effect.scope);
        const [id0, id1, id2] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
        const id3 = crypto.randomUUID();

        yield* publisher.publish(request(fileId, { requestId: id0 }));
        const patched = yield* studio.patchDocument({
          fileId,
          expectedBaseVersionId: created.version.versionId,
          ops: [
            {
              op: "replace_body",
              body: {
                sheetOps: [{ op: "set_cells", sheetId: "sheet-1", cells: { B2: { input: "7" } } }],
              },
            },
          ],
        });
        assert.isTrue(patched.ok);
        // Edited: the new content goes under a new id.
        yield* publisher.publish(request(fileId, { requestId: id1 }));
        // Renamed: so does the new title.
        yield* publisher.publish(request(fileId, { requestId: id2, title: "Renamed" }));
        // The same content and title again: the id kept for them.
        const done = yield* publisher.publish(
          request(fileId, { requestId: id3, title: "Renamed" }),
        );
        assert.strictEqual(done.status, "published");
        const sentIds = server.sent.map((sent) => bytesOf(sent).body.requestId);
        assert.strictEqual(sentIds[0], id0);
        assert.strictEqual(new Set(sentIds.slice(0, 3)).size, 3);
        assert.notInclude([id0, id1, id2, id3], sentIds[1]);
        assert.notInclude([id0, id1, id2, id3], sentIds[2]);
        assert.strictEqual(sentIds[3], sentIds[2]);
        const lastSent = bytesOf(server.sent[3]!);
        assert.strictEqual(lastSent.body.title, "Renamed");
        const cells = workbookFromYjsUpdate(new Uint8Array(lastSent.update)).sheets[0]?.cells;
        assert.strictEqual(cells?.["B2"]?.input, "7");
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "Try again under the same window id after the workbook changed sends a fresh id with the new content, and Cancel still works",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const started = Promise.withResolvers<void>();
          const server = makeServer((sent, index) => {
            if (index === 0) {
              return Promise.resolve(json(503, {}));
            }
            if (index === 1) {
              return new Promise<Response>((_resolve, reject) => {
                started.resolve();
                sent.signal?.addEventListener("abort", () => reject(new Error("aborted")));
              });
            }
            return publishedAnswer(sent);
          });
          const deps = yield* makePublisherDeps(server, { published: 0, spacesChanged: 0 });
          const created = yield* createWorkbook("Summary", sampleWorkbook);
          const fileId = created.file.fileId;
          const publisher = makeStudioPublisher(deps, yield* Effect.scope);
          const windowId = crypto.randomUUID();

          const unsure = yield* publisher.publish(request(fileId, { requestId: windowId }));
          assert.strictEqual(unsure.status === "failed" ? unsure.reason : "", "unreachable");
          // The workbook changes while the dialog stays open.
          const patched = yield* studio.patchDocument({
            fileId,
            expectedBaseVersionId: created.version.versionId,
            ops: [
              {
                op: "replace_body",
                body: {
                  sheetOps: [
                    { op: "set_cells", sheetId: "sheet-1", cells: { B2: { input: "7" } } },
                  ],
                },
              },
            ],
          });
          assert.isTrue(patched.ok);

          // Try again resends the window's id: the server gets a fresh one,
          // and Cancel by the window's id still stops it.
          const running = yield* Effect.forkChild(
            publisher.publish(request(fileId, { requestId: windowId })),
          );
          yield* Effect.promise(() => started.promise);
          const freshId = bytesOf(server.sent[1]!).body.requestId;
          assert.notStrictEqual(freshId, windowId);
          assert.isTrue(yield* publisher.cancel(windowId));
          assert.deepStrictEqual(yield* Fiber.join(running), { status: "cancelled" });
          assert.strictEqual(server.sent[1]?.signal?.aborted, true);

          // Try again once more: the fresh id is kept for the new content.
          const done = yield* publisher.publish(request(fileId, { requestId: windowId }));
          assert.strictEqual(done.status === "published" ? done.copy.requestId : "", freshId);
          assert.deepStrictEqual(
            server.sent.map((sent) => bytesOf(sent).body.requestId),
            [windowId, freshId, freshId],
          );
          for (const sent of server.sent.slice(1)) {
            const cells = workbookFromYjsUpdate(new Uint8Array(bytesOf(sent).update)).sheets[0]
              ?.cells;
            assert.strictEqual(cells?.["B2"]?.input, "7");
          }
        }).pipe(Effect.scoped, Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "a refusal after a lost answer and a changed workbook never lets the window resend its first id",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          // The server finishes every request id it is sent; the first
          // answer is lost on the way back, the second is a refusal.
          const finished = new Map<string, string>();
          const server = makeServer((sent, index) => {
            const body = decodeSent(JSON.parse(sent.body));
            if (index === 1) {
              return Promise.resolve(
                json(403, { _tag: "SpaceActionNotAllowed", message: "Not allowed in this Space." }),
              );
            }
            const b2 = workbookFromYjsUpdate(new Uint8Array(bytesOf(sent).update)).sheets[0]?.cells[
              "B2"
            ]?.input;
            const content = finished.get(body.requestId) ?? b2 ?? "";
            finished.set(body.requestId, content);
            return index === 0
              ? Promise.resolve(json(503, {}))
              : Promise.resolve(json(200, { ...docAnswer(content), id: `doc-${content}` }));
          });
          const deps = yield* makePublisherDeps(server, { published: 0, spacesChanged: 0 });
          const created = yield* createWorkbook("Summary", sampleWorkbook);
          const fileId = created.file.fileId;
          const publisher = makeStudioPublisher(deps, yield* Effect.scope);
          const windowId = crypto.randomUUID();
          // The window as the dialog runs it (`useStudioPublish`).
          let window: StudioPublishState = initialStudioPublishState(
            "Q4 forecast",
            spaceId,
            windowId,
          );
          const press = Effect.gen(function* () {
            window = studioPublishReducer(window, { type: "start" });
            const answer: StudioPublishAnswer = yield* publisher.publish(
              request(fileId, { requestId: window.requestId }),
            );
            window = studioPublishReducer(window, {
              type: "answered",
              answer,
              requestId: crypto.randomUUID(),
            });
            return answer;
          });

          const lost = yield* press;
          assert.strictEqual(lost.status === "failed" ? lost.reason : "", "unreachable");
          const patched = yield* studio.patchDocument({
            fileId,
            expectedBaseVersionId: created.version.versionId,
            ops: [
              {
                op: "replace_body",
                body: {
                  sheetOps: [
                    { op: "set_cells", sheetId: "sheet-1", cells: { B2: { input: "7" } } },
                  ],
                },
              },
            ],
          });
          assert.isTrue(patched.ok);
          // Try again: the main process sends a fresh id for the new content,
          // which the Space refuses.
          const refused = yield* press;
          assert.strictEqual(refused.status === "failed" ? refused.reason : "", "not-allowed");
          // The role comes back; Back and Publish.
          window = studioPublishReducer(window, { type: "back" });
          const done = yield* press;

          const sentIds = server.sent.map((sent) => bytesOf(sent).body.requestId);
          assert.strictEqual(sentIds.length, 3);
          assert.strictEqual(sentIds[0], windowId);
          assert.strictEqual(new Set(sentIds).size, 3);
          // The copy is of the workbook as it is now, never the first one.
          assert.strictEqual(done.status === "published" ? done.copy.docId : "", "doc-7");
        }).pipe(Effect.scoped, Effect.provide(harness.layer));
      }),
  );

  it.effect("Cancel after the server answered answers what it said, not cancelled", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const server = makeServer(publishedAnswer);
        const reached = Promise.withResolvers<void>();
        const deps: StudioPublisherDeps = {
          ...(yield* makePublisherDeps(server, { published: 0, spacesChanged: 0 })),
          // The docs list is still being read when Cancel comes.
          published: () => Effect.sync(() => reached.resolve()).pipe(Effect.andThen(Effect.never)),
        };
        const created = yield* createWorkbook("Summary", sampleWorkbook);
        const fileId = created.file.fileId;
        const publisher = makeStudioPublisher(deps, yield* Effect.scope);
        const windowId = crypto.randomUUID();
        const running = yield* Effect.forkChild(
          publisher.publish(request(fileId, { requestId: windowId })),
        );
        yield* Effect.promise(() => reached.promise);
        assert.isTrue(yield* publisher.cancel(windowId));
        const answer = yield* Fiber.join(running);
        assert.strictEqual(answer.status, "published");
        assert.strictEqual(answer.status === "published" ? answer.copy.requestId : "", windowId);
        assert.strictEqual((yield* deps.listCopies(fileId, scopeA)).length, 1);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("reuses a kept request id for the same copy for a day, and not after", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const server = makeServer((sent, index) =>
          index < 2 ? Promise.resolve(json(503, {})) : publishedAnswer(sent),
        );
        const start = Date.parse("2026-12-18T10:00:00.000Z");
        let now = start;
        const deps = yield* makePublisherDeps(
          server,
          { published: 0, spacesChanged: 0 },
          () => new Date(now),
        );
        const created = yield* createWorkbook("Summary", sampleWorkbook);
        const fileId = created.file.fileId;
        const publisher = makeStudioPublisher(deps, yield* Effect.scope);
        const [id0, id1, id2] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
        const hour = 60 * 60 * 1000;

        yield* publisher.publish(request(fileId, { requestId: id0 }));
        now = start + 23 * hour;
        yield* publisher.publish(request(fileId, { requestId: id1 }));
        // A day after the first try: the server may have dropped it, so a new id.
        now = start + 24 * hour + 1;
        const done = yield* publisher.publish(request(fileId, { requestId: id2 }));
        assert.strictEqual(done.status, "published");
        assert.deepStrictEqual(
          server.sent.map((sent) => bytesOf(sent).body.requestId),
          [id0, id0, id2],
        );
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("two dialogs publishing the same copy at once send one request id", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const server = makeServer(publishedAnswer);
        const deps = yield* makePublisherDeps(server, { published: 0, spacesChanged: 0 });
        const created = yield* createWorkbook("Summary", sampleWorkbook);
        const fileId = created.file.fileId;
        const publisher = makeStudioPublisher(deps, yield* Effect.scope);
        const [one, other] = [crypto.randomUUID(), crypto.randomUUID()];

        const [first, second] = yield* Effect.all(
          [
            publisher.publish(request(fileId, { requestId: one })),
            publisher.publish(request(fileId, { requestId: other })),
          ],
          { concurrency: "unbounded" },
        );
        assert.strictEqual(first.status, "published");
        assert.strictEqual(second.status, "published");
        const sentIds = server.sent.map((sent) => bytesOf(sent).body.requestId);
        assert.strictEqual(sentIds.length, 2);
        assert.strictEqual(sentIds[0], sentIds[1]);
        assert.include([one, other], sentIds[0]);
        assert.strictEqual((yield* deps.listCopies(fileId, scopeA)).length, 1);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("a sure refusal from the server forgets the kept request id", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const answers = [
          () => Promise.resolve(json(503, {})),
          () =>
            Promise.resolve(
              json(400, {
                _tag: "InvalidWorkspaceRequest",
                message:
                  "This document is too large: its saved state is over 1.5 MB, the most one shared document can hold. Make it smaller and try again.",
              }),
            ),
          () => Promise.resolve(json(503, {})),
          () =>
            Promise.resolve(
              json(403, { _tag: "SpaceActionNotAllowed", message: "Not allowed in this Space." }),
            ),
        ];
        const server = makeServer((sent, index) => answers[index]?.() ?? publishedAnswer(sent));
        const deps = yield* makePublisherDeps(server, { published: 0, spacesChanged: 0 });
        const created = yield* createWorkbook("Summary", sampleWorkbook);
        const fileId = created.file.fileId;
        const publisher = makeStudioPublisher(deps, yield* Effect.scope);
        const [first, second, third, fourth, fifth] = [
          crypto.randomUUID(),
          crypto.randomUUID(),
          crypto.randomUUID(),
          crypto.randomUUID(),
          crypto.randomUUID(),
        ];

        yield* publisher.publish(request(fileId, { requestId: first }));
        const tooLarge = yield* publisher.publish(request(fileId, { requestId: second }));
        assert.strictEqual(tooLarge.status === "failed" ? tooLarge.reason : "", "too-large");
        yield* publisher.publish(request(fileId, { requestId: third }));
        const forbidden = yield* publisher.publish(request(fileId, { requestId: fourth }));
        assert.strictEqual(forbidden.status === "failed" ? forbidden.reason : "", "not-allowed");
        yield* publisher.publish(request(fileId, { requestId: fifth }));
        assert.deepStrictEqual(
          server.sent.map((sent) => bytesOf(sent).body.requestId),
          [first, first, third, third, fifth],
        );
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("says a refusal that is not about size without the size limit", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const server = makeServer(() =>
          Promise.resolve(
            json(400, {
              _tag: "InvalidWorkspaceRequest",
              message:
                "This request id was already used to publish something else. Start a new publish with a new request id.",
            }),
          ),
        );
        const deps = yield* makePublisherDeps(server, { published: 0, spacesChanged: 0 });
        const created = yield* createWorkbook("Summary", sampleWorkbook);
        const publisher = makeStudioPublisher(deps, yield* Effect.scope);
        const answer = yield* publisher.publish(request(created.file.fileId));
        assert.strictEqual(answer.status, "failed");
        if (answer.status !== "failed") return;
        assert.strictEqual(answer.reason, "refused");
        assert.notInclude(answer.message, "MB");
        assert.notInclude(answer.message, "too large");
        assert.include(answer.message, "Nothing was published");
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("a role removed mid-publish fails with nothing recorded and the list read again", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const server = makeServer(() =>
          Promise.resolve(
            json(403, { _tag: "SpaceActionNotAllowed", message: "Not allowed in this Space." }),
          ),
        );
        const counts = { published: 0, spacesChanged: 0 };
        const deps = yield* makePublisherDeps(server, counts);
        const created = yield* createWorkbook("Summary", sampleWorkbook);
        const publisher = makeStudioPublisher(deps, yield* Effect.scope);
        const answer = yield* publisher.publish(request(created.file.fileId));
        assert.deepStrictEqual(answer, {
          status: "failed",
          reason: "not-allowed",
          message: "You can no longer edit this Space, so nothing was published to it.",
        });
        assert.strictEqual(counts.spacesChanged, 1);
        assert.deepStrictEqual(yield* deps.listCopies(created.file.fileId, scopeA), []);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("records where it went, locally, and later edits send nothing", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const server = makeServer(publishedAnswer);
        const deps = yield* makePublisherDeps(server, { published: 0, spacesChanged: 0 });
        const created = yield* createWorkbook("Summary", sampleWorkbook);
        const publisher = makeStudioPublisher(deps, yield* Effect.scope);
        const answer = yield* publisher.publish(request(created.file.fileId));
        assert.strictEqual(answer.status, "published");
        const expected = {
          requestId: request("").requestId,
          spaceId,
          spaceName: "Finance",
          docId,
          title: "Q4 forecast",
          publishedAt: "2026-12-18T10:00:00.000Z",
        };
        assert.deepStrictEqual(answer.status === "published" ? answer.copy : null, expected);
        assert.deepStrictEqual(yield* publisher.listCopies(created.file.fileId, scopeA), [
          expected,
        ]);

        // Edited afterwards in Studio: nothing goes to the Space.
        const patched = yield* studio.patchDocument({
          fileId: created.file.fileId,
          expectedBaseVersionId: created.version.versionId,
          ops: [
            {
              op: "replace_body",
              body: {
                sheetOps: [{ op: "set_cells", sheetId: "sheet-1", cells: { B2: { input: "7" } } }],
              },
            },
          ],
        });
        assert.isTrue(patched.ok);
        assert.strictEqual(server.sent.length, 1);
        assert.deepStrictEqual(yield* publisher.listCopies(created.file.fileId, scopeA), [
          expected,
        ]);
        // Another workspace's Studio holds no record of it.
        assert.deepStrictEqual(
          yield* publisher.listCopies(created.file.fileId, {
            accountId: "acct-a",
            workspaceId: "00000000-0000-4000-8000-000000000002",
          }),
          [],
        );
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("migrates a version 1 Studio database, keeping its files", () =>
    Effect.gen(function* () {
      const storageRoot = makeTempDir("zeke-publish-migrate-");
      const dbPath = studioDbPath(storageRoot, scopeA);
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      const v1 = new DatabaseSync(dbPath);
      studioMigrations[0]!(v1, dbPath);
      v1.exec("PRAGMA user_version = 1");
      v1.prepare(
        `INSERT INTO library_files (file_id, origin, relative_path, storage_path, display_name,
           mime_type, size_bytes, created_at, updated_at)
         VALUES ('file-1', 'generated', 'a.sheets.json', 'a.sheets.json', 'a.sheets.json',
           'application/json', 2, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      ).run();
      v1.close();
      yield* Effect.gen(function* () {
        const store = yield* StudioStore;
        yield* store.openScope(scopeA);
        assert.isNotNull(yield* store.getLibraryFile(scopeA, "file-1"));
        yield* store.recordPublishedCopy(scopeA, {
          fileId: "file-1",
          requestId: "r1",
          spaceId,
          spaceName: "Finance",
          docId,
          title: "Copy",
          publishedAt: "2026-12-18T10:00:00.000Z",
        });
        const copies = yield* store.listPublishedCopies(scopeA, "file-1");
        assert.strictEqual(copies.length, 1);
        const attempt = {
          fileId: "file-1",
          spaceId,
          title: "Copy",
          seedSha256: "a".repeat(64),
          startedAt: "2026-12-18T10:00:00.000Z",
          keptSince: "2026-12-17T10:00:00.000Z",
        };
        assert.strictEqual(
          yield* store.claimPendingPublish(scopeA, { ...attempt, requestId: "r2" }),
          "r2",
        );
        assert.strictEqual(
          yield* store.claimPendingPublish(scopeA, { ...attempt, requestId: "r3" }),
          "r2",
        );
      }).pipe(Effect.provide(StudioStore.layer({ storageRoot })));
    }),
  );
});

/** A Markdown file in Studio's library, as one an agent or a person added. */
const addMarkdown = (name: string, text: string) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const source = path.join(makeTempDir("zeke-publish-md-"), name);
    fs.writeFileSync(source, text);
    const chat = yield* studio.createChat({ title: "Plan" });
    if (!chat.ok) return yield* Effect.die(new Error(chat.message));
    const added = yield* studio.importAttachments({
      chatId: chat.data.chatId,
      filePaths: [source],
      expectedScope: scopeA,
    });
    const fileId = added.ok ? added.data[0]?.fileId : undefined;
    return fileId ?? (yield* Effect.die(new Error("The file was not added.")));
  });

describe("Publishing a Markdown file to a Space", () => {
  const report = [
    "# Content plan",
    "",
    "Write **one** piece",
    "a week. See [the notes](./private-notes.md).",
    "",
    "| Week | Publish |",
    "| --- | --- |",
    "| 4 Jan | Fixes |",
  ].join("\n");

  it.effect("sends the doc the file makes, and leaves the file as it was", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const server = makeServer(publishedAnswer);
        const deps = yield* makePublisherDeps(server, { published: 0, spacesChanged: 0 });
        const fileId = yield* addMarkdown("content-plan.md", report);
        const publisher = makeStudioPublisher(deps, yield* Effect.scope);
        const answer = yield* publisher.publish(request(fileId, { title: "Content plan" }));
        assert.strictEqual(answer.status, "published");

        const { body, update, text } = bytesOf(server.sent[0]!);
        assert.strictEqual(body.kind, "doc");
        assert.strictEqual(body.title, "Content plan");
        const ydoc = decodeYDocFromUpdate(new Uint8Array(update));
        const blocks = extractDocBlocks(readProseMirrorDocFromYDoc(ydoc));
        ydoc.destroy();
        assert.deepStrictEqual(
          blocks.map((block) => [block.kind, block.text]),
          [
            ["paragraph", "Write one piece a week. See the notes."],
            ["table", "Week\tPublish\n4 Jan\tFixes"],
          ],
        );
        // Neither the file's own name nor where a local link went leaves.
        assert.notInclude(text, "content-plan.md");
        assert.notInclude(text, "private-notes");
        assert.notInclude(text, fileId);

        const after = yield* studio.readLibraryFilePreview({ fileId, expectedScope: scopeA });
        assert.isTrue(after.ok);
        if (!after.ok) return;
        assert.strictEqual(new TextDecoder().decode(after.data.bytes), report);
        assert.strictEqual((yield* deps.listCopies(fileId, scopeA)).length, 1);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("sends only the content the person was shown", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const server = makeServer(publishedAnswer);
        const deps = yield* makePublisherDeps(server, { published: 0, spacesChanged: 0 });
        const fileId = yield* addMarkdown("content-plan.md", report);
        const publisher = makeStudioPublisher(deps, yield* Effect.scope);
        // As the window calls it: a hash lost on the way in would turn the check off.
        const handlers = yield* makeStudioPublishIpcHandlers.pipe(
          Effect.provideService(StudioPublish, { ...publisher, listCopies: deps.listCopies }),
        );
        const publish = handlers[StudioPublishIpcChannel.publishStudioDocument];
        const show = Effect.gen(function* () {
          const shown = yield* studio.readLibraryFilePreview({ fileId, expectedScope: scopeA });
          return (
            (shown.ok && "contentSha256" in shown.data ? shown.data.contentSha256 : undefined) ??
            (yield* Effect.die(new Error("The preview has no hash.")))
          );
        });
        const before = yield* show;
        // Edited on disk: no new version, so only the bytes tell.
        const file = yield* (yield* StudioStore).getLibraryFile(scopeA, fileId);
        const directories = yield* StudioDirectories;
        fs.appendFileSync(path.join(directories.scopeDir(scopeA), file!.storagePath), "\n\nMore.");

        const other = yield* publish(
          request(fileId, { contentSha256: before, requestId: crypto.randomUUID() }),
        );
        assert.deepInclude(other, { status: "failed", reason: "changed" });
        assert.strictEqual(server.sent.length, 0);
        const same = yield* publish(request(fileId, { contentSha256: yield* show }));
        assert.strictEqual(same.status, "published");
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("tried again after a lost answer, sends the same request id for the same words", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const server = makeServer((sent, index) =>
          index === 0 ? Promise.resolve(json(503, {})) : publishedAnswer(sent),
        );
        const deps = yield* makePublisherDeps(server, { published: 0, spacesChanged: 0 });
        const fileId = yield* addMarkdown("content-plan.md", report);
        const publisher = makeStudioPublisher(deps, yield* Effect.scope);
        const [first, second] = [crypto.randomUUID(), crypto.randomUUID()];
        yield* publisher.publish(request(fileId, { requestId: first }));
        yield* publisher.publish(request(fileId, { requestId: second }));
        assert.deepStrictEqual(
          server.sent.map((sent) => bytesOf(sent).body.requestId),
          [first, first],
        );
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("refuses a file too long for a doc, and any other file, before anything is sent", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const server = makeServer(publishedAnswer);
        const deps = yield* makePublisherDeps(server, { published: 0, spacesChanged: 0 });
        const publisher = makeStudioPublisher(deps, yield* Effect.scope);
        const long = yield* addMarkdown("long.md", "a".repeat(maxMarkdownFileChars + 1));
        const tooLong = yield* publisher.publish(request(long));
        assert.strictEqual(tooLong.status === "failed" ? tooLong.reason : "", "too-large");
        // Short enough in characters, too large as a doc.
        const heavy = yield* addMarkdown("heavy.md", "\u6f22".repeat(maxMarkdownFileChars));
        assert.deepInclude(yield* publisher.publish(request(heavy)), { reason: "too-large" });
        const notes = yield* addMarkdown("notes.txt", "# Words");
        const refused = yield* publisher.publish(request(notes));
        assert.strictEqual(refused.status === "failed" ? refused.reason : "", "not-publishable");
        assert.strictEqual(server.sent.length, 0);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );
});
