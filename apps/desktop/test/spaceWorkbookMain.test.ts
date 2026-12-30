import { assert, describe, it } from "@effect/vitest";
import { workbookFromYjsUpdate } from "@zeke/doc-format/workbookEditing";
import {
  type StudioSheetPatchOp,
  type StudioSheetsWorkbook,
  studioMaxLongFormulaTotalLength,
  studioMaxSheetFormulaLength,
  studioSheetsSchemaVersion,
} from "@zeke/shared/studioSheets";
import { Effect } from "effect";
import { afterEach } from "vitest";
import * as Y from "yjs";
import { newDocTitle, newSheetTitle, newSpaceDocRequest } from "../src/main/docs/newSpaceDocs.ts";
import { validateWorkbookCalcInput, WorkbookCalc } from "../src/main/docs/WorkbookCalc.ts";
import { workbookNotCalculated } from "../src/workbookIpc.ts";
import { ServerApi } from "../src/main/ServerApi.ts";
import { withDocKindsOnDocRoutes } from "../src/main/serverApi/docKindsRoutes.ts";
import { makeSpaceWorkbook, withCalculatedValues } from "../src/renderer/lib/spaceWorkbook.ts";
import { scheme } from "./accountsFakes.ts";
import { removeCacheFolders } from "./cacheFakes.ts";
import { adaWorld, openAsAda, run, waitForState } from "./docSyncFakes.ts";

/**
 * The main process's side of Space workbooks (#438): this build asks the
 * server for `doc`, `slides` and `sheets` on every route that lists, searches or
 * opens docs (older builds and the phone name no kinds and never see a
 * workbook); a new sheet in a Space starts as "Untitled sheet" with one
 * sheet; IronCalc's calculation refuses what is not a workbook. And the
 * window's workbook model: sheets added or deleted stay out of undo.
 */

afterEach(removeCacheFolders);

const workspaceId = "w-engine";
const docId = "40000000-0000-4000-8000-000000000001";
const spaceId = "60000000-0000-4000-8000-000000000001";

/** Every request's path and query, answered 503: only what was asked for matters here. */
const recordingServer = () => {
  const asked: Array<URL> = [];
  const layer = ServerApi.layer({
    serverAddress: "https://zeke.test",
    scheme,
    fetch: (input) => {
      asked.push(new URL(input instanceof Request ? input.url : String(input)));
      return Promise.resolve(new Response("", { status: 503 }));
    },
  });
  return { asked, layer };
};

const kindsOf = (url: URL) => url.searchParams.getAll("kinds");

