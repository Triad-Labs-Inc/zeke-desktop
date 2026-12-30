// @vitest-environment jsdom
import { workbookToYjsUpdate } from "@zeke/doc-format/workbookEditing";
import { type StudioSheetsWorkbook, studioSheetsSchemaVersion } from "@zeke/shared/studioSheets";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { App } from "../src/renderer/App.tsx";
import { docEditorOf, docListStandingOf } from "../src/renderer/lib/docEditors.ts";
import { calcPauseMs } from "../src/renderer/lib/useSpaceWorkbook.ts";
import {
  channelsView,
  docsNav,
  engineDocs,
  engineId,
  installEditorShims,
  oneAccount,
  openDocsPlace,
  workspacesAs,
} from "./docsFixtures.tsx";
import { fakeDoc } from "./fakeDocs.ts";
import { adaSpaces, fakeSpaceDetails, fakeSpaceSummary } from "./fakeSpaces.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";

/**
 * A Space workbook in the window (#438, boards D23, C22, A1 to A3): the
 * New menu's Sheet and Move a document here…, the empty Space's New sheet
 * and its move link, the Docs sidebar's Search docs and Recents, opening
 * a document in its kind's editor from the Space, the sidebar, Recents and
 * ⌘T, the sheet's loading, cached and failed states, and edits written as
 * Yjs updates with the values main calculates shown over them.
 */

installDialogShims();
installEditorShims();

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const q1 = "60000000-0000-4000-8000-000000000001";
const fresh = "60000000-0000-4000-8000-000000000003";

const fy27 = fakeDoc("d-fy27", "FY27 revenue model", {
  kind: "sheets",
  spaceId: q1,
  isShared: true,
});
const offsite = fakeDoc("d-offsite", "Planning offsite notes", { spaceId: q1, isShared: true });
const notes = fakeDoc("d-notes", "My notes");

const fy27Workbook: StudioSheetsWorkbook = {
  schemaVersion: studioSheetsSchemaVersion,
  sheets: [
    {
      sheetId: "s-model",
      name: "Model",
      index: 0,
      cells: { A1: { input: "Q1" }, B1: { input: "741" }, B2: { input: "=B1*2" } },
    },
  ],
  charts: [],
};

/** The workbook as this computer's cache holds it: one Yjs state, its edits based on it. */
const fy27Snapshot = workbookToYjsUpdate(fy27Workbook);

/**
 * Main's calculation, as far as these sheets need it: numbers, and
 * `=<cell>*<n>`. The two-client tests (`spaceWorkbookSync.test.ts`) run
 * IronCalc itself; window tests type-check without Node's types.
 */
const calculate = (workbook: StudioSheetsWorkbook) => {
  const sheets = workbook.sheets.map((sheet) => {
    const numberOf = (ref: string) => Number(sheet.cells[ref]?.input);
    const cells = Object.fromEntries(
      Object.entries(sheet.cells).map(([ref, cell]) => {
        const product = /^=([A-Z]+\d+)\*(\d+)$/.exec(cell.input);
        const value =
          product === null ? Number(cell.input) : numberOf(product[1]!) * Number(product[2]);
        return [ref, Number.isNaN(value) ? cell : { ...cell, value, formatted: String(value) }];
      }),
    );
    return { ...sheet, cells };
  });
  return { status: "done", value: { ...workbook, sheets } } as const;
};

const launch = (
  options: Parameters<typeof stubZeke>[0] = {},
  { strict = false }: { readonly strict?: boolean } = {},
) => {
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    docs: engineDocs([notes, fy27, offsite]),
    spaces: adaSpaces([
      fakeSpaceSummary(q1, "Q1 planning", { memberCount: 2 }),
      fakeSpaceSummary(fresh, "Customer research", { memberCount: 1 }),
    ]),
    spaceHomes: {
      [q1]: fakeSpaceDetails(q1, "Q1 planning", { createdBy: adaAccount.id }),
      [fresh]: fakeSpaceDetails(fresh, "Customer research", { createdBy: adaAccount.id }),
    },
    openDocSnapshot: (docId) => (docId === fy27.id ? fy27Snapshot : undefined),
    calculateWorkbook: calculate,
    ...options,
  });
  // StrictMode as the app runs in development (`main.tsx`): every effect runs twice on mount.
  render(
    strict ? (
      <StrictMode>
        <App />
      </StrictMode>
    ) : (
      <App />
    ),
  );
  return zeke;
};

