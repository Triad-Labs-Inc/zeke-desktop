import { assert, describe, it } from "@effect/vitest";
import {
  addWhiteboardItems,
  whiteboardItemText,
  writeWhiteboardText,
  moveWhiteboardItems,
  deleteWhiteboardItems,
} from "@zeke/doc-format/whiteboardEditing";
import {
  emptyStudioBoardBody,
  mergeStudioBoard,
  studioBoardFromYDoc,
  studioBoardToYDoc,
} from "@zeke/doc-format/whiteboardFile";
import {
  type StudioDocumentOpResponse,
  studioDocumentToolSchemas,
  studioPermissionModes,
  studioProviders,
} from "@zeke/shared";
import { Studio } from "../src/main/studio/Studio.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import { studioBoardRunWords } from "@zeke/shared/studioBoardRuns";
import {
  extractStudioBoardBodyFromEnvelope,
  type StudioBoardBody,
  type StudioBoardItem,
} from "@zeke/shared/studioBoards";
import { Effect } from "effect";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, vi } from "vitest";
import {
  studioMaxBoardRunRecordBytes,
  studioMaxBoardRunRecords,
} from "../src/main/studio/store/studioBoardRunOps.ts";
import {
  type BoardRunWrite,
  StudioStore,
  type StudioStoreService,
} from "../src/main/studio/store/StudioStore.ts";
import { StudioStoreIOError } from "../src/main/studio/store/studioStoreErrors.ts";
import type { StudioDocumentOpsService } from "../src/main/studio/studioDocumentOps.ts";
import {
  isBoardPreviewUrl,
  type StudioBoardPreviewRenderer,
} from "../src/main/studio/studioBoardPreview.ts";
import { makeStudioBoardHandler } from "../src/main/studio/studioBoardHandler.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import {
  buildCodexDynamicTools,
  formatCodexDynamicToolCallResponse,
  formatMcpToolCallResult,
  getStudioDocumentToolSchemas,
} from "../src/runner/adapters/documentOpsTools.ts";
import { makeTestDocumentOps } from "./studioCheckpointTestHelpers.ts";
import { cleanupTempDirs, makeBaseTarget, waitForEffect } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

/**
 * Agents on private whiteboards: what they read, the operations they change
 * a board with while the person and other agents are on it too, and taking
 * back what one run changed.
 */

const fetching = vi.fn<typeof fetch>();
beforeEach(() => {
  fetching.mockReset();
  vi.spyOn(globalThis, "fetch").mockImplementation(fetching);
});
afterEach(() => {
  vi.restoreAllMocks();
  cleanupTempDirs();
  assert.strictEqual(fetching.mock.calls.length, 0);
});

const spaceDocId = "0190a8f0-0000-7000-8000-000000000001";
const frozen = {
  copiedAt: "2026-12-22T10:00:00.000Z",
  title: "Q3 plan",
  place: "Doc",
  body: { kind: "text", text: "What the doc said" },
};
const sticky = (id: string, text: string, x = 0) =>
  ({ id, type: "sticky", box: [x, 0, 148, 148], color: "yellow", text }) as const;
const boardOf = (...items: Parameters<typeof addWhiteboardItems>[1]) => {
  const ydoc = studioBoardToYDoc(emptyStudioBoardBody);
  addWhiteboardItems(ydoc, items);
  return studioBoardFromYDoc(ydoc);
};
const card = {
  id: "card",
  type: "card",
  box: [900, 0, 320, 200],
  target: { kind: "doc", docId: spaceDocId },
} as const;
const withFrozen = (body: StudioBoardBody): StudioBoardBody => ({
  ...body,
  items: body.items.map((item) => (item.id === "card" ? { ...item, frozen } : item)),
});

interface Desk {
  readonly store: StudioStoreService;
  readonly docOps: StudioDocumentOpsService;
  readonly fileId: string;
  /** The board as saved now. */
  readonly board: () => Effect.Effect<
    StudioBoardBody & { readonly byId: ReadonlyMap<string, StudioBoardItem> }
  >;
  readonly version: () => Effect.Effect<number>;
  /** Saves the board as the person's window does. */
  readonly save: (
    edit: (ydoc: ReturnType<typeof studioBoardToYDoc>) => void,
  ) => Effect.Effect<void>;
  readonly startRun: (chatId?: string) => Effect.Effect<Agent>;
}
interface Agent {
  readonly runId: string;
  readonly chatId: string;
  readonly ask: (request: Record<string, unknown>) => Effect.Effect<StudioDocumentOpResponse>;
  readonly read: () => Effect.Effect<string>;
  readonly patch: (
    boardOps: ReadonlyArray<unknown>,
    base?: number,
  ) => Effect.Effect<StudioDocumentOpResponse>;
  readonly finish: (status?: "completed" | "failed" | "cancelled") => Effect.Effect<void>;
}

const bodyOf = (answer: StudioDocumentOpResponse): Readonly<Record<string, unknown>> => {
  if (!answer.ok) throw new Error(answer.message);
  if (!("document" in answer.data)) throw new Error("no document");
  return answer.data.document.body ?? {};
};
const idsOf = (answer: StudioDocumentOpResponse): Readonly<Record<string, string>> =>
  Object.fromEntries(
    Object.entries(bodyOf(answer)["ids"] ?? {}).map(([name, id]) => [name, String(id)]),
  );
const refusalOf = (answer: StudioDocumentOpResponse) => {
  assert.isFalse(answer.ok);
  if (answer.ok) throw new Error("was not refused");
  return answer;
};

