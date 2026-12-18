import { assert, describe, it } from "@effect/vitest";
import { writeWorkbookToYDoc } from "@zeke/doc-format/workbookEditing";
import { docSendDelayMillis } from "@zeke/doc-sync";
import {
  type StudioSheetPatchOp,
  type StudioSheetsWorkbook,
  studioSheetsSchemaVersion,
} from "@zeke/shared/studioSheets";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { afterEach } from "vitest";
import * as Y from "yjs";
import { DocSync } from "../src/main/docs/DocSync.ts";
import { WorkbookCalc } from "../src/main/docs/WorkbookCalc.ts";
import { makeSpaceWorkbook, type SpaceWorkbook } from "../src/renderer/lib/spaceWorkbook.ts";
import {
  buildCellPatchesUndoEntry,
  buildPasteCellsMap,
  buildStyleOrFormatUndoEntry,
  mergeCellStyle,
  singleCellSelection,
} from "../src/renderer/lib/studioSheetsGridModel.ts";
import { ada as adaUser, grace as graceUser, settle } from "./accountsFakes.ts";
import { removeCacheFolders } from "./cacheFakes.ts";
import { adaWorld, openAsAda, run, type Setup, waitForState } from "./docSyncFakes.ts";
import { waitUntil } from "./liveFakes.ts";

/**
 * Two people editing one Space workbook at once (#438): Ada on this
 * computer, through main's real `DocSync` and the window's copy, and Grace
 * on another, a second client of the same fake room. Each edit is the one
 * the grid's Space session writes (`useSpaceSheetsSession.ts`: the grid
 * model's operations, written by `spaceWorkbook.ts`). Once synced, both
 * read the same inputs, and IronCalc (`WorkbookCalc`, the real worker)
 * works out the same values from each.
 */

afterEach(removeCacheFolders);

const seed: StudioSheetsWorkbook = {
  schemaVersion: studioSheetsSchemaVersion,
  sheets: [
    { sheetId: "s-model", name: "Model", index: 0, cells: {} },
    { sheetId: "s-rates", name: "Rates", index: 1, cells: { A1: { input: "2" } } },
  ],
  charts: [],
};

/** A workbook doc of Ada's, which Grace may edit, holding `seed` in the room. */
const workbookDoc = (setup: Setup) => {
  const doc = setup.routes.addDoc(setup.engine, adaUser, "FY27");
  doc.access.set(graceUser.id, "edit");
  setup.room.edit(doc.id, (ydoc) => writeWorkbookToYDoc(ydoc, seed));
  return doc;
};

const remote = "remote";

/**
 * Ada's window: one copy fed from main's events (`useDocSession`'s part),
 * whose own edits wait in `outbox` until `send` hands them to main.
 */
const adaWindow = () => {
  const ydoc = new Y.Doc();
  const outbox: Array<Uint8Array> = [];
  ydoc.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== remote) outbox.push(update);
  });
  return {
    ydoc,
    workbook: makeSpaceWorkbook(ydoc),
    take: (update: Uint8Array) => Y.applyUpdate(ydoc, update, remote),
    send: (sessionId: string) =>
      Effect.gen(function* () {
        const docSync = yield* DocSync;
        for (const update of outbox.splice(0)) {
          yield* docSync.applyLocalUpdate(sessionId, update);
        }
        yield* settle;
        yield* TestClock.adjust(docSendDelayMillis);
        yield* settle;
      }),
  };
};

/** Writes `ops` as the grid's Space session does; fails the test if refused. */
const write = (workbook: SpaceWorkbook, ops: ReadonlyArray<StudioSheetPatchOp>) => {
  const result = workbook.apply(ops);
  if (!result.ok) throw new Error(result.message);
};

const sheetOf = (workbook: SpaceWorkbook, name: string) => {
  const sheet = workbook.inputs().sheets.find((each) => each.name === name);
  if (sheet === undefined) throw new Error(`No sheet ${name}`);
  return sheet;
};

/** Types `input` in `ref` of `sheet`, as committing a cell edit does. */
const typeIn = (workbook: SpaceWorkbook, sheet: string, ref: string, input: string) =>
  write(
    workbook,
    buildCellPatchesUndoEntry(sheetOf(workbook, sheet), `Edit ${ref}`, { [ref]: { input } })
      .redoOps,
  );

/** Pastes `rows` (TSV cells) with its top left at `row`, `col`, as the grid's paste does. */
const paste = (
  workbook: SpaceWorkbook,
  sheet: string,
  at: { readonly row: number; readonly col: number },
  rows: ReadonlyArray<ReadonlyArray<string>>,
) =>
  write(
    workbook,
    buildCellPatchesUndoEntry(
      sheetOf(workbook, sheet),
      "Paste cells",
      buildPasteCellsMap(at, rows).cells,
    ).redoOps,
  );