const spacesList = () => within(docsNav()).getByRole("list", { name: "Spaces" });
const openSpace = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
  await user.click(within(spacesList()).getByRole("button", { name: new RegExp(`^${name}`) }));
  return screen.findByRole("main", { name });
};
const cell = (ref: string) => {
  const found = document.querySelector<HTMLElement>(`td[data-cell-ref="${ref}"]`);
  if (found === null) throw new Error(`No cell ${ref}`);
  return found;
};
const sheetOpen = async (title: string) => {
  const main = await screen.findByRole("main", { name: title });
  await within(main).findByRole("grid", { name: "Spreadsheet Model" });
  return main;
};

describe("Opening a document by its kind", () => {
  it("picks the editor from the kind, and waits while it is not known", () => {
    expect(docEditorOf("sheets", "current")).toBe("sheets");
    expect(docEditorOf("doc", "current")).toBe("doc");
    expect(docEditorOf("sheets", "cached")).toBe("sheets");
    expect(docEditorOf(undefined, "none")).toBe("waiting");
    // Gone from the server's list: the prose page says so and offers any rescue.
    expect(docEditorOf(undefined, "current")).toBe("doc");
    expect(docEditorOf("slides", "current")).toBe("slides");
    expect(docEditorOf("whiteboard", "current")).toBe("whiteboard");
  });

  it("waits while only this computer's list is shown: a new workbook may be missing from it", () => {
    expect(docEditorOf(undefined, "cached")).toBe("waiting");
    const view = {
      accountId: "a",
      workspaceId: "w",
      docs: [],
      folders: [],
      reloading: false,
      error: null,
      unsentDocIds: [],
    };
    expect(docListStandingOf(undefined)).toBe("none");
    expect(docListStandingOf({ ...view, status: "loading", fromCache: false })).toBe("none");
    // `withCached` produces `status: "loaded", fromCache: true, error: null` while refreshing.
    expect(docListStandingOf({ ...view, status: "loaded", fromCache: true, error: null })).toBe(
      "cached",
    );
    expect(docListStandingOf({ ...view, status: "loaded", fromCache: false, error: null })).toBe(
      "current",
    );
    // `withLoadFailed` keeps `status: "loaded", fromCache: true` and sets `error`.
    expect(
      docListStandingOf({ ...view, status: "loaded", fromCache: true, error: "Network error" }),
    ).toBe("current");
  });

  it("opens a workbook in the grid from its Space and a doc in the prose editor", async () => {
    const zeke = launch();
    const user = userEvent.setup();
    await openDocsPlace(user);
    const home = await openSpace(user, "Q1 planning");
    await user.click(within(home).getByRole("button", { name: /^FY27 revenue model/ }));
    const main = await sheetOpen("FY27 revenue model");
    expect(within(main).queryByRole("textbox", { name: "Title" })).toBeNull();
    // The header (D23): the kind tile, the name, the Space.
    expect(within(main).getByRole("heading", { name: "FY27 revenue model" })).toBeTruthy();
    const place = within(main).getByText(/^Q1 planning · Edited/);
    expect(place.previousElementSibling?.textContent).toBe("Q");
    // A cached workbook opens at once, then shows the calculated values.
    expect(cell("B1").textContent).toBe("741");
    await waitFor(() => expect(cell("B2").textContent).toBe("1482"));
    expect(zeke.docCalls.filter((call) => call.name === "openDoc")).toEqual([
      { name: "openDoc", args: [adaAccount.id, engineId, fy27.id] },
    ]);

    await user.click(within(docsNav()).getByRole("button", { name: "Planning offsite notes" }));
    expect(await screen.findByRole("textbox", { name: "Title" })).toBeTruthy();
    expect(screen.queryByRole("grid")).toBeNull();
  }, 20_000);

  it("opens a workbook from the sidebar, from Recents and from ⌘T", async () => {
    window.localStorage.setItem(
      `zeke.quickSwitcher.${adaAccount.id}.${engineId}`,
      JSON.stringify({ channelIds: [], searches: [], docIds: [fy27.id, notes.id] }),
    );
    launch();
    const user = userEvent.setup();
    const nav = await openDocsPlace(user);
    // The sidebar (A1): its Space's row.
    await user.click(within(spacesList()).getByRole("button", { name: /^Q1 planning/ }));
    await user.click(within(nav).getByRole("button", { name: "FY27 revenue model" }));
    await sheetOpen("FY27 revenue model");

    // Recents (A1): the documents opened lately, each with its kind's icon.
    await user.click(within(nav).getByRole("button", { name: "My notes" }));
    await screen.findByRole("textbox", { name: "Title" });
    await user.click(within(nav).getByRole("button", { name: "Recents" }));
    const recents = await screen.findByRole("menu", { name: "Recents" });
    const sheet = within(recents).getByRole("menuitem", { name: "FY27 revenue model" });
    expect(sheet.querySelector('svg[data-kind="sheets"]')).not.toBeNull();
    await user.click(sheet);
    await sheetOpen("FY27 revenue model");

    // Search docs (A1) opens ⌘T, whose match opens the grid too.
    await user.click(within(nav).getByRole("button", { name: "My notes" }));
    await screen.findByRole("textbox", { name: "Title" });
    await user.click(within(nav).getByRole("button", { name: "Search docs" }));
    const dialog = await screen.findByRole("dialog", { name: "Search Analytical Engine" });
    await user.keyboard("FY27");
    const match = within(within(dialog).getByRole("group", { name: "Docs" })).getByRole("option", {
      name: /^FY27 revenue model/,
    });
    expect(match.textContent).toContain("Sheet · Q1 planning");
    await user.keyboard("{Enter}");
    await sheetOpen("FY27 revenue model");
  }, 20_000);
});