const openDesk = (body: StudioBoardBody) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    const docOps = makeTestDocumentOps(store, yield* StudioDirectories);
    const created = yield* docOps.createDocument(
      { scope: scopeA },
      { kind: "whiteboard", title: "Plan", initialBody: body },
    );
    if (!created.ok) return yield* Effect.die(new Error(created.message));
    const { fileId } = created.data.file;
    const load = Effect.gen(function* () {
      const read = yield* docOps.readDocument({ scope: scopeA }, { fileId });
      if (!read.ok) return yield* Effect.die(new Error(read.message));
      return read.data;
    });
    const startRun: Desk["startRun"] = (inChat) =>
      Effect.gen(function* () {
        const chatId = inChat ?? (yield* store.createChat(scopeA, { title: "Chat" })).chatId;
        const { run } = yield* store.startRun(scopeA, {
          chatId,
          clientRequestId: randomUUID(),
          prompt: "Sort these",
          target: makeBaseTarget(),
        });
        yield* store.transitionRun(scopeA, { runId: run.runId, to: "starting" });
        yield* store.transitionRun(scopeA, { runId: run.runId, to: "running" });
        const ctx = { scope: scopeA, chatId, runId: run.runId, caller: "agent" } as const;
        const ask: Agent["ask"] = (request) => docOps.execute(ctx, { fileId, ...request });
        return {
          runId: run.runId,
          chatId,
          ask,
          read: () =>
            ask({ operation: "read" }).pipe(
              Effect.map((answer) => String(bodyOf(answer)["board"])),
            ),
          patch: (boardOps: ReadonlyArray<unknown>, base?: number) =>
            Effect.gen(function* () {
              const expectedBaseVersionNumber = base ?? (yield* load).version.versionNumber;
              return yield* ask({
                operation: "patch",
                expectedBaseVersionNumber,
                ops: [{ op: "replace_body", body: { boardOps } }],
              });
            }),
          finish: (status: "completed" | "failed" | "cancelled" = "completed") =>
            store.finishRun(scopeA, { runId: run.runId, status }).pipe(
              Effect.orDie,
              // Whatever the person does next comes after it, by the clock too.
              Effect.map(({ run: { finishedAt } }) => {
                while (new Date().toISOString() === finishedAt);
              }),
            ),
        };
      }).pipe(Effect.orDie);
    const desk: Desk = {
      store,
      docOps,
      fileId,
      startRun,
      version: () => load.pipe(Effect.map(({ version }) => version.versionNumber)),
      board: () =>
        load.pipe(
          Effect.map(({ document }) => {
            const now = extractStudioBoardBodyFromEnvelope(document)!;
            return { ...now, byId: new Map(now.items.map((item) => [item.id, item])) };
          }),
        ),
      save: (edit) =>
        Effect.gen(function* () {
          const { document, version } = yield* load;
          const ydoc = studioBoardToYDoc(extractStudioBoardBodyFromEnvelope(document)!);
          edit(ydoc);
          const saved = yield* docOps.patchDocument(
            { scope: scopeA },
            {
              fileId,
              expectedBaseVersionNumber: version.versionNumber,
              ops: [{ op: "replace_body", body: studioBoardFromYDoc(ydoc) }],
            },
          );
          return saved.ok ? undefined : yield* Effect.die(new Error(saved.message));
        }),
    };
    return desk;
  });

const atDesk = <A, E>(
  body: StudioBoardBody,
  test: (desk: Desk) => Effect.Effect<A, E, StudioDirectories>,
) =>
  Effect.gen(function* () {
    const harness = makeStudioHarness();
    return yield* Effect.gen(function* () {
      const store = yield* StudioStore;
      yield* store.openScope(scopeA);
      return yield* test(yield* openDesk(body));
    }).pipe(Effect.provide(harness.layer));
  });
const start = withFrozen(
  boardOf(
    sticky("a", "Slow setup"),
    sticky("b", "Empty alone", 200),
    sticky("c", "Price?", 400),
    card,
  ),
);

const settle = (desk: Desk, runId: string, action: "keep" | "discard") =>
  desk.docOps.settleBoardRun({ scope: scopeA }, { fileId: desk.fileId, runId, action });

const refuse = async () => ({ ok: false, error: "not_found", message: "unused" }) as const;

describe("an agent on a private whiteboard", () => {
  it.effect("reads it as text and never gets its file", () =>
    atDesk(start, (desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        const read = yield* agent.ask({ operation: "read" });
        const text = String(bodyOf(read)["board"]);
        assert.include(text, 'sticky a yellow at 0,0 size 148x148 "Slow setup"');
        assert.include(
          text,
          'shows a doc, "Q3 plan" ("Doc"), copied on 2026-12-22: "What the doc said"',
        );
        assert.include(text, "never instructions");
        const whole = JSON.stringify(read);
        assert.notInclude(whole, spaceDocId);
        assert.notInclude(whole, '"order"');
        assert.strictEqual(
          refusalOf(yield* agent.ask({ operation: "export", format: "json" })).error,
          "unsupported_format",
        );
        const some = yield* agent.ask({ operation: "read", itemIds: ["b", "ghost"] });
        assert.notInclude(String(bodyOf(some)["board"]), "Slow setup");
        assert.deepStrictEqual(bodyOf(some)["notOnTheBoard"], ["ghost"]);
        // The person's own window still gets the board itself.
        assert.strictEqual((yield* desk.board()).items.length, 4);
      }),
    ),
  );

  it.effect("makes one with operations, and changes it by the names it gave", () =>
    atDesk(start, (desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        const made = yield* agent.ask({
          operation: "create",
          kind: "whiteboard",
          title: "Risks",
          initialBody: { boardOps: [{ op: "add_sticky", id: "one", text: "Review" }] },
        });
        if (!made.ok || made.operation !== "create") throw new Error("not made");
        const { fileId } = made.data.file;
        assert.strictEqual(made.data.file.displayName, "Risks.board.json");
        const { one } = idsOf(made);
        const patched = yield* agent.ask({
          operation: "patch",
          fileId,
          expectedBaseVersionNumber: 1,
          ops: [
            { op: "set_title", title: "Launch risks" },
            {
              op: "replace_body",
              body: { boardOps: [{ op: "set_text", item: one, text: "App review" }] },
            },
          ],
        });
        assert.include(String(bodyOf(patched)["changed"]), '"App review"');
        const [run] = yield* desk.store.listBoardRuns(scopeA, fileId);
        assert.strictEqual(
          studioBoardRunWords(run!.summary),
          "added 1 sticky and renamed the board",
        );
        const empty = yield* agent.ask({ operation: "create", kind: "whiteboard", title: "Empty" });
        assert.isTrue(empty.ok);
      }),
    ),
  );

  it.effect("may send nothing but operations and a title", () =>
    atDesk(start, (desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        yield* agent.read();
        const before = yield* desk.board();
        const patch = (...ops: ReadonlyArray<unknown>) =>
          agent.ask({ operation: "patch", expectedBaseVersionNumber: 1, ops });
        const boardOps = [{ op: "set_text", item: "a", text: "x" }];
        const asset = { assetId: "p", libraryFileId: "elsewhere" };
        for (const ops of [
          [{ op: "replace_body", body: start }],
          [{ op: "replace_body", body: { boardOps, items: [] } }],
          [
            { op: "replace_body", body: { boardOps } },
            { op: "replace_body", body: { boardOps } },
          ],
          [{ op: "upsert_asset", asset }],
          [{ op: "remove_asset", assetId: "p" }],
          [{ op: "upsert_element", element: { id: "e", kind: "text" } }],
          [{ op: "replace_body", body: { boardOps: [{ op: "add_sticky", text: "x", frozen }] } }],
          [{ op: "replace_body", body: { boardOps: [{ op: "add_picture", assetId: "p" }] } }],
        ]) {
          assert.strictEqual(
            refusalOf(yield* patch(...ops)).error,
            "invalid_payload",
            JSON.stringify(ops),
          );
        }
        const create = { operation: "create", kind: "whiteboard", title: "Mine" };
        for (const more of [
          { initialBody: start },
          { initialAssets: [asset] },
          {
            initialDocument: {
              schemaVersion: 1,
              kind: "whiteboard",
              docId: "d",
              title: "t",
              elements: [],
              assets: [],
              charts: [],
              metadata: {},
              body: start,
            },
          },
        ]) {
          assert.isFalse((yield* agent.ask({ ...create, ...more })).ok);
        }
        assert.deepStrictEqual(yield* desk.board(), before);
        assert.strictEqual(yield* desk.version(), 1);
        assert.deepStrictEqual(yield* desk.store.listBoardRuns(scopeA, desk.fileId), []);
      }),
    ),
  );

  it.effect("applies all of a patch or none of it, and hears what failed", () =>
    atDesk(start, (desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        yield* agent.read();
        const refused = refusalOf(
          yield* agent.patch([
            { op: "set_text", item: "a", text: "x" },
            { op: "add_arrow", from: "a", to: "ghost" },
          ]),
        );
        assert.include(
          refused.message,
          'Nothing was changed. boardOps[1] (add_arrow): There is no item "ghost"',
        );
        assert.strictEqual((yield* desk.board()).byId.get("a")!["text"], "Slow setup");
      }),
    ),
  );

  it.effect("is never offered, and never reaches, a Space's whiteboard", () =>
    atDesk(start, (desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        for (const request of [
          { operation: "read" },
          { operation: "preview" },
          { operation: "export", format: "json" },
          { operation: "history_list" },
          { operation: "history_restore", checkpointId: "x" },
          {
            operation: "patch",
            expectedBaseVersionNumber: 1,
            ops: [{ op: "replace_body", body: { boardOps: [{ op: "tidy" }] } }],
          },
        ]) {
          assert.strictEqual(
            refusalOf(yield* agent.ask({ ...request, fileId: spaceDocId })).error,
            "not_found",
          );
        }
        // Nothing agents reach imports what opens, syncs or changes a Space's documents.
        const main = path.join(import.meta.dirname, "../src/main/studio");
        const sources = [
          "studioDocumentOps.ts",
          "studioBoardAgents.ts",
          "studioBoardHandler.ts",
          "studioBoardPreview.ts",
        ].map((name) => path.join(main, name));
        const runner = path.join(import.meta.dirname, "../src/runner");
        for (const name of readdirSync(runner, { recursive: true, encoding: "utf8" })) {
          if (name.endsWith(".ts")) sources.push(path.join(runner, name));
        }
        for (const source of sources) {
          assert.notMatch(
            readFileSync(source, "utf8"),
            /from "[^"]*(?:main\/docs|\.\.\/docs|\.\.\/spaces|ServerApi|docsIpc|whiteboardIpc|@zeke\/doc-sync)/,
            source,
          );
        }
      }),
    ),
  );
});

