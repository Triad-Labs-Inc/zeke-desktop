// @vitest-environment jsdom
import { workbookToYjsUpdate } from "@zeke/doc-format/workbookEditing";
import { type StudioSheetsWorkbook, studioSheetsSchemaVersion } from "@zeke/shared/studioSheets";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocCellsCursor, DocLocalPlace, DocSessionState } from "../src/docsIpc.ts";
import { App } from "../src/renderer/App.tsx";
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
 * People in a Space workbook (#454, boards D23 and D24): who else is here
 * in the header, their selections as frames with name tags, what they type
 * in the cell they type in, dots on the tabs of the sheets they are on;
 * the viewer's and commenter's line in place of the toolbar, a viewer's
 * filter that stays theirs, and a role lowered mid-edit.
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
const sessionId = "s-1";

const fy27Workbook: StudioSheetsWorkbook = {
  schemaVersion: studioSheetsSchemaVersion,
  sheets: [
    {
      sheetId: "s-model",
      name: "Model",
      index: 0,
      cells: {
        A1: { input: "Team plan" },
        B1: { input: "741" },
        B2: { input: "492" },
        A3: { input: "Services" },
      },
    },
    { sheetId: "s-hiring", name: "Hiring", index: 1, cells: {} },
  ],
  charts: [],
};
const fy27Snapshot = workbookToYjsUpdate(fy27Workbook);

/** The cells of the last place the window sent, if it was cells. */
const cellsSent = (zeke: {
  readonly docCursors: ReadonlyArray<{ readonly place: DocLocalPlace }>;
}) => {
  const place = zeke.docCursors.at(-1)?.place;
  return place?.kind === "cells" ? place.cells : undefined;
};

const launch = (role: "view" | "comment" | "edit" = "edit") => {
  const fy27 = fakeDoc("d-fy27", "FY27 revenue model", {
    kind: "sheets",
    spaceId: q1,
    isShared: true,
    role,
  });
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    docs: engineDocs([fy27]),
    spaces: adaSpaces([fakeSpaceSummary(q1, "Q1 planning", { memberCount: 4 })]),
    spaceHomes: { [q1]: fakeSpaceDetails(q1, "Q1 planning", { createdBy: adaAccount.id }) },
    openDocSnapshot: (docId) => (docId === fy27.id ? fy27Snapshot : undefined),
  });
  render(<App />);
  return zeke;
};

const openSheet = async () => {
  const user = userEvent.setup();
  await openDocsPlace(user);
  const spaces = within(docsNav()).getByRole("list", { name: "Spaces" });
  await user.click(within(spaces).getByRole("button", { name: "Q1 planning" }));
  const home = await screen.findByRole("main", { name: "Q1 planning" });
  await user.click(within(home).getByRole("button", { name: /FY27 revenue model/ }));
  const main = await screen.findByRole("main", { name: "FY27 revenue model" });
  await within(main).findByRole("grid", { name: "Spreadsheet Model" });
  return { user, main };
};

const cell = (ref: string) => {
  const found = document.querySelector<HTMLElement>(`td[data-cell-ref="${ref}"]`);
  if (found === null) throw new Error(`No cell ${ref}`);
  return found;
};

const people = [
  { userId: adaAccount.id, name: "Ada Lovelace" },
  { userId: "u-priya", name: "Priya Raman" },
  { userId: "u-jonah", name: "Jonah Okafor" },
  { userId: "u-alex", name: "Alex Kim" },
];

const place = (sheetId: string, extra: Partial<DocCellsCursor> = {}): DocCellsCursor => ({
  sheetId,
  startRow: 1,
  startCol: 2,
  endRow: 2,
  endCol: 2,
  editing: null,
  ...extra,
});

const lowered = (role: "view" | "comment"): DocSessionState => ({
  sessionId,
  accountId: adaAccount.id,
  workspaceId: engineId,
  docId: "d-fy27",
  status: "live",
  role,
  canEdit: false,
  unsupportedFormat: false,
  synced: true,
  unsentCount: 0,
  unsentConflict: null,
  hasUnsentRescue: false,
  problem: null,
  sizeLimit: "under",
});