describe("This build asks for every kind it opens", () => {
  it.effect("on the docs list, a doc's routes, Spaces, search and the Inbox", () => {
    const { asked, layer } = recordingServer();
    return Effect.gen(function* () {
      const server = yield* ServerApi;
      const calls: ReadonlyArray<Effect.Effect<unknown, unknown>> = [
        server.listDocs("t", workspaceId),
        server.getDoc("t", workspaceId, docId),
        server.getDoc("t", workspaceId, docId, { channelMembers: true }),
        server.renameDoc("t", workspaceId, docId, "FY27"),
        server.deleteDoc("t", workspaceId, docId),
        server.shareDoc("t", workspaceId, docId, {
          target: { kind: "user", userId: "u" },
          role: "edit",
        }),
        server.checkDocLive("t", workspaceId, docId),
        server.listDocComments("t", workspaceId, docId),
        server.listDocVersions("t", workspaceId, docId),
        server.moveDocToSpace("t", workspaceId, docId, spaceId),
        server.listDocLinkPreviews("t", workspaceId, docId),
        server.searchWorkspace("t", workspaceId, { q: "revenue", tab: "docs" }),
        server.inbox("t", workspaceId, { filter: "all", unreadsOnly: false, limit: 20 }),
        server.markAllInboxRead("t", workspaceId),
      ];
      for (const call of calls) {
        yield* Effect.ignore(call);
      }
      assert.strictEqual(asked.length, calls.length);
      for (const url of asked) {
        assert.deepStrictEqual(kindsOf(url), ["doc,slides,sheets,whiteboard"], url.pathname);
      }
      // Its own query stays: the share dialog's channel members.
      assert.strictEqual(asked[2]?.searchParams.get("channelMembers"), "1");
    }).pipe(Effect.provide(layer));
  });

  it.effect("and on no other route: some refuse a query name they do not know", () => {
    const { asked, layer } = recordingServer();
    return Effect.gen(function* () {
      const server = yield* ServerApi;
      const calls: ReadonlyArray<Effect.Effect<unknown, unknown>> = [
        server.listSpaces("t", workspaceId),
        server.getSpace("t", workspaceId, spaceId),
        server.createDocFolder("t", workspaceId, "Drafts"),
      ];
      for (const call of calls) {
        yield* Effect.ignore(call);
      }
      assert.strictEqual(asked.length, calls.length);
      for (const url of asked) {
        assert.deepStrictEqual(kindsOf(url), [], url.pathname);
      }
    }).pipe(Effect.provide(layer));
  });

  it("once, and only where a route of docs is asked for", () => {
    const doc = `/api/workspaces/${workspaceId}/docs/${docId}`;
    assert.strictEqual(withDocKindsOnDocRoutes(doc), `${doc}?kinds=doc,slides,sheets,whiteboard`);
    assert.strictEqual(
      withDocKindsOnDocRoutes(`${doc}?channelMembers=1`),
      `${doc}?channelMembers=1&kinds=doc,slides,sheets,whiteboard`,
    );
    // A route that names its kinds already keeps them.
    assert.strictEqual(withDocKindsOnDocRoutes(`${doc}?kinds=doc`), `${doc}?kinds=doc`);
    assert.strictEqual(
      withDocKindsOnDocRoutes(`/api/workspaces/${workspaceId}/doc-folders`),
      `/api/workspaces/${workspaceId}/doc-folders`,
    );
    assert.strictEqual(
      withDocKindsOnDocRoutes(`/api/workspaces/${workspaceId}/inbox/read`),
      `/api/workspaces/${workspaceId}/inbox/read`,
    );
  });

  it.effect("on the doc's live connection", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, (events) =>
        Effect.gen(function* () {
          yield* openAsAda(setup, setup.notes);
          yield* waitForState(events, "live", (state) => state.status === "live");
          const socket = setup.room.openSockets(setup.notes.id)[0];
          assert.deepStrictEqual(kindsOf(new URL(socket?.url ?? "")), [
            "doc,slides,sheets,whiteboard",
          ]);
        }),
      );
    }),
  );
});

describe("A new sheet in a Space", () => {
  it("is Untitled sheet, a workbook holding one empty sheet", () => {
    const request = newSpaceDocRequest("sheets", "s-first");
    assert.strictEqual(request.title, newSheetTitle);
    assert.strictEqual(request.kind, "sheets");
    const snapshot = request.seed?.snapshot ?? "";
    const workbook = workbookFromYjsUpdate(Buffer.from(snapshot, "base64"));
    assert.deepStrictEqual(
      workbook.sheets.map((sheet) => [sheet.sheetId, sheet.name, Object.keys(sheet.cells)]),
      [["s-first", "Sheet1", []]],
    );
    // A new doc is empty, as "Untitled doc".
    assert.deepStrictEqual(newSpaceDocRequest("doc"), { title: newDocTitle, kind: "doc" });
  });
});

/**
 * Ada and Bram's copies of a workbook whose sheet `A` holds 2 in A1, and
 * Ada's formula `=SUM(A!A1,A!A1,…)`, as long as it gets within the limit,
 * typed in Sheet1!B1 while Bram changes sheet `A` (`bramEdit`). What
 * Ada's copy reads afterwards, and how many terms the formula has.
 */
const typedWhile = (
  bramEdit: StudioSheetPatchOp,
  options: { readonly withNamedRange: boolean },
) => {
  const adaDoc = new Y.Doc();
  const ada = makeSpaceWorkbook(adaDoc);
  const bramDoc = new Y.Doc();
  const bram = makeSpaceWorkbook(bramDoc);
  const exchange = () => {
    Y.applyUpdate(bramDoc, Y.encodeStateAsUpdate(adaDoc));
    Y.applyUpdate(adaDoc, Y.encodeStateAsUpdate(bramDoc));
  };
  assert.isTrue(
    ada.apply(
      [
        { op: "add_sheet", sheetId: "s-one", name: "Sheet1" },
        { op: "add_sheet", sheetId: "s-a", name: "A" },
        { op: "set_cell", sheetId: "s-a", cell: "A1", input: "2" },
        { op: "set_cell", sheetId: "s-one", cell: "C1", input: "=1+2" },
      ],
      { undoable: false },
    ).ok,
  );
  exchange();
  const terms = Math.floor((studioMaxSheetFormulaLength - 6) / 5);
  const formula = `=SUM(${Array.from({ length: terms }, () => "A!A1").join(",")})`;
  assert.isTrue(
    ada.apply([
      { op: "set_cell", sheetId: "s-one", cell: "B1", input: formula },
      ...(options.withNamedRange
        ? [{ op: "set_named_range", name: "Long", formula: formula.slice(1) } as const]
        : []),
    ]).ok,
  );
  assert.isTrue(bram.apply([bramEdit]).ok);
  exchange();
  bram.destroy();
  const inputs = ada.inputs();
  ada.destroy();
  return { formula, inputs, terms };
};

