import { assert, describe, it } from "@effect/vitest";
import {
  applyWorkbookCommentAnchorToYDoc,
  workbookFromYjsUpdate,
} from "@zeke/doc-format/workbookEditing";
import {
  extractSheetsWorkbookFromEnvelope,
  type StudioSheetsWorkbook,
  type StudioSheetChartBinding,
} from "@zeke/shared";
import { Effect, Layer } from "effect";
import fs from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import * as Y from "yjs";
import { ServerApi } from "../src/main/ServerApi.ts";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { StudioStoreIOError } from "../src/main/studio/store/studioStoreErrors.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import {
  makeStudioPrivateCopier,
  StudioPrivateCopy,
  studioPrivateCopyMaxStateBytes,
} from "../src/main/studio/studioPrivateCopy.ts";
import { makeStudioPrivateCopyIpcHandlers } from "../src/main/studio/studioPrivateCopyIpcHandlers.ts";
import { buildStudioPublishSeed } from "../src/main/studio/studioPublishSeeds.ts";
import type { StudioPrivateCopyRequest } from "../src/studioPrivateCopyIpc.ts";
import { cleanupTempDirs } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA, scopeB } from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

/**
 * Taking a private copy of a Space workbook into Studio from the main
 * process: a Studio workbook published (the exact Yjs update a Space gets)
 * and copied back through the real Studio document ops, library promotion,
 * SQLite store and disk; and that a copy that fails leaves nothing behind.
 */

const spaceDocId = "6f1c2b8e-1d4a-4e7b-9c3a-2b5d8e9f0a11";

const original: StudioSheetsWorkbook = {
  schemaVersion: 1,
  sheets: [
    {
      sheetId: "sheet-summary",
      name: "Summary",
      index: 0,
      frozenRows: 1,
      columnWidths: { A: 180, B: 120 },
      rowHeights: { "1": 32 },
      cells: {
        A1: { input: "Line", style: { bold: true, bgColor: "#EEF2FF" } },
        B1: { input: "Amount", style: { bold: true, align: "right" } },
        A2: { input: "Total" },
        B2: { input: "=SUM(Data!B2:B4)", numberFormat: "$#,##0.00" },
        A3: { input: "Largest share" },
        B3: { input: "=MAX(Data!B2:B4)/B2", numberFormat: "0.0%" },
        A4: { input: "Doubled" },
        B4: { input: "=Revenue*2", style: { italic: true, textColor: "#B91C1C" } },
      },
    },
    {
      sheetId: "sheet-data",
      name: "Data",
      index: 1,
      columnWidths: { A: 140 },
      cells: {
        A1: { input: "Region" },
        B1: { input: "Revenue" },
        A2: { input: "North" },
        B2: { input: "1200.5", numberFormat: "$#,##0.00" },
        A3: { input: "South" },
        B3: { input: "830" },
        A4: { input: "West" },
        B4: { input: "415.25" },
      },
    },
  ],
  namedRanges: [{ name: "Revenue", formula: "Data!$B$2" }],
  charts: [
    {
      id: "revenue-chart",
      sheetId: "sheet-data",
      kind: "column",
      title: "Revenue by region",
      categoriesRange: "A2:A4",
      seriesRanges: [{ id: "revenue", name: "Revenue", range: "B2:B4", color: "#2563EB" }],
      showDataLabels: true,
    },
  ],
};

/** Every regular file under `root`, relative to it: what a failed copy must not add to. */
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

const createStudioWorkbook = (title: string, workbook: StudioSheetsWorkbook) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const created = yield* studio.createDocument({
      kind: "sheets",
      title,
      initialBody: { workbook },
    });
    if (!created.ok) return yield* Effect.die(new Error(created.message));
    const read = yield* studio.readDocument({ fileId: created.data.file.fileId });
    if (!read.ok) return yield* Effect.die(new Error(read.message));
    const evaluated = extractSheetsWorkbookFromEnvelope(read.data.document);
    if (evaluated === null) return yield* Effect.die(new Error("not a workbook"));
    return { fileId: created.data.file.fileId, envelope: read.data.document, evaluated };
  });