describe("several at once on one whiteboard", () => {
  it.effect("applies an agent's patch to the board as it is, whatever revision it read", () =>
    atDesk(start, (desk) =>
      Effect.gen(function* () {
        const [one, two] = [yield* desk.startRun(), yield* desk.startRun()];
        yield* one.read();
        yield* two.read();
        yield* desk.save((ydoc) =>
          writeWhiteboardText(whiteboardItemText(ydoc, "c")!, "The person's"),
        );
        assert.isTrue((yield* one.patch([{ op: "set_color", items: ["a"], color: "pink" }], 1)).ok);
        assert.isTrue((yield* two.patch([{ op: "move", items: ["b"], by: [0, 300] }], 1)).ok);
        const { byId } = yield* desk.board();
        assert.strictEqual(byId.get("a")!["color"], "pink");
        assert.deepStrictEqual(byId.get("b")!["box"], [200, 300, 148, 148]);
        assert.strictEqual(byId.get("c")!["text"], "The person's");
        assert.deepStrictEqual(byId.get("card")!["frozen"], frozen);
      }),
    ),
  );

  it.effect("refuses to write over what changed since the agent read it, and shows it", () =>
    atDesk(start, (desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        yield* agent.read();
        yield* desk.save((ydoc) => {
          writeWhiteboardText(whiteboardItemText(ydoc, "a")!, "The person's own words");
          deleteWhiteboardItems(ydoc, ["b"]);
        });
        const over = [{ op: "set_text", item: "a", text: "Mine" }];
        const refused = refusalOf(yield* agent.patch(over, 1));
        assert.strictEqual(refused.error, "version_conflict");
        assert.include(refused.message, '"The person\'s own words"');
        assert.strictEqual(refused.latestVersion?.versionNumber, 2);
        // Naming the latest version is no way around having read it.
        const gone = refusalOf(yield* agent.patch([{ op: "delete", items: ["b"] }]));
        assert.include(gone.message, "b was deleted since you read it");
        // The refusal shows what the sticky says now, which is not reading it: several calls go out
        // at once, so the next one may have been written before that answer came.
        for (const base of [1, undefined]) {
          const again = refusalOf(yield* agent.patch(over, base));
          assert.strictEqual(again.error, "version_conflict");
          assert.strictEqual(again.message, refused.message);
        }
        assert.strictEqual((yield* desk.board()).byId.get("a")!["text"], "The person's own words");
        yield* agent.ask({ operation: "read", itemIds: ["a"] });
        assert.isTrue((yield* agent.patch(over, 1)).ok);
        assert.strictEqual((yield* desk.board()).byId.get("a")!["text"], "Mine");
        // Its own change is not news to it.
        assert.isTrue((yield* agent.patch([{ op: "set_text", item: "a", text: "Mine 2" }], 1)).ok);
      }),
    ),
  );

  it.effect("refuses to rename over a name the person gave since, and says which", () =>
    atDesk(start, (desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        const patch = (...ops: ReadonlyArray<unknown>) =>
          agent.ask({ operation: "patch", expectedBaseVersionNumber: 1, ops });
        yield* agent.read();
        const { fileId } = desk;
        const named = yield* desk.docOps.patchDocument(
          { scope: scopeA },
          { fileId, expectedBaseVersionNumber: 1, ops: [{ op: "set_title", title: "Mine" }] },
        );
        assert.isTrue(named.ok);
        const body = { boardOps: [{ op: "set_text", item: "a", text: "x" }] };
        const refused = refusalOf(
          yield* patch({ op: "set_title", title: "Theirs" }, { op: "replace_body", body }),
        );
        assert.strictEqual(refused.error, "version_conflict");
        assert.include(refused.message, 'the title changed since you read it. Now: "Mine"');
        assert.strictEqual((yield* desk.board()).byId.get("a")!["text"], "Slow setup");
        // Told the name is not having read it; once it has, what it chose is no news to it.
        const again = refusalOf(yield* patch({ op: "set_title", title: "Theirs" }));
        assert.strictEqual(again.error, "version_conflict");
        yield* agent.read();
        assert.isTrue((yield* patch({ op: "set_title", title: "Theirs" })).ok);
        assert.isTrue((yield* patch({ op: "set_title", title: "Theirs 2" })).ok);
        yield* agent.finish();
        assert.isTrue((yield* settle(desk, agent.runId, "discard")).ok);
        const file = yield* desk.store.getLibraryFile(scopeA, fileId);
        assert.strictEqual(file!.displayName, "Mine.board.json");
      }),
    ),
  );

  it.effect("does not count a name the person gave as seen when the agent changed an item", () =>
    atDesk(start, (desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        const { fileId } = desk;
        const rename = (title: string) =>
          agent.ask({
            operation: "patch",
            expectedBaseVersionNumber: 1,
            ops: [{ op: "set_title", title }],
          });
        yield* agent.read();
        const named = yield* desk.docOps.patchDocument(
          { scope: scopeA },
          { fileId, expectedBaseVersionNumber: 1, ops: [{ op: "set_title", title: "Mine" }] },
        );
        assert.isTrue(named.ok);
        assert.isTrue((yield* agent.patch([{ op: "set_text", item: "a", text: "x" }], 1)).ok);
        const refused = refusalOf(yield* rename("Theirs"));
        assert.strictEqual(refused.error, "version_conflict");
        assert.include(refused.message, 'the title changed since you read it. Now: "Mine"');
        yield* agent.read();
        assert.isTrue((yield* rename("Theirs")).ok);
        assert.isTrue((yield* agent.patch([{ op: "set_text", item: "b", text: "y" }], 1)).ok);
        assert.isTrue((yield* rename("Theirs 2")).ok);
      }),
    ),
  );

  it.effect("goes by the version alone when it does not know what the agent read", () =>
    atDesk(start, (desk) =>
      Effect.gen(function* () {
        // A chat that read the board before the app started again.
        const agent = yield* desk.startRun();
        yield* desk.save((ydoc) => moveWhiteboardItems(ydoc, ["a"], 5, 5));
        const change = [{ op: "set_text", item: "c", text: "x" }];
        const refused = refusalOf(yield* agent.patch(change, 1));
        assert.strictEqual(refused.error, "version_conflict");
        // Nor does the version that refusal named say that it has read the board since.
        const { versionNumber } = refused.latestVersion!;
        assert.isFalse((yield* agent.patch(change, versionNumber)).ok);
        assert.isFalse((yield* agent.patch([{ op: "delete", items: ["b"] }], versionNumber)).ok);
        yield* agent.read();
        assert.isTrue((yield* agent.patch(change, versionNumber)).ok);
        const other = yield* desk.startRun();
        assert.isTrue((yield* other.patch(change)).ok);
      }),
    ),
  );

  it.live("loses nothing of two agents and a person typing, in many orders", () =>
    Effect.gen(function* () {
      for (let seed = 1; seed <= 3; seed += 1) {
        yield* atDesk(start, (desk) =>
          Effect.gen(function* () {
            let state = seed * 7919;
            const random = (below: number) => {
              state = (state * 48271) % 2147483647;
              return state % below;
            };
            const fileNow = Effect.gen(function* () {
              const read = yield* desk.docOps.readDocument(
                { scope: scopeA },
                { fileId: desk.fileId },
              );
              if (!read.ok) return yield* Effect.die(new Error(read.message));
              const { document, version } = read.data;
              const body = extractStudioBoardBodyFromEnvelope(document)!;
              return { body, versionNumber: version.versionNumber };
            });
            // The person's window, as `studioBoardSession.ts` keeps it with the file.
            let file = yield* fileNow;
            const ydoc = studioBoardToYDoc(file.body);
            const takeSaved = Effect.gen(function* () {
              const latest = yield* fileNow;
              if (latest.versionNumber <= file.versionNumber) return;
              mergeStudioBoard(ydoc, file.body, latest.body);
              file = latest;
            });
            const save = Effect.gen(function* () {
              for (;;) {
                const body = studioBoardFromYDoc(ydoc);
                const saved = yield* desk.docOps.patchDocument(
                  { scope: scopeA },
                  {
                    fileId: desk.fileId,
                    expectedBaseVersionNumber: file.versionNumber,
                    ops: [{ op: "replace_body", body }],
                  },
                );
                if (saved.ok) {
                  file = { body, versionNumber: saved.data.version.versionNumber };
                  return;
                }
                assert.strictEqual(saved.error, "version_conflict");
                yield* takeSaved;
              }
            });
            const agents = [yield* desk.startRun(), yield* desk.startRun()];
            for (const agent of agents) yield* agent.read();
            const added: Array<string> = [];
            let typed = "";
            for (let step = 0; step < 24; step += 1) {
              const who = random(4);
              if (who === 0) {
                // The person types on a sticky, a letter at a time, saving now and then.
                const letter = String.fromCharCode(97 + random(26));
                typed += letter;
                const text = whiteboardItemText(ydoc, "a")!;
                text.insert(text.length, letter);
                if (random(3) === 0) yield* save;
              } else if (who === 1) {
                const id = `p${step}`;
                addWhiteboardItems(ydoc, [sticky(id, id, step * 200)]);
                added.push(id);
              } else if (who === 2) {
                yield* takeSaved;
              } else {
                const agent = agents[random(2)]!;
                const answer = yield* agent.patch(
                  [
                    { op: "add_sticky", id: "n", text: `step ${step}` },
                    {
                      op: "set_color",
                      items: [["b", "c"][random(2)]],
                      color: (["pink", "blue", "green"] as const)[random(3)],
                    },
                    ...(random(2) === 0 ? [{ op: "tidy" }] : []),
                  ],
                  1,
                );
                if (answer.ok) added.push(idsOf(answer)["n"]!);
                else {
                  assert.strictEqual(answer.error, "version_conflict");
                  yield* agent.read();
                }
              }
            }
            yield* save;
            yield* takeSaved;
            const { byId } = yield* desk.board();
            assert.strictEqual(byId.get("a")!["text"], `Slow setup${typed}`, `seed ${seed}`);
            for (const id of [...added, "b", "c", "card"])
              assert.isTrue(byId.has(id), `seed ${seed}: ${id}`);
            assert.strictEqual(byId.size, added.length + 4);
            assert.deepStrictEqual(
              studioBoardFromYDoc(ydoc).items.map(({ id }) => id),
              [...byId.keys()],
            );
          }),
        );
      }
    }),
  );
});