describe("Others in a Space workbook (D23)", () => {
  it("shows their faces, frames, name tags, what they type, and who is on each sheet", async () => {
    const zeke = launch();
    const { main } = await openSheet();
    const cursor = (connectionId: string, userId: string, name: string, cells?: DocCellsCursor) =>
      zeke.pushDocSessionEvent({
        kind: "cursor",
        sessionId,
        cursor: {
          connectionId,
          userId,
          name,
          anchor: null,
          head: null,
          ...(cells === undefined ? {} : { cells }),
        },
      });
    act(() => {
      zeke.pushDocSessionEvent({
        kind: "presence",
        sessionId,
        people,
        cursorConnections: ["c-priya", "c-jonah", "c-alex"],
      });
      cursor("c-priya", "u-priya", "Priya Raman", place("s-model"));
      cursor(
        "c-jonah",
        "u-jonah",
        "Jonah Okafor",
        place("s-model", { startRow: 3, startCol: 1, endRow: 3, endCol: 1, editing: "Servic" }),
      );
      cursor("c-alex", "u-alex", "Alex Kim", place("s-hiring"));
    });

    // The header's faces: everyone but Ada.
    expect(
      within(main).getByRole("group", {
        name: "Priya Raman, Jonah Okafor and Alex Kim are here",
      }).textContent,
    ).toBe("PJA");

    // Priya's frame over B1:B2, her name tag at its top right.
    expect(within(cell("B1")).getByTestId("sheet-presence-tag").textContent).toBe("Priya Raman");
    expect(within(cell("B2")).getAllByTestId("sheet-presence-frame")).toHaveLength(1);
    expect(within(cell("B2")).queryByTestId("sheet-presence-tag")).toBeNull();
    expect(within(cell("A1")).queryByTestId("sheet-presence-frame")).toBeNull();
    expect(
      document
        .querySelector<HTMLElement>('th[data-col-header="B"]')
        ?.style.getPropertyValue("--presence-strong"),
    ).not.toBe("");

    // Jonah types in A3: his value shows in place of the cell's, with "typing".
    expect(within(cell("A3")).getByTestId("sheet-presence-typing").textContent).toBe("Servic|");
    expect(within(cell("A3")).getByTestId("sheet-presence-tag").textContent).toBe(
      "Jonah Okafor · typing",
    );

    // Dots on the tabs: who is on each sheet.
    const tabs = within(main).getByRole("tablist", { name: "Worksheets" });
    expect(
      within(tabs).getByRole("img", { name: "Priya Raman and Jonah Okafor are on this sheet" }),
    ).toBeTruthy();
    expect(within(tabs).getByRole("img", { name: "Alex Kim is on this sheet" })).toBeTruthy();

    // Jonah stops typing; Priya's connection leaves the room's list.
    act(() => {
      cursor("c-jonah", "u-jonah", "Jonah Okafor");
      zeke.pushDocSessionEvent({
        kind: "presence",
        sessionId,
        people,
        cursorConnections: ["c-jonah", "c-alex"],
      });
    });
    expect(cell("A3").textContent).toBe("Services");
    expect(document.querySelectorAll('[data-testid="sheet-presence-frame"]')).toHaveLength(0);
    expect(within(tabs).queryByRole("img", { name: /Priya Raman/ })).toBeNull();

    // Ada's own place goes to the others: her selection, then what she types.
    await waitFor(() =>
      expect(cellsSent(zeke)).toEqual({
        sheetId: "s-model",
        startRow: 1,
        startCol: 1,
        endRow: 1,
        endCol: 1,
        editing: null,
      }),
    );
    fireEvent.doubleClick(cell("B1"));
    fireEvent.change(screen.getByTestId("sheet-cell-editor"), { target: { value: "800" } });
    await waitFor(() =>
      expect(cellsSent(zeke)).toMatchObject({
        startRow: 1,
        startCol: 2,
        editing: "800",
      }),
    );
  }, 20_000);
});

