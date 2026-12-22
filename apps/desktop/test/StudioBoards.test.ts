import { assert, describe, it } from "@effect/vitest";
import {
  emptyStudioBoardBody,
  studioBoardFromYDoc,
  studioBoardToYDoc,
} from "@zeke/doc-format/whiteboardFile";
import { addWhiteboardItems, moveWhiteboardItems } from "@zeke/doc-format/whiteboardEditing";
import { studioDocumentToolSchemas } from "@zeke/shared";
import {
  extractStudioBoardBodyFromEnvelope,
  type StudioBoardBody,
} from "@zeke/shared/studioBoards";
import type { StudioDocumentAssetRef } from "@zeke/shared/studioDocumentContracts";
import { Effect } from "effect";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, vi } from "vitest";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { makeTestDocumentOps } from "./studioCheckpointTestHelpers.ts";
import { cleanupTempDirs } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA, scopeB } from "./studioServiceTestHelpers.ts";

/**
 * Private whiteboards in Studio's library (`.board.json`): saved, reopened,
 * restored and found by their words, with their pictures from the private
 * library, never changed by an agent, and never outside their workspace.
 */

const fetching = vi.spyOn(globalThis, "fetch");
afterEach(() => {
  // A private board never asks a server for anything.
  assert.strictEqual(fetching.mock.calls.length, 0);
  cleanupTempDirs();
});

const png = (tag: string) => {
  const bytes = new Uint8Array(33 + tag.length);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(bytes.buffer).setUint32(16, 4);
  new DataView(bytes.buffer).setUint32(20, 3);
  bytes.set(new TextEncoder().encode(tag), 33);
  return bytes;
};

const sticky = (id: string, text: string) =>
  ({ id, type: "sticky", box: [0, 0, 160, 160], color: "yellow", text }) as const;
const picture = (id: string, assetId: string) =>
  ({ id, type: "picture", box: [200, 0, 40, 30], assetId }) as const;

/** `body` after `edit` on the canvas's own document. */
const edited = (
  body: StudioBoardBody,
  edit: (ydoc: ReturnType<typeof studioBoardToYDoc>) => void,
) => {
  const ydoc = studioBoardToYDoc(body);
  edit(ydoc);
  return studioBoardFromYDoc(ydoc);
};
const boardOf = (...items: Parameters<typeof addWhiteboardItems>[1]) =>
  edited(emptyStudioBoardBody, (ydoc) => addWhiteboardItems(ydoc, items));

const createBoard = (
  title: string,
  body?: StudioBoardBody,
  assets?: ReadonlyArray<StudioDocumentAssetRef>,
) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const created = yield* studio.createDocument({
      expectedScope: scopeA,
      kind: "whiteboard",
      title,
      ...(body === undefined ? {} : { initialBody: body }),
      ...(assets === undefined ? {} : { initialAssets: assets }),
    });
    if (!created.ok) return yield* Effect.die(new Error(created.message));
    return created.data;
  });

const addPicture = (tag: string) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const added = yield* studio.importDocImage({
      expectedScope: scopeA,
      name: `${tag}.png`,
      bytes: png(tag),
    });
    if (!added.ok) return yield* Effect.die(new Error(added.message));
    return added.data.libraryFileId;
  });

const idOf = (item: unknown): unknown =>
  typeof item === "object" && item !== null ? Reflect.get(item, "id") : undefined;

/** Where the board's file is. */
const pathOf = (file: { readonly fileId: string; readonly relativePath: string }) =>
  Effect.gen(function* () {
    const directories = yield* StudioDirectories;
    return path.join(
      directories.libraryFilePaths(scopeA, file.fileId).currentDir,
      file.relativePath,
    );
  });

const inStudio = <A, E>(
  test: (
    harness: ReturnType<typeof makeStudioHarness>,
  ) => Effect.Effect<A, E, Studio | StudioStore | StudioDirectories>,
) =>
  Effect.gen(function* () {
    const harness = makeStudioHarness();
    yield* test(harness).pipe(Effect.provide(harness.layer));
  });