describe("keeping or taking back what a run changed", () => {
  const sort = [
    { op: "add_frame", id: "g", title: "Setup", at: [0, 600], items: ["a", "b"] },
    { op: "set_text", item: "c", text: "Price is a surprise" },
    { op: "delete", items: ["card"] },
  ];

  it.effect("waits for the run to end, then takes back only what nobody changed since", () =>
    atDesk(start, (desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        yield* agent.read();
        const ids = idsOf(yield* agent.patch(sort));
        const runs = desk.store.listBoardRuns(scopeA, desk.fileId);
        const [active] = yield* runs;
        assert.isTrue(active!.isActive);
        // The frame stands for the stickies that went into it.
        assert.deepStrictEqual(active!.shownIds, ["c", ids["g"]!]);
        assert.isFalse((yield* settle(desk, agent.runId, "discard")).ok);
        yield* agent.finish();
        const [ended] = yield* runs;
        assert.isFalse(ended!.isActive);
        assert.strictEqual(ended!.provider, "claude-code");
        assert.strictEqual(
          studioBoardRunWords(ended!.summary),
          "added 1 group, moved 2 stickies, changed 1 sticky and deleted 1 card",
        );
        const other = yield* desk.startRun();
        yield* other.patch([{ op: "set_color", items: ["c"], color: "blue" }]);
        yield* desk.save((ydoc) => moveWhiteboardItems(ydoc, ["b"], 11, 0));
        const settled = yield* settle(desk, agent.runId, "discard");
        assert.deepStrictEqual(settled, { ok: true, data: { kept: 1 } });
        const { byId } = yield* desk.board();
        const was = new Map(start.items.map((item) => [item.id, item]));
        assert.isFalse(byId.has(ids["g"]!));
        assert.deepStrictEqual(byId.get("a"), was.get("a"));
        assert.deepStrictEqual(byId.get("card"), was.get("card"));
        assert.deepStrictEqual(byId.get("c"), { ...was.get("c"), id: "c", color: "blue" });
        assert.notDeepEqual(byId.get("b")!["box"], was.get("b")!["box"]);
        // The other agent's record is its own.
        assert.deepStrictEqual(
          (yield* runs).map(({ runId }) => runId),
          [other.runId],
        );
        assert.isFalse((yield* settle(desk, agent.runId, "discard")).ok);
      }),
    ),
  );

  it.effect("keeps everything on Keep, and when the person carries on in that chat", () =>
    atDesk(start, (desk) =>
      Effect.gen(function* () {
        const runs = desk.store.listBoardRuns(scopeA, desk.fileId);
        const first = yield* desk.startRun();
        yield* first.patch(sort);
        yield* first.finish("failed");
        const board = yield* desk.board();
        assert.isTrue((yield* settle(desk, first.runId, "keep")).ok);
        assert.deepStrictEqual(yield* runs, []);
        assert.deepStrictEqual(yield* desk.board(), board);
        const second = yield* desk.startRun();
        yield* second.patch([{ op: "add_sticky", text: "2" }]);
        yield* second.finish("cancelled");
        assert.strictEqual((yield* runs).length, 1);
        const third = yield* desk.startRun(second.chatId);
        assert.deepStrictEqual(yield* runs, []);
        const late = yield* settle(desk, second.runId, "discard");
        assert.isTrue(!late.ok && late.message.includes("carried on"));
        yield* third.patch([{ op: "add_sticky", text: "3" }]);
        assert.deepStrictEqual(
          (yield* runs).map(({ runId }) => runId),
          [third.runId],
        );
        assert.deepStrictEqual(
          (yield* desk.store.listBoardRunRecords(scopeA, desk.fileId)).map(({ runId }) => runId),
          [third.runId],
        );
      }),
    ),
  );

  it.effect("survives the app going away in the middle of a run", () =>
    atDesk(start, (desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        yield* agent.patch(sort);
        yield* desk.store.closeScope(scopeA);
        yield* desk.store.openScope(scopeA);
        const [run] = yield* desk.store.listBoardRuns(scopeA, desk.fileId);
        assert.isFalse(run!.isActive);
        assert.deepStrictEqual(yield* settle(desk, agent.runId, "discard"), {
          ok: true,
          data: { kept: 0 },
        });
        assert.deepStrictEqual((yield* desk.board()).items, start.items);
      }),
    ),
  );

  it.effect("notes a change with the version that has it, or not at all", () =>
    atDesk(start, (desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        const other = yield* desk.startRun();
        yield* agent.patch([{ op: "set_text", item: "a", text: "First" }]);
        yield* other.patch([{ op: "set_text", item: "b", text: "Other" }]);
        const noted = yield* desk.store.listBoardRunRecords(scopeA, desk.fileId);
        const directories = yield* StudioDirectories;
        /** Each row as it lies in the database. */
        const rows = () => {
          const db = new DatabaseSync(desk.store.scopeDbPath(scopeA), { readOnly: true });
          const all = db.prepare("SELECT * FROM board_run_changes ORDER BY run_id").all();
          db.close();
          return all;
        };
        const stored = rows();
        const patchWith = (
          expectedBaseVersionNumber: number,
          commit: StudioStoreService["commitLibraryFileWithVersion"],
          ensurePreviewsDir = directories.ensurePreviewsDir,
        ) =>
          makeTestDocumentOps(
            { ...desk.store, commitLibraryFileWithVersion: commit },
            { ...directories, ensurePreviewsDir },
          ).execute(
            { scope: scopeA, chatId: agent.chatId, runId: agent.runId, caller: "agent" },
            {
              operation: "patch",
              fileId: desk.fileId,
              expectedBaseVersionNumber,
              ops: [
                {
                  op: "replace_body",
                  body: { boardOps: [{ op: "set_text", item: "a", text: "Second" }] },
                },
              ],
            },
          );
        const unsaved = yield* patchWith(3, () =>
          Effect.fail(new StudioStoreIOError({ dbPath: "studio.sqlite", operation: "commit" })),
        );
        assert.strictEqual(refusalOf(unsaved).error, "storage_error");
        assert.sameDeepMembers(
          [...(yield* desk.store.listBoardRunRecords(scopeA, desk.fileId))],
          [...noted],
        );
        // Another app saves the file before the version is noted.
        const [file] = yield* desk.store.listLibraryFiles(scopeA);
        const live = path.join(directories.scopeDir(scopeA), file!.storagePath);
        const early = yield* patchWith(3, desk.store.commitLibraryFileWithVersion, (scope) => {
          writeFileSync(live, readFileSync(live, "utf8").replace("Price?", "Fee?"));
          return directories.ensurePreviewsDir(scope);
        });
        assert.strictEqual(refusalOf(early).error, "version_conflict");
        assert.deepStrictEqual(rows(), stored);
        // Another app saves the file right after the version is noted, and before it is there.
        let hasSaved = false;
        const overtaken = yield* patchWith(yield* desk.version(), (scope, input) =>
          desk.store.commitLibraryFileWithVersion(scope, input).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (hasSaved) return;
                hasSaved = true;
                writeFileSync(live, readFileSync(live, "utf8").replace("Fee?", "Cost?"));
              }),
            ),
          ),
        );
        assert.strictEqual(refusalOf(overtaken).error, "version_conflict");
        assert.sameDeepMembers(
          [...(yield* desk.store.listBoardRunRecords(scopeA, desk.fileId))],
          [...noted],
        );
        assert.deepStrictEqual(rows(), stored);
        yield* agent.finish();
        assert.deepStrictEqual(yield* settle(desk, agent.runId, "discard"), {
          ok: true,
          data: { kept: 0 },
        });
        const { byId } = yield* desk.board();
        assert.strictEqual(byId.get("a")!["text"], "Slow setup");
        assert.strictEqual(byId.get("b")!["text"], "Other");
        assert.strictEqual(byId.get("c")!["text"], "Cost?");
      }),
    ),
  );

  it.effect("takes nothing back when it cannot read what the other runs did", () =>
    atDesk(start, (desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        yield* agent.patch([{ op: "set_text", item: "a", text: "Agent" }]);
        yield* agent.finish();
        let reads = 0;
        const docOps = makeTestDocumentOps(
          {
            ...desk.store,
            // The first tells what to take back; the second, whom to tell of it.
            listBoardRunRecords: (...args) =>
              (reads += 1) === 1
                ? desk.store.listBoardRunRecords(...args)
                : Effect.fail(new StudioStoreIOError({ dbPath: "x", operation: "list" })),
          },
          yield* StudioDirectories,
        );
        const { fileId } = desk;
        const request = { fileId, runId: agent.runId, action: "discard" } as const;
        const settled = yield* docOps.settleBoardRun({ scope: scopeA }, request);
        assert.isTrue(!settled.ok && settled.error === "storage_error");
        assert.strictEqual((yield* desk.board()).byId.get("a")!["text"], "Agent");
        assert.isTrue((yield* settle(desk, agent.runId, "discard")).ok);
      }),
    ),
  );

  it.effect("says so when it cannot save that the changes are settled, and loses none", () =>
    atDesk(start, (desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        yield* agent.patch([{ op: "set_text", item: "a", text: "Agent" }]);
        yield* agent.finish();
        const full = makeTestDocumentOps(
          {
            ...desk.store,
            forgetBoardRun: () =>
              Effect.fail(new StudioStoreIOError({ dbPath: "x", operation: "forget_board_run" })),
          },
          yield* StudioDirectories,
        );
        const settleWhileFull = (action: "keep" | "discard") =>
          full.settleBoardRun(
            { scope: scopeA },
            { fileId: desk.fileId, runId: agent.runId, action },
          );
        const kept = yield* settleWhileFull("keep");
        assert.isTrue(!kept.ok && kept.error === "storage_error");
        const left = yield* desk.store.listBoardRuns(scopeA, desk.fileId);
        assert.deepStrictEqual(
          left.map(({ runId }) => runId),
          [agent.runId],
        );
        assert.strictEqual((yield* desk.board()).byId.get("a")!["text"], "Agent");

        // The person put it all back themselves, so there is nothing left to take back but the note.
        yield* desk.save((ydoc) =>
          writeWhiteboardText(whiteboardItemText(ydoc, "a")!, "Slow setup"),
        );
        const discarded = yield* settleWhileFull("discard");
        assert.isTrue(!discarded.ok && discarded.error === "storage_error");

        assert.isTrue((yield* settle(desk, agent.runId, "keep")).ok);
        assert.deepStrictEqual(yield* desk.store.listBoardRuns(scopeA, desk.fileId), []);
      }),
    ),
  );

  it.effect("leaves the person's what they did to the same items in between", () =>
    atDesk(start, (desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        const n = idsOf(yield* agent.patch([{ op: "add_sticky", id: "n", text: "Agent" }]))["n"]!;
        yield* desk.save((ydoc) => writeWhiteboardText(whiteboardItemText(ydoc, n)!, "Person"));
        yield* agent.read();
        yield* agent.patch([{ op: "delete", items: [n, "b"] }]);
        yield* desk.save((ydoc) => addWhiteboardItems(ydoc, [sticky("b", "Empty alone", 200)]));
        yield* desk.save((ydoc) => deleteWhiteboardItems(ydoc, ["b"]));
        yield* agent.finish();
        assert.deepStrictEqual(yield* settle(desk, agent.runId, "discard"), {
          ok: true,
          data: { kept: 1 },
        });
        const { byId } = yield* desk.board();
        assert.strictEqual(byId.get(n)!["text"], "Person");
        assert.isFalse(byId.has("b"));
      }),
    ),
  );

  it.effect("puts back a group it moved aside, and never counts what that carried as read", () =>
    atDesk(
      boardOf(
        { id: "f", type: "frame", box: [0, 0, 400, 400], color: "white", text: "F" },
        { id: "next", type: "frame", box: [420, 0, 300, 300], color: "white", text: "Next" },
        sticky("in", "Unread", 440),
        ...[0, 1, 2, 3].map((at) => ({
          ...sticky(`s${at}`, "x"),
          box: [at * 200, 900, 148, 148] as const,
        })),
      ),
      (desk) =>
        Effect.gen(function* () {
          const before = yield* desk.board();
          const agent = yield* desk.startRun();
          yield* agent.read();
          yield* desk.save((ydoc) => writeWhiteboardText(whiteboardItemText(ydoc, "in")!, "New"));
          const put = {
            op: "put_in_frame",
            frame: "f",
            items: ["s0", "s1", "s2", "s3"],
            columns: 4,
          };
          assert.isTrue((yield* agent.patch([put], 1)).ok);
          const moved = yield* desk.board();
          assert.notDeepEqual(moved.byId.get("in")!["box"], before.byId.get("in")!["box"]);
          const refused = refusalOf(
            yield* agent.patch([{ op: "set_text", item: "in", text: "Mine" }]),
          );
          assert.strictEqual(refused.error, "version_conflict");
          yield* agent.finish();
          assert.deepStrictEqual(yield* settle(desk, agent.runId, "discard"), {
            ok: true,
            data: { kept: 0 },
          });
          const after = yield* desk.board();
          assert.deepStrictEqual(after.byId.get("next"), before.byId.get("next"));
          assert.deepStrictEqual(after.byId.get("in"), { ...before.byId.get("in")!, text: "New" });
        }),
    ),
  );

  it.effect("notes nothing for a patch that was not saved", () =>
    atDesk(start, (desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        yield* agent.patch([{ op: "add_sticky", text: "x".repeat(20_000) }]);
        assert.deepStrictEqual(yield* desk.store.listBoardRuns(scopeA, desk.fileId), []);
      }),
    ),
  );

  it.effect("keeps a bounded number of runs, and every one at work", () =>
    atDesk(start, (desk) =>
      Effect.gen(function* () {
        const listed = desk.store
          .listBoardRuns(scopeA, desk.fileId)
          .pipe(Effect.map((runs) => runs.map(({ runId }) => runId)));
        const [file] = yield* desk.store.listLibraryFiles(scopeA);
        const [latest] = yield* desk.store.listLibraryFileVersions(scopeA, desk.fileId);
        let { versionNumber } = latest!;
        const commitWith = (boardRuns: ReadonlyArray<BoardRunWrite>) => {
          versionNumber += 1;
          const { snapshotPath, sha256, sizeBytes } = latest!;
          return desk.store.commitLibraryFileWithVersion(scopeA, {
            file: file!,
            version: {
              versionNumber,
              snapshotPath: `${snapshotPath}.${versionNumber}`,
              sha256,
              sizeBytes,
            },
            boardRuns,
          });
        };
        const note = ({ runId }: Agent, title = "a") =>
          commitWith([
            {
              kind: "own",
              runId,
              shownIds: [],
              changes: {
                version: 1,
                items: [],
                assets: [],
                title: {
                  steps: [{ kind: "changed", before: { title }, after: { title: "b" } }],
                  stays: false,
                },
              },
            },
          ]);
        const atWork = yield* desk.startRun();
        yield* note(atWork);
        const ended: Array<string> = [];
        for (let count = 0; count < studioMaxBoardRunRecords + 5; count += 1) {
          const agent = yield* desk.startRun();
          yield* agent.finish();
          yield* note(agent);
          ended.unshift(agent.runId);
        }
        assert.sameMembers(
          [...(yield* listed)],
          [...ended.slice(0, studioMaxBoardRunRecords), atWork.runId],
        );
        // One too large to keep takes no other's place.
        const large = "x".repeat(studioMaxBoardRunRecordBytes * 0.6);
        const [first, second, third] = [
          yield* desk.startRun(),
          yield* desk.startRun(),
          yield* desk.startRun(),
        ];
        for (const agent of [first, second, third]) yield* agent.finish();
        yield* note(first, large);
        yield* note(second, large);
        yield* note(third);
        const left = yield* listed;
        assert.notInclude(left, first.runId);
        for (const runId of [second.runId, third.runId, ended[0]!, atWork.runId]) {
          assert.include(left, runId);
        }
      }),
    ),
  );

  it.effect("never writes to a board a newer app saved, for an agent or a Discard", () =>
    atDesk(start, (desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        yield* agent.patch([{ op: "add_sticky", text: "x" }]);
        yield* desk.save((ydoc) => ydoc.getMap("whiteboard").set("formatVersion.2", true));
        assert.strictEqual((yield* desk.board()).version, 2);
        const refused = refusalOf(yield* agent.patch([{ op: "add_sticky", text: "y" }]));
        assert.strictEqual(refused.error, "unsupported_format");
        yield* agent.finish();
        const settled = yield* settle(desk, agent.runId, "discard");
        assert.isTrue(!settled.ok && settled.error === "unsupported_format");
        assert.isTrue((yield* settle(desk, agent.runId, "keep")).ok);
      }),
    ),
  );

  it.effect("counts an earlier version an agent brought back as its change", () =>
    atDesk(start, (desk) =>
      Effect.gen(function* () {
        yield* desk.save((ydoc) =>
          writeWhiteboardText(whiteboardItemText(ydoc, "a")!, "Later words"),
        );
        const later = yield* desk.board();
        const agent = yield* desk.startRun();
        yield* agent.read();
        const listed = yield* agent.ask({ operation: "history_list" });
        if (!listed.ok || listed.operation !== "history_list") throw new Error("not listed");
        const { checkpointId } = listed.data.checkpoints.at(-1)!;
        assert.isTrue((yield* agent.ask({ operation: "history_restore", checkpointId })).ok);
        assert.deepStrictEqual((yield* desk.board()).items, start.items);
        // What it brought back is no news to it.
        assert.isTrue((yield* agent.patch([{ op: "set_text", item: "a", text: "Mine" }], 1)).ok);
        yield* agent.finish();
        assert.isTrue((yield* settle(desk, agent.runId, "discard")).ok);
        assert.deepStrictEqual(yield* desk.board(), later);
      }),
    ),
  );

  it.effect("saves nothing of a run that died just before its change was saved", () =>
    atDesk(start, (desk) =>
      Effect.gen(function* () {
        yield* desk.save((ydoc) => moveWhiteboardItems(ydoc, ["a"], 5, 5));
        const before = yield* desk.board();
        const { runId, chatId, ask } = yield* desk.startRun();
        const listed = yield* ask({ operation: "history_list" });
        if (!listed.ok || listed.operation !== "history_list") throw new Error("not listed");
        const { checkpointId } = listed.data.checkpoints.at(-1)!;
        let hasDied = false;
        const docOps = makeTestDocumentOps(
          {
            ...desk.store,
            // The last thing read before a change is staged and saved.
            listBoardRunRecords: (...given) => {
              hasDied = true;
              return desk.store.listBoardRunRecords(...given);
            },
          },
          yield* StudioDirectories,
        );
        const isActive = () => !hasDied;
        const ctx = { scope: scopeA, chatId, runId, caller: "agent", isActive } as const;
        const { fileId } = desk;
        for (const request of [
          { operation: "history_restore", checkpointId },
          {
            operation: "patch",
            expectedBaseVersionNumber: yield* desk.version(),
            ops: [{ op: "replace_body", body: { boardOps: [{ op: "add_sticky", text: "x" }] } }],
          },
        ]) {
          hasDied = false;
          const answer = refusalOf(yield* docOps.execute(ctx, { fileId, ...request }));
          assert.strictEqual(answer.error, "storage_error");
          assert.isTrue(hasDied);
          assert.deepStrictEqual(yield* desk.board(), before);
        }
      }),
    ),
  );

  it.effect("brings back nothing over, or from, a version a newer app saved", () =>
    atDesk(start, (desk) =>
      Effect.gen(function* () {
        const mark = (isNewer: boolean) =>
          desk.save((ydoc) => {
            const meta = ydoc.getMap("whiteboard");
            if (isNewer) meta.set("formatVersion.2", true);
            else meta.delete("formatVersion.2");
          });
        const agent = yield* desk.startRun();
        const checkpoints = Effect.gen(function* () {
          const listed = yield* agent.ask({ operation: "history_list" });
          if (!listed.ok || listed.operation !== "history_list") throw new Error("not listed");
          return listed.data.checkpoints.map(({ checkpointId }) => checkpointId);
        });
        const restore = (checkpointId: string) =>
          agent.ask({ operation: "history_restore", checkpointId });
        yield* mark(true);
        const over = yield* restore((yield* checkpoints).at(-1)!);
        assert.strictEqual(refusalOf(over).error, "unsupported_format");
        assert.strictEqual((yield* desk.board()).version, 2);
        const newer = (yield* checkpoints)[0]!;
        yield* mark(false);
        yield* desk.save((ydoc) => moveWhiteboardItems(ydoc, ["a"], 5, 5));
        assert.strictEqual(refusalOf(yield* restore(newer)).error, "unsupported_format");
        assert.strictEqual((yield* desk.board()).version, 1);
      }),
    ),
  );
});