describe("A Space's New and its empty state (A2, A3)", () => {
  it("offers Sheet, Slides and Move a document here…, and makes Untitled sheet and opens it", async () => {
    const zeke = launch({
      openDocSnapshot: (docId) =>
        docId === "d-new-1"
          ? workbookToYjsUpdate({
              schemaVersion: studioSheetsSchemaVersion,
              sheets: [{ sheetId: "s-first", name: "Sheet1", index: 0, cells: {} }],
              charts: [],
            })
          : undefined,
    });
    const user = userEvent.setup();
    await openDocsPlace(user);
    const home = await openSpace(user, "Q1 planning");
    await user.click(within(home).getByRole("button", { name: "New" }));
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "DocWriting, notes, plans",
      "SlidesA deck to present",
      "SheetNumbers, tables, charts",
      "WhiteboardLoose ideas, sketches",
      "Choose files…",
      "Move a document here…",
    ]);
    await user.click(screen.getByRole("menuitem", { name: /^Sheet/ }));
    await waitFor(() =>
      expect(zeke.docCalls.find((call) => call.name === "createSpaceDoc")?.args).toEqual([
        adaAccount.id,
        engineId,
        q1,
        "sheets",
      ]),
    );
    const main = await screen.findByRole("main", { name: "Untitled sheet" });
    await within(main).findByRole("grid", { name: "Spreadsheet Sheet1" });
  }, 20_000);

  it("shows New sheet and the move link in an empty Space, and moves a document of one's own here", async () => {
    const zeke = launch();
    const user = userEvent.setup();
    await openDocsPlace(user);
    const home = await openSpace(user, "Customer research");
    expect(within(home).getByRole("button", { name: /New sheet/ }).textContent).toBe(
      "New sheetTrack numbers and make charts.",
    );
    await user.click(
      within(home).getByRole("button", {
        name: "Or move a document you already have into this Space",
      }),
    );
    const pick = await screen.findByRole("dialog", { name: "Move a document here" });
    // Ada's own documents outside this Space: none of another person's.
    expect(within(pick).getAllByRole("radio").length).toBe(3);
    await user.click(within(pick).getByText("My notes"));
    await user.click(within(pick).getByRole("button", { name: "Continue" }));
    const move = await screen.findByRole("dialog", { name: "Move “My notes” to a Space" });
    expect(
      within(move)
        .getByRole("radio", { name: /Customer research/ })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(zeke.docCalls.some((call) => call.name === "moveDocToSpace")).toBe(false);
  }, 20_000);
});