describe("A Space workbook's calculation", () => {
  it.effect("refuses what is not a workbook with one calm sentence", () =>
    Effect.gen(function* () {
      const calc = yield* WorkbookCalc;
      const answer = yield* calc.calculate({ sheets: "no" });
      assert.deepStrictEqual(answer, { status: "error", message: workbookNotCalculated });
    }).pipe(Effect.provide(WorkbookCalc.layer())),
  );

  it.effect("calculates a formula a sheet rename took past the length limit", () =>
    Effect.gen(function* () {
      const { formula, inputs, terms } = typedWhile(
        { op: "rename_sheet", sheetId: "s-a", name: "Quarterly Revenue" },
        { withNamedRange: true },
      );
      const read = inputs.sheets[0]?.cells["B1"]?.input ?? "";
      assert.isAbove(read.length, studioMaxSheetFormulaLength);
      assert.strictEqual(read, formula.replaceAll("A!A1", "'Quarterly Revenue'!A1"));

      // The named range reads as long too, and passes the window's checks;
      // IronCalc itself takes only references as a named range's formula.
      const checked = validateWorkbookCalcInput(inputs);
      assert.isTrue(checked.ok);
      if (checked.ok) {
        assert.strictEqual(checked.value.sheets[0]?.cells["B1"]?.input, read);
        assert.strictEqual(checked.value.namedRanges?.[0]?.formula, read.slice(1));
      }

      const { namedRanges: _, ...withoutRange } = inputs;
      const answer = yield* (yield* WorkbookCalc).calculate(withoutRange);
      assert.strictEqual(answer.status, "done");
      if (answer.status !== "done") return;
      assert.strictEqual(answer.value.sheets[0]?.cells["B1"]?.input, read);
      assert.strictEqual(answer.value.sheets[0]?.cells["B1"]?.value, terms * 2);
    }).pipe(Effect.provide(WorkbookCalc.layer())),
  );

  it.effect("calculates the workbook when deleting a sheet took a formula past the limit", () =>
    Effect.gen(function* () {
      const { formula, inputs } = typedWhile(
        { op: "delete_sheet", sheetId: "s-a" },
        { withNamedRange: false },
      );
      const read = inputs.sheets[0]?.cells["B1"]?.input ?? "";
      assert.isAbove(read.length, studioMaxSheetFormulaLength);
      assert.strictEqual(read, formula.replaceAll("A!A1", "#REF!"));

      const answer = yield* (yield* WorkbookCalc).calculate(inputs);
      assert.strictEqual(answer.status, "done");
      if (answer.status !== "done") return;
      assert.strictEqual(answer.value.sheets[0]?.cells["B1"]?.input, read);
      assert.strictEqual(answer.value.sheets[0]?.cells["C1"]?.value, 3);
    }).pipe(Effect.provide(WorkbookCalc.layer())),
  );

  it.effect("refuses a long formula no sheet rename explains", () =>
    Effect.gen(function* () {
      const calc = yield* WorkbookCalc;
      const answer = yield* calc.calculate({
        schemaVersion: studioSheetsSchemaVersion,
        sheets: [
          {
            sheetId: "s-one",
            name: "Sheet1",
            index: 0,
            cells: { A1: { input: `=${"1+".repeat(studioMaxSheetFormulaLength)}1` } },
          },
        ],
        charts: [],
      });
      assert.deepStrictEqual(answer, { status: "error", message: workbookNotCalculated });
    }).pipe(Effect.provide(WorkbookCalc.layer())),
  );

  it("refuses at once a workbook past the sheet limit or the long formulas' total", () => {
    const renamed = `=SUM(${Array.from({ length: 1_600 }, () => "'Quarterly Revenue'!A1").join(",")})`;
    const sheets = Array.from({ length: 5_000 }, (_, index) => ({
      sheetId: `s-${index}`,
      name: index === 0 ? "Quarterly Revenue" : `Sheet${index}`,
      index,
      cells: { A1: { input: renamed } },
    }));
    assert.isFalse(
      validateWorkbookCalcInput({ schemaVersion: studioSheetsSchemaVersion, sheets, charts: [] })
        .ok,
    );

    const one = { ...sheets[0]!, cells: { A1: { input: renamed } } };
    assert.isTrue(
      validateWorkbookCalcInput({
        schemaVersion: studioSheetsSchemaVersion,
        sheets: [one],
        charts: [],
      }).ok,
    );
    const copies = Math.floor(studioMaxLongFormulaTotalLength / renamed.length) + 1;
    const cells = Object.fromEntries(
      Array.from({ length: copies }, (_, row) => [`A${row + 1}`, { input: renamed }]),
    );
    assert.isFalse(
      validateWorkbookCalcInput({
        schemaVersion: studioSheetsSchemaVersion,
        sheets: [{ ...one, cells }],
        charts: [],
      }).ok,
    );
  });
});