describe("Viewers and commenters (D24)", () => {
  it("gives a viewer the View only line, and a filter that never reaches the others", async () => {
    const zeke = launch("view");
    const { main } = await openSheet();
    const bar = within(main).getByTestId("sheets-role-bar");
    expect(bar.textContent).toContain("View only");
    expect(bar.textContent).toContain(
      "You can view this sheet, filter it for yourself, and copy cells. Members who can edit Q1 planning can change your role.",
    );
    expect(
      within(main).queryByRole("toolbar", { name: "Spreadsheet formatting and view controls" }),
    ).toBeNull();

    await act(async () => {
      fireEvent.click(within(bar).getByRole("button", { name: "Filter column" }));
    });
    fireEvent.change(within(main).getByRole("textbox", { name: "Filter column values" }), {
      target: { value: "Services" },
    });
    expect(within(main).getByTestId("sheets-filter-count").textContent).toBe("1 of 3 rows");
    // Typing over a cell does nothing for a viewer.
    fireEvent.keyDown(within(main).getByRole("grid"), { key: "7" });
    expect(screen.queryByTestId("sheet-cell-editor")).toBeNull();

    // Nothing of it left this window: no edit, and a viewer's place is never sent.
    await act(() => new Promise((resolve) => setTimeout(resolve, 150)));
    expect(zeke.docUpdates).toEqual([]);
    // (A viewer's place never leaves main: the session and the room keep it back.)
  }, 20_000);

  it("gives a commenter the line saying cell comments are on their way", async () => {
    const zeke = launch("comment");
    const { main } = await openSheet();
    const bar = within(main).getByTestId("sheets-role-bar");
    expect(bar.textContent).toContain("Can comment");
    expect(bar.textContent).toContain(
      "Cell comments are on their way in this release. Until they arrive you can view this sheet, filter it for yourself and copy cells.",
    );
    // A commenter's selection still shows to the others, without anything typed.
    await waitFor(() =>
      expect(cellsSent(zeke)).toMatchObject({ sheetId: "s-model", editing: null }),
    );
    expect(zeke.docUpdates).toEqual([]);
  }, 20_000);
});

describe("A role lowered mid-edit", () => {
  it("drops the cell being typed in, and shows the lowered role's grid", async () => {
    const zeke = launch();
    const { main } = await openSheet();
    fireEvent.doubleClick(cell("B1"));
    const editor = screen.getByTestId("sheet-cell-editor");
    fireEvent.change(editor, { target: { value: "999" } });

    act(() => zeke.pushDocSessionEvent({ kind: "state", state: lowered("comment") }));
    expect(screen.queryByTestId("sheet-cell-editor")).toBeNull();
    expect(cell("B1").textContent).toBe("741");
    expect(within(main).getByTestId("sheets-role-bar").textContent).toContain("Can comment");
    expect(zeke.docUpdates).toEqual([]);
  }, 20_000);

  it("never keeps an edit the room refused on screen: main's copy replaces the window's", async () => {
    const zeke = launch();
    const { main } = await openSheet();
    fireEvent.doubleClick(cell("B1"));
    const editor = screen.getByTestId("sheet-cell-editor");
    fireEvent.change(editor, { target: { value: "999" } });
    fireEvent.keyDown(editor, { key: "Enter" });
    await waitFor(() => expect(cell("B1").textContent).toBe("999"));
    expect(zeke.docUpdates.length).toBeGreaterThan(0);

    // Main dropped the refused edit and started over from the room's copy.
    act(() =>
      zeke.pushDocSessionEvent({
        kind: "snapshot",
        sessionId,
        update: fy27Snapshot,
        state: lowered("view"),
      }),
    );
    await waitFor(() => expect(cell("B1").textContent).toBe("741"));
    expect(within(main).getByTestId("sheets-role-bar").textContent).toContain("View only");
    // An edit made after, before the window heard, is never written.
    const updates = zeke.docUpdates.length;
    fireEvent.keyDown(within(main).getByRole("grid"), { key: "Delete" });
    expect(zeke.docUpdates).toHaveLength(updates);
  }, 20_000);
});