/** What both people should see of a workbook: every cell's input, format, style and results. */
const seen = (workbook: StudioSheetsWorkbook) =>
  workbook.sheets.map((sheet) => ({
    sheetId: sheet.sheetId,
    name: sheet.name,
    cells: Object.fromEntries(
      Object.entries(sheet.cells)
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([ref, cell]) => [
          ref,
          {
            input: cell.input,
            style: cell.style ?? null,
            value: cell.value ?? null,
            formatted: cell.formatted ?? null,
            error: cell.error ?? null,
          },
        ]),
    ),
  }));

const calculated = (workbook: SpaceWorkbook) =>
  Effect.gen(function* () {
    const answer = yield* (yield* WorkbookCalc).calculate(workbook.inputs());
    if (answer.status !== "done") throw new Error(answer.message);
    return answer.value;
  });

/**
 * Ada's window and Grace's client both open on the workbook, synced; runs
 * `use`, then checks both read the same inputs and calculate the same
 * values, and answers both calculated workbooks for its own checks.
 */
interface People {
  readonly ada: ReturnType<typeof adaWindow>;
  readonly grace: {
    readonly workbook: SpaceWorkbook;
    readonly peer: ReturnType<Setup["room"]["peer"]>;
  };
  readonly setup: Setup;
  readonly docId: string;
  readonly sessionId: string;
  /** Waits until both copies hold everything the room holds. */
  readonly synced: Effect.Effect<void>;
}

const twoPeople = (use: (people: People) => Effect.Effect<void, never, DocSync | WorkbookCalc>) =>
  Effect.gen(function* () {
    const setup = adaWorld();
    const doc = workbookDoc(setup);
    const adaCopy = adaWindow();
    yield* run(
      setup,
      (events) =>
        Effect.gen(function* () {
          const { sessionId } = yield* openAsAda(setup, doc);
          yield* waitForState(events, "synced", (state) => state.synced && state.status === "live");
          const peer = setup.room.peer(doc.id, graceUser.id);
          const graceClient = { workbook: makeSpaceWorkbook(peer.ydoc), peer };
          const room = setup.room.ydocOf(doc.id);
          const synced = waitUntil(
            "both copies the room's",
            () => sameState(adaCopy.ydoc, room) && sameState(peer.ydoc, room),
          );
          yield* waitUntil(
            "Ada's copy holds the workbook",
            () => adaCopy.workbook.inputs().sheets.length === 2,
          );
          yield* use({ ada: adaCopy, grace: graceClient, setup, docId: doc.id, sessionId, synced });
          yield* synced;
          const fromAda = yield* calculated(adaCopy.workbook);
          const fromGrace = yield* calculated(graceClient.workbook);
          assert.deepStrictEqual(seen(fromAda), seen(fromGrace));
          assert.deepStrictEqual(adaCopy.workbook.inputs(), graceClient.workbook.inputs());
        }).pipe(Effect.provide(WorkbookCalc.layer())),
      {
        onEvent: (event) =>
          Effect.sync(() => {
            if (event.kind === "snapshot" || event.kind === "update") adaCopy.take(event.update);
          }),
      },
    );
  });

/** Whether two copies hold the same edits, deletions included (an undo may only delete). */
const sameState = (a: Y.Doc, b: Y.Doc) => Y.equalSnapshots(Y.snapshot(a), Y.snapshot(b));

/** The cell `ref` of sheet `name` in a calculated workbook. */
const cellIn = (workbook: StudioSheetsWorkbook, name: string, ref: string) =>
  workbook.sheets.find((sheet) => sheet.name === name)?.cells[ref];