describe("A private whiteboard in Studio", () => {
  it.effect("starts empty and Clean, as a file with an item to a line", () =>
    inStudio(() =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const created = yield* createBoard("Plan");
        assert.strictEqual(created.file.displayName, "Plan.board.json");
        assert.deepStrictEqual(created.document.body, emptyStudioBoardBody);
        const saved = yield* studio.patchDocument({
          expectedScope: scopeA,
          fileId: created.file.fileId,
          expectedBaseVersionNumber: 1,
          ops: [
            { op: "replace_body", body: boardOf(sticky("b", "Second"), sticky("a", "First")) },
            { op: "set_title", title: "Week one" },
          ],
        });
        assert.isTrue(saved.ok);
        if (!saved.ok) return;
        assert.strictEqual(saved.data.file.displayName, "Week one.board.json");
        const text = readFileSync(yield* pathOf(created.file), "utf8");
        const items = text.split("\n").filter((line) => line.includes('"type":"sticky"'));
        assert.deepStrictEqual(
          items
            .map((line) => line.trim().replace(/,$/, ""))
            .map((line): unknown => JSON.parse(line))
            .map((item) => idOf(item)),
          ["a", "b"],
        );
        const preview = yield* studio.readLibraryFilePreview({
          expectedScope: scopeA,
          fileId: created.file.fileId,
        });
        assert.isTrue(preview.ok && preview.data.kind === "whiteboard");
        if (!preview.ok || preview.data.kind !== "whiteboard") return;
        assert.strictEqual(preview.data.title, "Week one");
        assert.deepStrictEqual(
          preview.data.body,
          extractStudioBoardBodyFromEnvelope(saved.data.document),
        );
      }),
    ),
  );

  it.effect("keeps its pictures in the private library, and declares only those it shows", () =>
    inStudio(() =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const [red, blue] = [yield* addPicture("red"), yield* addPicture("blue")];
        const body = boardOf(picture("p", "one"));
        const created = yield* createBoard("Pictures", body, [
          { assetId: "one", libraryFileId: red },
          { assetId: "unused", libraryFileId: blue },
        ]);
        assert.deepStrictEqual(created.document.assets, [{ assetId: "one", libraryFileId: red }]);
        const read = (expectedScope: typeof scopeA | typeof scopeB, libraryFileId: string) =>
          studio.readLibraryDocImage({ expectedScope, libraryFileId });
        const bytes = yield* read(scopeA, red);
        assert.isTrue(
          bytes.ok && bytes.data !== null && Buffer.from(png("red")).equals(bytes.data),
        );
        // Neither a board nor anything that is no picture reads as one.
        assert.deepStrictEqual(yield* read(scopeA, created.file.fileId), { ok: true, data: null });
        assert.deepStrictEqual(yield* read(scopeA, "../../secret"), { ok: true, data: null });

        const foreign = yield* studio.patchDocument({
          expectedScope: scopeA,
          fileId: created.file.fileId,
          expectedBaseVersionNumber: 1,
          ops: [
            { op: "upsert_asset", asset: { assetId: "two", libraryFileId: "not-a-file-here" } },
            { op: "replace_body", body: boardOf(picture("p", "two")) },
          ],
        });
        assert.isTrue(!foreign.ok && foreign.error === "unauthorized_asset");
      }),
    ),
  );

  it.effect("gives back every earlier state, one restored as the newest", () =>
    inStudio(() =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const red = yield* addPicture("red");
        const first = boardOf(sticky("a", "First"), picture("p", "one"));
        const created = yield* createBoard("Plan", first, [{ assetId: "one", libraryFileId: red }]);
        const { fileId } = created.file;
        const saved = yield* studio.patchDocument({
          expectedScope: scopeA,
          fileId,
          expectedBaseVersionNumber: 1,
          ops: [
            {
              op: "replace_body",
              body: edited(emptyStudioBoardBody, (ydoc) => {
                addWhiteboardItems(ydoc, [sticky("a", "First")]);
                moveWhiteboardItems(ydoc, ["a"], 500, 0);
              }),
            },
          ],
        });
        assert.isTrue(saved.ok && saved.data.document.assets.length === 0);
        const docOps = makeTestDocumentOps(yield* StudioStore, yield* StudioDirectories);
        const history = yield* docOps.execute(
          { scope: scopeA },
          { operation: "history_list", fileId },
        );
        assert.isTrue(history.ok && history.operation === "history_list");
        if (!history.ok || history.operation !== "history_list") return;
        assert.strictEqual(history.data.kind, "whiteboard");
        assert.deepStrictEqual(
          history.data.checkpoints.map(({ summary }) => summary),
          ["Edited in Whiteboards", "Created"],
        );
        const restored = yield* docOps.execute(
          { scope: scopeA },
          {
            operation: "history_restore",
            fileId,
            checkpointId: history.data.checkpoints[1]!.checkpointId,
          },
        );
        assert.isTrue(restored.ok, restored.ok ? "" : restored.message);
        const now = yield* studio.readDocument({ expectedScope: scopeA, fileId });
        assert.isTrue(now.ok);
        if (!now.ok) return;
        assert.strictEqual(now.data.version.versionNumber, 3);
        assert.deepStrictEqual(now.data.document.body, first);
        assert.deepStrictEqual(now.data.document.assets, created.document.assets);
      }),
    ),
  );

  it.effect("refuses a save over a newer version, and content no board may hold", () =>
    inStudio(() =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const { file } = yield* createBoard("Plan", boardOf(sticky("a", "First")));
        const save = (base: number, body: Record<string, unknown>) =>
          studio.patchDocument({
            expectedScope: scopeA,
            fileId: file.fileId,
            expectedBaseVersionNumber: base,
            ops: [{ op: "replace_body", body }],
          });
        assert.isTrue((yield* save(1, boardOf(sticky("a", "Second")))).ok);
        const late = yield* save(1, boardOf(sticky("a", "Late")));
        assert.isTrue(!late.ok && late.error === "version_conflict");
        const hostile: Record<string, unknown> = { ...emptyStudioBoardBody };
        Object.defineProperty(hostile, "__proto__", { value: { polluted: 1 }, enumerable: true });
        for (const body of [
          { ...emptyStudioBoardBody, items: [{ ...sticky("a", "x"), box: [1e9, 0, 1, 1] }] },
          { ...emptyStudioBoardBody, items: [{ id: "constructor", type: "sticky" }] },
          hostile,
        ]) {
          const refused = yield* save(2, body);
          assert.isFalse(refused.ok);
        }
        const kept = yield* studio.readDocument({ expectedScope: scopeA, fileId: file.fileId });
        assert.isTrue(kept.ok && kept.data.version.versionNumber === 2);
      }),
    ),
  );

  it.effect("shows a file it cannot read as its text, never as an empty board", () =>
    inStudio(() =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const { file } = yield* createBoard("Plan", boardOf(sticky("a", "First")));
        const onDisk = yield* pathOf(file);
        writeFileSync(onDisk, readFileSync(onDisk, "utf8").replace("[0,0,160,160]", "[1e9,0,1,1]"));
        const preview = yield* studio.readLibraryFilePreview({
          expectedScope: scopeA,
          fileId: file.fileId,
        });
        assert.isTrue(preview.ok && preview.data.kind === "text");
        const patched = yield* studio.patchDocument({
          expectedScope: scopeA,
          fileId: file.fileId,
          expectedBaseVersionNumber: 2,
          ops: [{ op: "set_title", title: "Taken over" }],
        });
        assert.isFalse(patched.ok);
        assert.include(readFileSync(onDisk, "utf8"), "First");
      }),
    ),
  );

  it.effect("is found by its title and words, and by nothing a card showed", () =>
    inStudio(() =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const board = boardOf(sticky("a", "Marmalade forecasts"));
        const body = {
          ...board,
          items: [
            ...board.items,
            {
              id: "card",
              type: "card",
              order: "V",
              box: [0, 0, 300, 146],
              target: { kind: "doc", docId: "aaaaaaaa-1111-4111-8111-111111111111" },
              frozen: {
                copiedAt: "2026-12-22T09:30:00Z",
                title: "Clementine",
                place: "Doc",
                body: { kind: "note", text: "Nothing here yet" },
              },
            },
          ],
        };
        const { file } = yield* createBoard("Zephyrine review", body);
        yield* Effect.promise(() => studio.whenIndexIdle());
        const search = (query: string) =>
          studio
            .searchLibraryFiles({ expectedScope: scopeA, query })
            .pipe(
              Effect.map((answer) => (answer.ok ? answer.data.map((match) => match.fileId) : [])),
            );
        assert.deepStrictEqual(yield* search("Marmalade"), [file.fileId]);
        assert.deepStrictEqual(yield* search("Zephyrine"), [file.fileId]);
        assert.deepStrictEqual(yield* search("Clementine"), []);
        assert.deepStrictEqual(yield* search("yellow"), []);
        const listed = (filter: "whiteboard" | "code" | "other") =>
          studio
            .listLibraryFiles({ expectedScope: scopeA, filter })
            .pipe(Effect.map((answer) => (answer.ok ? answer.data.length : -1)));
        assert.deepStrictEqual(
          [yield* listed("whiteboard"), yield* listed("code"), yield* listed("other")],
          [1, 0, 0],
        );
      }),
    ),
  );

  it.effect("stays in its own workspace", () =>
    inStudio((harness) =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const red = yield* addPicture("red");
        const { file } = yield* createBoard("Plan", boardOf(sticky("a", "Mine")));
        yield* harness.selectWorkspace(scopeB.accountId, scopeB.workspaceId);
        const request = { expectedScope: scopeB, fileId: file.fileId };
        assert.isFalse((yield* studio.readDocument(request)).ok);
        assert.isFalse((yield* studio.readLibraryFilePreview(request)).ok);
        assert.isFalse(
          (yield* studio.patchDocument({
            ...request,
            expectedBaseVersionNumber: 1,
            ops: [{ op: "set_title", title: "Theirs" }],
          })).ok,
        );
        assert.deepStrictEqual(
          yield* studio.readLibraryDocImage({ expectedScope: scopeB, libraryFileId: red }),
          { ok: true, data: null },
        );
        // Nor does the workspace that is open answer for the board's own.
        assert.isFalse((yield* studio.readDocument({ ...request, expectedScope: scopeA })).ok);
      }),
    ),
  );
});