describe("The Docs sidebar's top rows (A1 to A3)", () => {
  it("has Search docs and Recents first, Recents saying when nothing was opened", async () => {
    launch();
    const user = userEvent.setup();
    const nav = await openDocsPlace(user);
    const buttons = within(nav)
      .getAllByRole("button")
      .map((button) => button.textContent);
    expect(buttons.slice(0, 3)).toEqual(["Search docs", "Recents", "Shared with me"]);
    await user.click(within(nav).getByRole("button", { name: "Recents" }));
    const recents = await screen.findByRole("menu", { name: "Recents" });
    expect(within(recents).getByRole("menuitem").textContent).toBe("Documents you open show here.");
  });
});

/** The grid's pause before it calculates passes, with fake timers. */
const pausePasses = () => act(() => vi.advanceTimersByTimeAsync(calcPauseMs));

/** The workbook open, with 800 being typed over B1's 741. */
const typeInB1 = async ({ strict = false } = {}) => {
  const zeke = launch({}, { strict });
  const user = userEvent.setup();
  await openDocsPlace(user);
  const home = await openSpace(user, "Q1 planning");
  await user.click(within(home).getByRole("button", { name: /^FY27 revenue model/ }));
  const main = await sheetOpen("FY27 revenue model");
  fireEvent.pointerDown(cell("B1"), { button: 0 });
  fireEvent.keyDown(within(main).getByRole("grid", { name: "Spreadsheet Model" }), {
    key: "8",
  });
  const editor = screen.getByTestId("sheet-cell-editor");
  fireEvent.change(editor, { target: { value: "800" } });
  expect(zeke.docUpdates).toHaveLength(0);
  /** B1 as main has it, from the updates the window sent. */
  const inMain = () => {
    const sent = new Y.Doc();
    Y.applyUpdate(sent, fy27Snapshot);
    for (const { update } of zeke.docUpdates) Y.applyUpdate(sent, update);
    return sent.getMap("cells:s-model").get("B1.input");
  };
  return { zeke, editor, inMain };
};

// Not `user.click`: it takes the focus from the cell first, which saves it anyway.
const openAnotherDoc = async () => {
  fireEvent.click(within(docsNav()).getByRole("button", { name: "Planning offsite notes" }));
  await screen.findByRole("textbox", { name: "Title" });
  expect(screen.queryByRole("grid")).toBeNull();
};