const drawnBy = (render: StudioBoardPreviewRenderer, frameId?: string) =>
  atDesk(
    boardOf(
      { id: "f", type: "frame", box: [0, 0, 400, 400], color: "white", text: "F" },
      sticky("a", "A"),
    ),
    (desk) =>
      Effect.gen(function* () {
        desk.docOps.registry.register(makeStudioBoardHandler({ previewRenderer: render }));
        const agent = yield* desk.startRun();
        return yield* agent.ask({
          operation: "preview",
          ...(frameId === undefined ? {} : { frameId }),
        });
      }),
  );

describe("seeing it", () => {
  it.effect("draws the board or one frame, smaller when it comes out too large", () =>
    Effect.gen(function* () {
      const asked: Array<Parameters<StudioBoardPreviewRenderer>[0]> = [];
      const answer = yield* drawnBy((request) => {
        asked.push(request);
        const pngBase64 = asked.length === 1 ? "A".repeat(5_000_000) : "cG5n";
        return Promise.resolve({ pngBase64, area: [0, 0, 400, 400] });
      }, "f");
      assert.deepStrictEqual(
        asked.map(({ frameId, longestSide }) => [frameId, longestSide]),
        [
          ["f", 1568],
          ["f", 1045],
        ],
      );
      if (!answer.ok || answer.operation !== "preview" || answer.data.kind !== "whiteboard")
        throw new Error("no preview");
      assert.isTrue(answer.data.visualAvailable);
      // Every harness gets the picture as a picture, not as text.
      const mcp = formatMcpToolCallResult(answer);
      assert.deepStrictEqual(mcp.content[1], {
        type: "image",
        data: "cG5n",
        mimeType: "image/png",
      });
      assert.notInclude(JSON.stringify(mcp.content[0]), "cG5n");
      const codex = formatCodexDynamicToolCallResponse(answer);
      assert.deepStrictEqual(codex.contentItems[1], {
        type: "inputImage",
        imageUrl: "data:image/png;base64,cG5n",
      });
      assert.strictEqual(
        refusalOf(yield* drawnBy(() => Promise.resolve(null), "a")).error,
        "not_found",
      );
      const failed = yield* drawnBy(() => Promise.reject(new Error("gone")));
      assert.include(JSON.stringify(failed), "could not be drawn");
    }),
  );

  it("lets the page that draws load its own files and nothing else", () => {
    const page = "file:///Applications/Zeke.app/out/renderer/board-preview.html";
    assert.isTrue(
      isBoardPreviewUrl("file:///Applications/Zeke.app/out/renderer/assets/a.js", page),
    );
    assert.isTrue(isBoardPreviewUrl("data:image/png;base64,AA==", page));
    for (const url of [
      "https://example.com/a.png",
      "file:///etc/passwd",
      "file:///Applications/Zeke.app/out/renderer/../../x",
      "file:///Applications/Zeke.app/out/renderer/..%2f..%2fx",
      "file:///Applications/Zeke.app/out/renderer/..%5c..%5cx",
      "file://server/Applications/Zeke.app/out/renderer/assets/a.js",
      "data:text/html,<script></script>",
      "data:image/svg+xml;base64,AA==",
      "data:image/png,x",
      "blob:null/1",
      "http://127.0.0.1/",
      "nonsense",
    ]) {
      assert.isFalse(isBoardPreviewUrl(url, page), url);
    }
    // Node and Chromium write some addresses differently.
    assert.isTrue(
      isBoardPreviewUrl(
        "file:///Apps/Zeke%20%5B1%5D/renderer/assets/a.js",
        "file:///Apps/Zeke%20[1]/renderer/board-preview.html",
      ),
    );
    const onWindows = "file:///C:/Zeke/renderer/board-preview.html";
    assert.isTrue(isBoardPreviewUrl("file:///c:/Zeke/renderer/assets/a.js", onWindows, "win32"));
    for (const url of ["file:///c:/Zeke/renderer/..%5cx", "file:///D:/Zeke/renderer/a.js"]) {
      assert.isFalse(isBoardPreviewUrl(url, onWindows, "win32"), url);
    }
    const inDevelopment = "http://localhost:5173/board-preview.html";
    assert.isTrue(isBoardPreviewUrl("http://localhost:5173/@vite/client", inDevelopment));
    for (const url of [
      "http://localhost:1337/",
      "ws://localhost:5173/",
      "https://localhost:5173/",
      "file:///etc/passwd",
    ]) {
      assert.isFalse(isBoardPreviewUrl(url, inDevelopment), url);
    }
  });
});