describe("Agents and private whiteboards", () => {
  it("are never offered the kind", () => {
    const serialized = JSON.stringify(studioDocumentToolSchemas);
    assert.notInclude(serialized, "whiteboard");
    assert.notInclude(serialized, ".board.json");
  });

  it.effect("read one, and are told plainly that they cannot make or change one yet", () =>
    inStudio(() =>
      Effect.gen(function* () {
        const { file } = yield* createBoard("Plan", boardOf(sticky("a", "Mine alone")));
        const docOps = makeTestDocumentOps(yield* StudioStore, yield* StudioDirectories);
        const agent = { scope: scopeA, caller: "agent" } as const;
        const { fileId } = file;
        const read = yield* docOps.execute(agent, { operation: "read", fileId });
        assert.include(JSON.stringify(read), "Mine alone");
        for (const request of [
          { operation: "create", kind: "whiteboard", title: "Agent board" },
          {
            operation: "patch",
            fileId,
            expectedBaseVersionNumber: 1,
            ops: [{ op: "replace_body", body: emptyStudioBoardBody }],
          },
          {
            operation: "patch",
            fileId: "Plan.board.json",
            expectedBaseVersionNumber: 1,
            ops: [{ op: "set_title", title: "Taken over" }],
          },
        ]) {
          const refused = yield* docOps.execute(agent, request);
          assert.isTrue(!refused.ok && refused.error === "unsupported_format");
          if (!refused.ok) assert.include(refused.message, "cannot create or edit whiteboards yet");
        }
        const preview = yield* docOps.execute(agent, { operation: "preview", fileId });
        assert.isTrue(!preview.ok && preview.error === "unsupported_format");
      }),
    ),
  );
});