describe("Two people in one Space workbook", () => {
  it.effect(
    "overlapping pastes merge cell by cell, the same for both, inputs and results",
    () =>
      twoPeople(({ ada, grace, sessionId, synced }) =>
        Effect.gen(function* () {
          // Grace pastes while her edits have not reached the room; Ada pastes over part of it.
          grace.peer.disconnect();
          paste(grace.workbook, "Model", { row: 2, col: 2 }, [
            ["10", "20"],
            ["30", "40"],
          ]);
          paste(ada.workbook, "Model", { row: 1, col: 1 }, [
            ["1", "2"],
            ["3", "4"],
          ]);
          typeIn(ada.workbook, "Model", "E1", "=SUM(A1:C3)");
          yield* ada.send(sessionId);
          grace.peer.connect();
          yield* synced;
          const model = sheetOf(ada.workbook, "Model");
          // Each cell only one of them pasted keeps theirs; B2, pasted by both, is one of the two.
          assert.strictEqual(model.cells["A1"]?.input, "1");
          assert.strictEqual(model.cells["C3"]?.input, "40");
          assert.include(["4", "10"], model.cells["B2"]?.input);
          const values = yield* calculated(ada.workbook);
          const overlap = Number(model.cells["B2"]?.input);
          assert.strictEqual(
            cellIn(values, "Model", "E1")?.value,
            1 + 2 + 3 + overlap + 20 + 30 + 40,
          );
        }),
      ),
    30_000,
  );

  it.effect(
    "one formats a cell while the other types in it: both keep their edit",
    () =>
      twoPeople(({ ada, grace, sessionId, synced }) =>
        Effect.gen(function* () {
          grace.peer.disconnect();
          typeIn(grace.workbook, "Model", "B1", "42");
          const model = sheetOf(ada.workbook, "Model");
          const bold = buildStyleOrFormatUndoEntry(
            model,
            singleCellSelection(1, 2),
            "Toggle bold",
            (cell) => ({ style: mergeCellStyle(cell?.style, { bold: true }) }),
          );
          if (bold === null) throw new Error("No bold edit");
          write(ada.workbook, bold.redoOps);
          typeIn(ada.workbook, "Model", "C1", "=B1*2");
          yield* ada.send(sessionId);
          grace.peer.connect();
          yield* synced;
          const cell = sheetOf(grace.workbook, "Model").cells["B1"];
          assert.strictEqual(cell?.input, "42");
          assert.strictEqual(cell?.style?.bold, true);
          const values = yield* calculated(grace.workbook);
          assert.strictEqual(cellIn(values, "Model", "C1")?.value, 84);
        }),
      ),
    30_000,
  );

  it.effect(
    "a formula naming another sheet follows a rename made at the same moment",
    () =>
      twoPeople(({ ada, grace, sessionId, synced }) =>
        Effect.gen(function* () {
          grace.peer.disconnect();
          write(grace.workbook, [{ op: "rename_sheet", sheetId: "s-rates", name: "FX rates" }]);
          typeIn(ada.workbook, "Model", "A1", "=Rates!A1*10");
          yield* ada.send(sessionId);
          grace.peer.connect();
          yield* synced;
          for (const person of [ada.workbook, grace.workbook]) {
            assert.strictEqual(sheetOf(person, "Model").cells["A1"]?.input, "='FX rates'!A1*10");
          }
          const values = yield* calculated(ada.workbook);
          assert.strictEqual(cellIn(values, "Model", "A1")?.value, 20);
        }),
      ),
    30_000,
  );

  it.effect(
    "edits made offline go on reconnect and merge with the other person's",
    () =>
      twoPeople(({ ada, grace, setup, docId, sessionId, synced }) =>
        Effect.gen(function* () {
          setup.room.hang = true;
          setup.room.closeAll(docId, 1006);
          yield* settle;
          typeIn(ada.workbook, "Model", "A2", "5");
          typeIn(ada.workbook, "Model", "A4", "=A2+A3");
          yield* ada.send(sessionId);
          typeIn(grace.workbook, "Model", "A3", "7");
          // Nothing of Ada's reached the room while offline.
          assert.isUndefined(sheetOf(grace.workbook, "Model").cells["A2"]);
          setup.room.hang = false;
          yield* TestClock.adjust("16 seconds");
          yield* settle;
          yield* TestClock.adjust("5 seconds");
          yield* synced;
          const values = yield* calculated(grace.workbook);
          assert.strictEqual(cellIn(values, "Model", "A4")?.value, 12);
        }),
      ),
    30_000,
  );

  it.effect(
    "undo takes back only one's own edit, never the other person's",
    () =>
      twoPeople(({ ada, grace, sessionId, synced }) =>
        Effect.gen(function* () {
          typeIn(ada.workbook, "Model", "A1", "1");
          yield* ada.send(sessionId);
          yield* synced;
          typeIn(grace.workbook, "Model", "B1", "2");
          yield* synced;
          typeIn(ada.workbook, "Model", "A1", "3");
          yield* ada.send(sessionId);
          yield* synced;
          // Ada's undo: her A1 goes back to 1; Grace's B1 stays.
          assert.isTrue(ada.workbook.undo());
          yield* ada.send(sessionId);
          yield* synced;
          assert.strictEqual(sheetOf(grace.workbook, "Model").cells["A1"]?.input, "1");
          assert.strictEqual(sheetOf(grace.workbook, "Model").cells["B1"]?.input, "2");
          // Again: her first edit goes too, and there is nothing more of hers.
          assert.isTrue(ada.workbook.undo());
          assert.isFalse(ada.workbook.canUndo());
          assert.isTrue(ada.workbook.canRedo());
          yield* ada.send(sessionId);
          yield* synced;
          assert.isUndefined(sheetOf(grace.workbook, "Model").cells["A1"]);
          assert.strictEqual(sheetOf(grace.workbook, "Model").cells["B1"]?.input, "2");
          // Grace's own undo is hers alone.
          assert.isTrue(grace.workbook.undo());
          yield* synced;
          assert.isUndefined(sheetOf(ada.workbook, "Model").cells["B1"]);
          assert.isFalse(grace.workbook.canUndo());
        }),
      ),
    30_000,
  );
});