/** The Yjs update publishing `envelope` sends, as a Space's room is seeded with it. */
const publishedState = (envelope: Parameters<typeof buildStudioPublishSeed>[0]) => {
  const seed = buildStudioPublishSeed(envelope);
  if (!seed.ok) throw new Error(seed.reason);
  return seed.update;
};

/**
 * `update` with what a Space keeps beside a workbook that a copy must never
 * hold: comment anchors on a cell and a range, as the room writes them.
 */
const withSpaceExtras = (update: Uint8Array) => {
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, update);
  const sheetId = workbookFromYjsUpdate(update).sheets[0]!.sheetId;
  for (const [anchor, commentId] of [
    [{ sheetId, start: "B2" }, "MARKER-SPACE-COMMENT-cell"],
    [{ sheetId, start: "B4", end: "A1" }, "MARKER-SPACE-COMMENT-range"],
  ] as const) {
    if (applyWorkbookCommentAnchorToYDoc(ydoc, anchor, commentId) === null) {
      throw new Error("The anchor was refused.");
    }
  }
  ydoc.getMap("comments").set("thread-1", "MARKER-SPACE-COMMENT");
  ydoc.getArray("versions").push(["MARKER-SPACE-HISTORY"]);
  const out = Y.encodeStateAsUpdate(ydoc);
  ydoc.destroy();
  return out;
};

const takeRequest = (
  state: Uint8Array,
  overrides?: Partial<StudioPrivateCopyRequest>,
): StudioPrivateCopyRequest => ({
  expectedScope: scopeA,
  docId: spaceDocId,
  docKind: "sheets",
  title: "Q4 forecast",
  spaceId: "space-finance",
  spaceName: "Finance",
  state,
  ...overrides,
});

const makeCopier = Effect.gen(function* () {
  const studio = yield* Studio;
  const store = yield* StudioStore;
  return makeStudioPrivateCopier({
    studio,
    store,
    now: () => new Date("2026-12-18T12:00:00.000Z"),
  });
});

const bindingOf = (chart: StudioSheetChartBinding) => {
  const { spec: _spec, ...binding } = chart;
  return binding;
};