describe("The window's workbook", () => {
  const two: StudioSheetsWorkbook = {
    schemaVersion: studioSheetsSchemaVersion,
    sheets: [{ sheetId: "s-one", name: "Sheet1", index: 0, cells: { A1: { input: "=1+1" } } }],
    charts: [],
  };

  it("keeps adding and deleting a sheet out of undo, as Studio Sheets does", () => {
    const ydoc = new Y.Doc();
    const workbook = makeSpaceWorkbook(ydoc);
    assert.isTrue(
      workbook.apply([{ op: "add_sheet", sheetId: "s-one", name: "Sheet1" }], {
        undoable: false,
      }).ok,
    );
    assert.isTrue(
      workbook.apply([{ op: "set_cell", sheetId: "s-one", cell: "A1", input: "1" }]).ok,
    );
    assert.isTrue(
      workbook.apply([{ op: "add_sheet", sheetId: "s-two", name: "Sheet2" }], {
        undoable: false,
      }).ok,
    );
    assert.isTrue(workbook.undo());
    // The cell edit went; both sheets stay.
    assert.deepStrictEqual(
      workbook.inputs().sheets.map((sheet) => [sheet.name, Object.keys(sheet.cells)]),
      [
        ["Sheet1", []],
        ["Sheet2", []],
      ],
    );
    assert.isFalse(workbook.canUndo());
    workbook.destroy();
  });

  it("lays the last calculated values only over cells whose input they were worked out from", () => {
    const calculated: StudioSheetsWorkbook = {
      ...two,
      sheets: [
        {
          ...two.sheets[0]!,
          cells: { A1: { input: "=1+1", value: 2, formatted: "2" } },
        },
      ],
    };
    assert.strictEqual(
      withCalculatedValues(two, calculated).sheets[0]?.cells["A1"]?.formatted,
      "2",
    );
    const typed = {
      ...two,
      sheets: [{ ...two.sheets[0]!, cells: { A1: { input: "=2+2" } } }],
    };
    assert.isUndefined(withCalculatedValues(typed, calculated).sheets[0]?.cells["A1"]?.formatted);
    assert.strictEqual(withCalculatedValues(two, null), two);
  });

  it("shows an answer of earlier inputs without an old value on any cell changed since", () => {
    const sheet = two.sheets[0]!;
    const earlier: StudioSheetsWorkbook = {
      ...two,
      sheets: [
        {
          ...sheet,
          cells: {
            A1: { input: "5", value: 5, formatted: "5" },
            A2: { input: "0.5", numberFormat: "0%", value: 0.5, formatted: "50%" },
            A3: { input: "=A1*2", value: 10, formatted: "10" },
            A4: { input: "gone", value: "gone", formatted: "gone" },
            A5: { input: "=1/0", value: null, formatted: "#DIV/0!", error: "#DIV/0!" },
          },
        },
      ],
    };
    const now: StudioSheetsWorkbook = {
      ...two,
      sheets: [
        {
          ...sheet,
          cells: {
            A1: { input: "6" },
            A2: { input: "0.5", numberFormat: "0.00" },
            A3: { input: "=A1*2" },
            A5: { input: "=1/1" },
            A6: { input: "new" },
          },
        },
      ],
    };
    assert.deepStrictEqual(withCalculatedValues(now, earlier).sheets[0]?.cells, {
      A1: { input: "6" },
      A2: { input: "0.5", numberFormat: "0.00" },
      // Its own input is as calculated: the previous result until the next answer.
      A3: { input: "=A1*2", value: 10, formatted: "10" },
      A5: { input: "=1/1" },
      A6: { input: "new" },
    });
  });
});