describe("A Space workbook's grid", () => {
  it("writes each edit into the doc as Yjs and shows the calculated values; no row or column inserts", async () => {
    const zeke = launch();
    const user = userEvent.setup();
    await openDocsPlace(user);
    const home = await openSpace(user, "Q1 planning");
    await user.click(within(home).getByRole("button", { name: /^FY27 revenue model/ }));
    const main = await sheetOpen("FY27 revenue model");
    await waitFor(() => expect(cell("B2").textContent).toBe("1482"));

    const grid = within(main).getByRole("grid", { name: "Spreadsheet Model" });
    fireEvent.pointerDown(cell("B1"), { button: 0 });
    fireEvent.keyDown(grid, { key: "8" });
    const editor = screen.getByTestId("sheet-cell-editor");
    fireEvent.change(editor, { target: { value: "800" } });
    fireEvent.keyDown(editor, { key: "Enter" });
    await waitFor(() => expect(cell("B2").textContent).toBe("1600"));
    // The edit went to main as a Yjs update of the doc's session, nothing through Studio.
    expect(zeke.docUpdates.length).toBeGreaterThan(0);
    const sent = new Y.Doc();
    Y.applyUpdate(sent, fy27Snapshot);
    for (const { update } of zeke.docUpdates) Y.applyUpdate(sent, update);
    expect(sent.getMap("cells:s-model").get("B1.input")).toBe("800");

    // Undo is this person's Yjs undo.
    fireEvent.keyDown(grid, { key: "z", metaKey: true });
    await waitFor(() => expect(cell("B2").textContent).toBe("1482"));

    // M1 offers no inserting or deleting of rows and columns (D23).
    expect(within(main).queryByRole("button", { name: /insert|delete (row|column)/i })).toBeNull();
    fireEvent.contextMenu(cell("B1"));
    expect(screen.queryByRole("menuitem", { name: /insert|row|column/i })).toBeNull();
    expect(main.textContent).not.toMatch(/insert (row|column)|delete (row|column)/i);
  }, 20_000);

  it("stays live under StrictMode: edits show, calculate, and undo", async () => {
    const zeke = launch({}, { strict: true });
    const user = userEvent.setup();
    await openDocsPlace(user);
    const home = await openSpace(user, "Q1 planning");
    await user.click(within(home).getByRole("button", { name: /^FY27 revenue model/ }));
    const main = await sheetOpen("FY27 revenue model");
    await waitFor(() => expect(cell("B2").textContent).toBe("1482"));

    const grid = within(main).getByRole("grid", { name: "Spreadsheet Model" });
    fireEvent.pointerDown(cell("B1"), { button: 0 });
    fireEvent.keyDown(grid, { key: "8" });
    const editor = screen.getByTestId("sheet-cell-editor");
    fireEvent.change(editor, { target: { value: "800" } });
    fireEvent.keyDown(editor, { key: "Enter" });
    await waitFor(() => expect(cell("B1").textContent).toBe("800"));
    await waitFor(() => expect(cell("B2").textContent).toBe("1600"));
    expect(zeke.docUpdates.length).toBeGreaterThan(0);

    fireEvent.keyDown(grid, { key: "z", metaKey: true });
    await waitFor(() => expect(cell("B1").textContent).toBe("741"));
    await waitFor(() => expect(cell("B2").textContent).toBe("1482"));
  }, 20_000);

  describe("a cell still being typed in", () => {
    it("is sent once before the window closes or the app quits", async () => {
      const { zeke, inMain } = await typeInB1();
      await act(async () => {
        await zeke.askToSaveStudioEdits();
      });
      expect(inMain()).toBe("800");
      await openAnotherDoc();
      expect(zeke.docUpdates).toHaveLength(1);
    }, 20_000);

    it.each([false, true])(
      "is sent before the sheet closes (StrictMode: %s)",
      async (strict) => {
        const { zeke, inMain } = await typeInB1({ strict });
        await openAnotherDoc();
        expect(inMain()).toBe("800");
        expect(zeke.docUpdates).toHaveLength(1);
      },
      20_000,
    );

    it("is not sent once Escape gave it up", async () => {
      const { zeke, editor } = await typeInB1();
      fireEvent.keyDown(editor, { key: "Escape" });
      await act(async () => {
        await zeke.askToSaveStudioEdits();
      });
      await openAnotherDoc();
      expect(zeke.docUpdates).toHaveLength(0);
    }, 20_000);
  });

  it("calculates one at a time, and after a slow one only the newest edit", async () => {
    const asked: Array<{
      readonly workbook: StudioSheetsWorkbook;
      readonly answer: () => void;
    }> = [];
    launch({
      calculateWorkbook: (workbook) =>
        new Promise((resolve) => {
          asked.push({ workbook, answer: () => resolve(calculate(workbook)) });
        }),
    });
    const user = userEvent.setup();
    await openDocsPlace(user);
    const home = await openSpace(user, "Q1 planning");
    await user.click(within(home).getByRole("button", { name: /^FY27 revenue model/ }));
    const main = await sheetOpen("FY27 revenue model");
    await waitFor(() => expect(asked).toHaveLength(1));

    // The grid's pause before it calculates passes when the test says.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    const grid = within(main).getByRole("grid", { name: "Spreadsheet Model" });
    for (const typed of ["800", "950"]) {
      fireEvent.pointerDown(cell("B1"), { button: 0 });
      fireEvent.keyDown(grid, { key: typed[0]! });
      const editor = screen.getByTestId("sheet-cell-editor");
      fireEvent.change(editor, { target: { value: typed } });
      fireEvent.keyDown(editor, { key: "Enter" });
      await waitFor(() => expect(cell("B1").textContent).toBe(typed));
      await pausePasses();
    }
    expect(asked).toHaveLength(1);

    // The newest inputs calculate next, the edit between them never. The
    // first answer is for inputs since replaced: it shows on the formula,
    // whose own input is as calculated, and not on the cell typed in since.
    asked[0]!.answer();
    await waitFor(() => expect(asked).toHaveLength(2));
    expect(asked[1]!.workbook.sheets[0]?.cells["B1"]?.input).toBe("950");
    await waitFor(() => expect(cell("B2").textContent).toBe("1482"));
    expect(cell("B1").textContent).toBe("950");

    asked[1]!.answer();
    await waitFor(() => expect(cell("B2").textContent).toBe("1900"));
    await pausePasses();
    expect(asked).toHaveLength(2);
  }, 20_000);

  it("keeps a filtered row that is typed in until the edit ends, whatever is calculated", async () => {
    const answers: Array<() => void> = [];
    launch({
      calculateWorkbook: (workbook) =>
        new Promise((resolve) => {
          answers.push(() => resolve(calculate(workbook)));
        }),
    });
    const user = userEvent.setup();
    await openDocsPlace(user);
    const home = await openSpace(user, "Q1 planning");
    await user.click(within(home).getByRole("button", { name: /^FY27 revenue model/ }));
    const main = await sheetOpen("FY27 revenue model");
    await waitFor(() => expect(answers).toHaveLength(1));
    answers[0]!();
    await waitFor(() => expect(cell("B2").textContent).toBe("1482"));

    // B2 is to change from 1482 to 1900, but its calculation has not come yet.
    const grid = within(main).getByRole("grid", { name: "Spreadsheet Model" });
    fireEvent.pointerDown(cell("B1"), { button: 0 });
    fireEvent.keyDown(grid, { key: "9" });
    fireEvent.change(screen.getByTestId("sheet-cell-editor"), { target: { value: "950" } });
    fireEvent.keyDown(screen.getByTestId("sheet-cell-editor"), { key: "Enter" });
    await waitFor(() => expect(answers).toHaveLength(2));
    fireEvent.click(screen.getByRole("button", { name: "Filter column" }));
    fireEvent.change(screen.getByRole("combobox", { name: "Filter column selector" }), {
      target: { value: "2" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Filter column values" }), {
      target: { value: "1482" },
    });
    expect(document.querySelector('td[data-cell-ref="B1"]')).toBeNull();

    fireEvent.doubleClick(cell("C2"));
    const editor = screen.getByTestId("sheet-cell-editor");
    fireEvent.change(editor, { target: { value: "half ty" } });
    answers[1]!();
    await waitFor(() => expect(cell("B2").textContent).toBe("1900"));
    expect(screen.getByTestId("sheet-cell-editor")).toBe(editor);
    expect(document.activeElement).toBe(editor);

    // Once it ends the filter goes by the new value, and the typed text is kept.
    fireEvent.change(editor, { target: { value: "half typed" } });
    fireEvent.keyDown(editor, { key: "Enter" });
    await waitFor(() => expect(document.querySelector('td[data-cell-ref="C2"]')).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Clear filter" }));
    await waitFor(() => expect(cell("C2").textContent).toBe("half typed"));
  }, 20_000);

  it("lets an editor add a sheet to a workbook left with none, which opens in the grid", async () => {
    const empty = workbookToYjsUpdate({ ...fy27Workbook, sheets: [] });
    const zeke = launch({ openDocSnapshot: (docId) => (docId === fy27.id ? empty : undefined) });
    const user = userEvent.setup();
    await openDocsPlace(user);
    const home = await openSpace(user, "Q1 planning");
    await user.click(within(home).getByRole("button", { name: /^FY27 revenue model/ }));
    const main = await screen.findByRole("main", { name: "FY27 revenue model" });
    expect(await within(main).findByText("This sheet has nothing in it.")).toBeTruthy();

    await user.click(within(main).getByRole("button", { name: "Add sheet" }));
    expect(await within(main).findByRole("grid", { name: "Spreadsheet Sheet1" })).toBeTruthy();
    const sent = new Y.Doc();
    Y.applyUpdate(sent, empty);
    for (const { update } of zeke.docUpdates) Y.applyUpdate(sent, update);
    const order = sent.getArray<string>("sheetOrder").toArray();
    expect(order).toHaveLength(1);
    // A random id, so two people recovering the workbook at once never pick the same one.
    expect(order[0]).toMatch(/^[0-9a-f-]{36}$/);
  }, 20_000);
});

describe("A Space workbook loading (C22, in sheet words)", () => {
  it("shows the editor's frame at once while it opens", async () => {
    launch();
    window.zeke.openDoc = () => new Promise(() => undefined);
    const user = userEvent.setup();
    await openDocsPlace(user);
    const home = await openSpace(user, "Q1 planning");
    await user.click(within(home).getByRole("button", { name: /^FY27 revenue model/ }));
    const main = await screen.findByRole("main", { name: "FY27 revenue model" });
    expect(within(main).getByRole("heading", { name: "FY27 revenue model" })).toBeTruthy();
    expect(within(main).getByRole("status", { name: "Opening FY27 revenue model…" })).toBeTruthy();
    // C22a: no actions at the header's right while it opens.
    const header = main.querySelector("header");
    expect(header?.querySelector("button")).toBeNull();
  });

  it("opens a cached workbook offline without waiting", async () => {
    launch({ openState: (base) => ({ ...base, status: "offline", synced: false }) });
    const user = userEvent.setup();
    await openDocsPlace(user);
    const home = await openSpace(user, "Q1 planning");
    await user.click(within(home).getByRole("button", { name: /^FY27 revenue model/ }));
    await sheetOpen("FY27 revenue model");
    expect(cell("B1").textContent).toBe("741");
    expect(screen.queryByText("This sheet couldn't be opened")).toBeNull();
  });

  it("says a sheet with no copy here could not open, with Try again and back to its Space", async () => {
    const zeke = launch({
      openState: (base) => ({ ...base, status: "offline", synced: false }),
      openDocSnapshot: () => undefined,
    });
    const user = userEvent.setup();
    await openDocsPlace(user);
    let home = await openSpace(user, "Q1 planning");
    await user.click(within(home).getByRole("button", { name: /^FY27 revenue model/ }));
    const failed = await screen.findByRole("alert");
    expect(within(failed).getByRole("heading").textContent).toBe("This sheet couldn't be opened");
    expect(failed.textContent).toContain(
      "Zeke couldn't reach the server and there is no copy on this computer yet.",
    );
    await user.click(within(failed).getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(zeke.docCalls.filter((call) => call.name === "openDoc")).toHaveLength(2),
    );
    await user.click(await screen.findByRole("button", { name: "Back to Q1 planning" }));
    home = await screen.findByRole("main", { name: "Q1 planning" });
    expect(within(home).getByRole("list", { name: "Documents" })).toBeTruthy();
  });
});