describe("Taking a private copy of a Space workbook into Studio", () => {
  it.effect(
    "publish then copy back: inputs, formats, names, charts and values match; no Space extras",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const copier = yield* makeCopier;

          const source = yield* createStudioWorkbook("Q4 forecast", original);
          // Studio's engine worked the values out.
          const summary = source.evaluated.sheets[0]!.cells;
          assert.strictEqual(summary["B2"]?.value, 2445.75);
          assert.strictEqual(summary["B4"]?.value, 2401);

          // What the Space gets: inputs only, never a calculated value.
          const published = publishedState(source.envelope);
          const inSpace = workbookFromYjsUpdate(published);
          assert.isUndefined(inSpace.sheets[0]?.cells["B2"]?.value);
          assert.isUndefined(inSpace.ironCalcSnapshotBase64);
          assert.notInclude(Buffer.from(published).toString("latin1"), source.fileId);

          const answer = yield* copier.take(takeRequest(withSpaceExtras(published)));
          assert.strictEqual(answer.status, "saved");
          if (answer.status !== "saved") return;
          assert.notStrictEqual(answer.fileId, source.fileId);
          assert.strictEqual(answer.displayName, "Q4-forecast-copy-2.sheets.json");

          const read = yield* studio.readDocument({ fileId: answer.fileId, expectedScope: scopeA });
          assert.isTrue(read.ok);
          if (!read.ok) return;
          assert.strictEqual(read.data.document.kind, "sheets");
          assert.strictEqual(read.data.document.title, "Q4 forecast");
          const copy = extractSheetsWorkbookFromEnvelope(read.data.document);
          assert.isNotNull(copy);
          if (copy === null) return;

          // Sheets, inputs, formulas, formats, sizes and calculated values.
          assert.deepStrictEqual(
            copy.sheets.map((sheet) => [sheet.sheetId, sheet.name, sheet.index]),
            source.evaluated.sheets.map((sheet) => [sheet.sheetId, sheet.name, sheet.index]),
          );
          for (const [index, sheet] of source.evaluated.sheets.entries()) {
            const copied = copy.sheets[index]!;
            assert.deepStrictEqual(copied.columnWidths, sheet.columnWidths);
            assert.deepStrictEqual(copied.rowHeights, sheet.rowHeights);
            assert.strictEqual(copied.frozenRows, sheet.frozenRows);
            assert.deepStrictEqual(
              Object.keys(copied.cells).toSorted(),
              Object.keys(sheet.cells).toSorted(),
            );
            for (const [ref, cell] of Object.entries(sheet.cells)) {
              const copiedCell = copied.cells[ref];
              assert.strictEqual(copiedCell?.input, cell.input, `${sheet.name}!${ref} input`);
              assert.strictEqual(
                copiedCell?.numberFormat,
                cell.numberFormat,
                `${sheet.name}!${ref} format`,
              );
              assert.deepStrictEqual(copiedCell?.style, cell.style, `${sheet.name}!${ref} style`);
              assert.deepStrictEqual(copiedCell?.value, cell.value, `${sheet.name}!${ref} value`);
              assert.strictEqual(
                copiedCell?.formatted,
                cell.formatted,
                `${sheet.name}!${ref} text`,
              );
            }
          }
          assert.deepStrictEqual(copy.namedRanges, source.evaluated.namedRanges);
          assert.deepStrictEqual(
            copy.charts.map(bindingOf),
            source.evaluated.charts.map(bindingOf),
          );

          // Nothing of the Space's comments or history, anywhere on disk.
          for (const file of filesUnder(harness.studioRoot)) {
            const text = fs.readFileSync(path.join(harness.studioRoot, file), "latin1");
            assert.notInclude(text, "MARKER-SPACE-COMMENT", file);
            assert.notInclude(text, "MARKER-SPACE-HISTORY", file);
          }
          const versions = yield* store.listLibraryFileVersions(scopeA, answer.fileId);
          assert.strictEqual(versions.length, 1);

          // An ordinary library file, with where it came from on this computer.
          const listed = yield* store.listLibraryFiles(scopeA);
          assert.isTrue(listed.some((file) => file.fileId === answer.fileId));
          assert.deepStrictEqual(yield* copier.copiedFrom(answer.fileId, scopeA), {
            docId: spaceDocId,
            spaceId: "space-finance",
            spaceName: "Finance",
            title: "Q4 forecast",
            copiedAt: "2026-12-18T12:00:00.000Z",
          });
          assert.isNull(yield* copier.copiedFrom(source.fileId, scopeA));

          // Studio's document ops, which chats and agents use, read and change it.
          const patched = yield* studio.patchDocument({
            fileId: answer.fileId,
            expectedBaseVersionId: read.data.version.versionId,
            ops: [
              {
                op: "replace_body",
                body: {
                  sheetOps: [
                    { op: "set_cells", sheetId: "sheet-data", cells: { B3: { input: "1000" } } },
                  ],
                },
              },
            ],
          });
          assert.isTrue(patched.ok, patched.ok ? "" : patched.message);
          const after = yield* studio.readDocument({
            fileId: answer.fileId,
            expectedScope: scopeA,
          });
          assert.isTrue(after.ok);
          if (!after.ok) return;
          const recalculated = extractSheetsWorkbookFromEnvelope(after.data.document);
          assert.strictEqual(recalculated?.sheets[0]?.cells["B2"]?.value, 2615.75);
          // The Studio original is untouched.
          const sourceAfter = yield* studio.readDocument({ fileId: source.fileId });
          assert.isTrue(sourceAfter.ok);
          if (!sourceAfter.ok) return;
          assert.strictEqual(
            extractSheetsWorkbookFromEnvelope(sourceAfter.data.document)?.sheets[0]?.cells["B2"]
              ?.value,
            2445.75,
          );
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("names a second copy apart from the first", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const copier = yield* makeCopier;
        const state = publishedState((yield* createStudioWorkbook("Source", original)).envelope);
        const first = yield* copier.take(takeRequest(state, { title: '  Plan: "A/B"  ' }));
        const second = yield* copier.take(takeRequest(state, { title: '  Plan: "A/B"  ' }));
        assert.strictEqual(
          first.status === "saved" ? first.displayName : "",
          "Plan-A-B.sheets.json",
        );
        assert.strictEqual(
          second.status === "saved" ? second.displayName : "",
          "Plan-A-B-copy-2.sheets.json",
        );
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("never takes the name of an older file in a library of over a thousand", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const store = yield* StudioStore;
        const copier = yield* makeCopier;
        const file = (relativePath: string, at: string) =>
          store.upsertLibraryFile(scopeA, {
            sourceChatId: null,
            origin: "generated",
            relativePath,
            storagePath: `library/${relativePath}`,
            displayName: relativePath,
            mimeType: "application/json",
            sizeBytes: 2,
            at,
          });
        // The oldest files have the names a copy of "Plan" would take, in another case.
        yield* file("PLAN.sheets.json", "2020-01-01T00:00:00.000Z");
        yield* file("plan-COPY-2.SHEETS.JSON", "2020-01-02T00:00:00.000Z");
        for (let n = 0; n < 1_100; n += 1) {
          yield* file(`Other-${n}.sheets.json`, "2026-12-18T00:00:00.000Z");
        }
        const state = publishedState((yield* createStudioWorkbook("Source", original)).envelope);
        const copy = yield* copier.take(takeRequest(state, { title: "Plan" }));
        assert.strictEqual(
          copy.status === "saved" ? copy.displayName : "",
          "Plan-copy-3.sheets.json",
        );
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("refuses what is not a workbook it can read, before Studio is touched", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const store = yield* StudioStore;
        const copier = yield* makeCopier;
        const before = filesUnder(harness.studioRoot);
        const empty = Y.encodeStateAsUpdate(new Y.Doc());
        const workbookState = publishedState(
          (yield* createStudioWorkbook("Source", original)).envelope,
        );
        const afterSource = filesUnder(harness.studioRoot);
        assert.isAbove(afterSource.length, before.length);
        const filesBefore = (yield* store.listLibraryFiles(scopeA)).length;

        const refused = [
          yield* copier.take(takeRequest(new Uint8Array([1, 2, 3, 250, 251, 252, 253]))),
          yield* copier.take(takeRequest(empty)),
          // Decks are not copied yet; a workbook's state holds no prose doc.
          yield* copier.take(takeRequest(workbookState, { docKind: "slides" })),
          yield* copier.take(takeRequest(workbookState, { docKind: "doc" })),
          yield* copier.take(takeRequest(new Uint8Array(studioPrivateCopyMaxStateBytes + 1))),
        ];
        for (const answer of refused) {
          assert.strictEqual(answer.status, "failed");
          if (answer.status !== "failed") continue;
          assert.strictEqual(answer.reason, "not-copyable");
        }
        assert.strictEqual(
          refused[0]?.status === "failed" ? refused[0].message : "",
          "This sheet can't be copied into Studio.",
        );
        assert.strictEqual((yield* store.listLibraryFiles(scopeA)).length, filesBefore);
        assert.deepStrictEqual(filesUnder(harness.studioRoot), afterSource);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("a save that fails in the library promotion leaves no file, row or staged copy", () =>
    Effect.gen(function* () {
      let failCommits = false;
      const harness = makeStudioHarness({
        wrapStore: (real) => ({
          commitLibraryFileWithVersion: (scope, input) =>
            failCommits
              ? Effect.fail(
                  new StudioStoreIOError({
                    dbPath: "studio.sqlite",
                    operation: "commit_library_file",
                    code: "SQLITE_FULL",
                  }),
                )
              : real.commitLibraryFileWithVersion(scope, input),
        }),
      });
      yield* Effect.gen(function* () {
        const store = yield* StudioStore;
        const copier = yield* makeCopier;
        const state = publishedState((yield* createStudioWorkbook("Source", original)).envelope);
        const filesBefore = yield* store.listLibraryFiles(scopeA);
        const diskBefore = filesUnder(harness.studioRoot);

        failCommits = true;
        const answer = yield* copier.take(takeRequest(state));
        assert.deepStrictEqual(answer, {
          status: "failed",
          reason: "failed",
          message:
            "The private copy couldn't be saved. Nothing was added to Studio. Try again in a moment.",
        });
        assert.deepStrictEqual(yield* store.listLibraryFiles(scopeA), filesBefore);
        assert.deepStrictEqual(filesUnder(harness.studioRoot), diskBefore);

        // Try again once the disk is fine: one copy, no leftovers from the first try.
        failCommits = false;
        const retried = yield* copier.take(takeRequest(state));
        assert.strictEqual(retried.status, "saved");
        assert.strictEqual((yield* store.listLibraryFiles(scopeA)).length, filesBefore.length + 1);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("only saves into the Studio of the workbook's own workspace", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const store = yield* StudioStore;
        const copier = yield* makeCopier;
        const state = publishedState((yield* createStudioWorkbook("Source", original)).envelope);
        const filesBefore = (yield* store.listLibraryFiles(scopeA)).length;
        const answer = yield* copier.take(takeRequest(state, { expectedScope: scopeB }));
        assert.strictEqual(answer.status, "failed");
        if (answer.status !== "failed") return;
        assert.strictEqual(answer.reason, "studio-unavailable");
        assert.strictEqual((yield* store.listLibraryFiles(scopeA)).length, filesBefore);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("the window's calls are checked before anything runs", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const store = yield* StudioStore;
        const handlers = yield* makeStudioPrivateCopyIpcHandlers;
        const take = handlers["studio:take-private-copy"];
        const state = publishedState((yield* createStudioWorkbook("Source", original)).envelope);
        const filesBefore = (yield* store.listLibraryFiles(scopeA)).length;

        for (const input of [
          null,
          { ...takeRequest(state), state: Array.from(state) },
          { ...takeRequest(state), docId: "../../etc" },
          { ...takeRequest(state), docKind: "pdf" },
          { ...takeRequest(state), expectedScope: undefined },
        ]) {
          const answer = yield* take(input);
          assert.strictEqual(answer.status, "failed");
        }
        assert.strictEqual((yield* store.listLibraryFiles(scopeA)).length, filesBefore);

        const saved = yield* take(takeRequest(state));
        assert.strictEqual(saved.status, "saved");
        if (saved.status !== "saved") return;
        const from = yield* handlers["studio:get-copied-from"]({
          fileId: saved.fileId,
          expectedScope: scopeA,
        });
        assert.strictEqual(from?.spaceName, "Finance");
        assert.isNull(yield* handlers["studio:get-copied-from"]({ fileId: "../x" }));
      }).pipe(
        Effect.provide(
          StudioPrivateCopy.layer.pipe(
            Layer.provideMerge(harness.layer),
            // A workbook names no image: the server is never asked.
            Layer.provide(
              ServerApi.layer({
                serverAddress: "https://zeke.test",
                scheme: "zeke-test",
                fetch: () => Promise.reject(new Error("no server in this test")),
              }),
            ),
          ),
        ),
      );
    }),
  );
});