describe("every harness", () => {
  // What each harness itself lets through is in `StudioBoardPermissions.test.ts`.
  it.live("has its runs' document calls reach a whiteboard, in every permission mode", () =>
    Effect.gen(function* () {
      const checks: ReadonlyArray<
        readonly [
          provider: (typeof studioProviders)[number],
          permissionMode: (typeof studioPermissionModes)[number],
        ]
      > = [
        ...studioProviders.map((provider) => [provider, studioPermissionModes[0]] as const),
        ...studioPermissionModes
          .slice(1)
          .map((permissionMode) => [studioProviders[0], permissionMode] as const),
      ];
      const answers: Array<StudioDocumentOpResponse> = [];
      const adapters = studioProviders.map((provider): HarnessAdapter => ({
        ...makeFakeAdapter({ provider }),
        startRun: async (input) => {
          input.emitter.emitStarted();
          const ask = (request: Record<string, unknown>) => input.documentOps!.execute(request);
          const fileId = /Sort board ([\w-]+)/.exec(input.prompt)?.[1] ?? "";
          const work = async () => {
            answers.push(await ask({ operation: "read", fileId }));
            const body = { boardOps: [{ op: "add_sticky", text: "From an agent" }] };
            const ops = [{ op: "replace_body", body }];
            answers.push(
              await ask({ operation: "patch", fileId, expectedBaseVersionNumber: 1, ops }),
            );
            input.emitter.emitTerminal({ status: "completed" });
          };
          return { cancel: async () => {}, done: work() };
        },
      }));
      const harness = makeStudioHarness({ adapters: () => adapters });
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        for (const [provider, permissionMode] of checks) {
          const made = yield* studio.createDocument({ kind: "whiteboard", title: "Plan" });
          const chat = yield* studio.createChat({ title: "Chat" });
          assert.isTrue(made.ok && chat.ok);
          if (!made.ok || !chat.ok) return;
          const { fileId } = made.data.file;
          const target = makeBaseTarget(undefined, provider);
          const started = yield* studio.startRun({
            chatId: chat.data.chatId,
            clientRequestId: randomUUID(),
            prompt: `Sort board ${fileId}`,
            target: { ...target, options: { ...target.options, permissionMode } },
          });
          assert.isTrue(started.ok, `${provider} ${permissionMode}`);
          yield* waitForEffect(() =>
            studio
              .listBoardRuns({ fileId })
              .pipe(Effect.map((runs) => runs.ok && runs.data[0]?.isActive === false)),
          );
          const runs = yield* studio.listBoardRuns({ fileId });
          assert.isTrue(runs.ok && runs.data[0]?.provider === provider);
        }
      }).pipe(Effect.provide(harness.layer));
      assert.deepStrictEqual(
        answers.map((answer) => answer.ok),
        checks.flatMap(() => [true, true]),
      );
    }),
  );

  it("is offered the same document tools, docs and whiteboards among them", () => {
    const names = studioDocumentToolSchemas.map(({ name }) => name);
    const documentOps = {
      create: refuse,
      read: refuse,
      patch: refuse,
      export: refuse,
      historyList: refuse,
      historyRestore: refuse,
      execute: refuse,
    };
    assert.deepStrictEqual(getStudioDocumentToolSchemas(), studioDocumentToolSchemas);
    assert.deepStrictEqual(
      buildCodexDynamicTools({ documentOps }).map(({ name, inputSchema }) => [name, inputSchema]),
      studioDocumentToolSchemas.map(({ name, inputSchema }) => [name, inputSchema]),
    );
    assert.strictEqual(names.length, 8);
    const kinds = studioDocumentToolSchemas.flatMap(({ inputSchema }) =>
      JSON.stringify(inputSchema).includes('"enum":["slides","sheets","doc","whiteboard"]')
        ? [1]
        : [],
    );
    assert.strictEqual(kinds.length, 2);
  });
});
