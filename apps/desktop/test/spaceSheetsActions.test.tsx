// @vitest-environment jsdom
import { workbookToYjsUpdate } from "@zeke/doc-format/workbookEditing";
import { type StudioSheetsWorkbook, studioSheetsSchemaVersion } from "@zeke/shared/studioSheets";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocEncoded } from "../src/docsIpc.ts";
import { App } from "../src/renderer/App.tsx";
import type { WorkbookExportRequest } from "../src/workbookIpc.ts";
import {
  channelsView,
  docsNav,
  engineDocs,
  installEditorShims,
  oneAccount,
  openDocsPlace,
  workspacesAs,
} from "./docsFixtures.tsx";
import { fakeDoc, fakeVersion } from "./fakeDocs.ts";
import { adaSpaces, fakeSpaceDetails, fakeSpaceSummary } from "./fakeSpaces.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";

/**
 * A workbook's header actions (#454, AC6 to AC8; boards D23, D25, A7):
 * History for editors only, a version previewed read-only in the grid and
 * opened as a new private sheet; the ⋯ for each role (Export to XLSX and
 * CSV, Take a private copy, Move, Make private, Delete); and a private
 * sheet outside a Space, with "Move to a Space" where Share would be and
 * no sharing at all.
 */

installDialogShims();
installEditorShims();

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const q1 = "60000000-0000-4000-8000-000000000001";
const board = "60000000-0000-4000-8000-000000000002";
const sheetId = "d-fy27";

const workbookOf = (b1: string): StudioSheetsWorkbook => ({
  schemaVersion: studioSheetsSchemaVersion,
  sheets: [{ sheetId: "s-model", name: "Model", index: 0, cells: { A1: { input: b1 } } }],
  charts: [],
});
const liveSnapshot = workbookToYjsUpdate(workbookOf("Live 741"));
const base64Of = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const kept = fakeVersion(
  "50000000-0000-4000-8000-000000000001",
  sheetId,
  1,
  base64Of(workbookToYjsUpdate(workbookOf("Kept 500"))),
  { title: "FY27 revenue model", createdAt: "2026-12-10T08:15:00.000Z" },
);

type Person = "owner" | "editor" | "commenter" | "viewer" | "creator";

/** The sheet as each person sees it: its owner, or someone with a Space role. */
const sheetFor = (person: Person): DocEncoded => {
  const role: DocEncoded["role"] =
    person === "commenter" ? "comment" : person === "viewer" ? "view" : "edit";
  return fakeDoc(sheetId, "FY27 revenue model", {
    kind: "sheets",
    spaceId: q1,
    isShared: true,
    role,
    ...(person === "owner"
      ? {}
      : { isOwner: false, ownerId: "grace-id", ownerName: "Grace Hopper" }),
  });
};

const launch = (person: Person, options: Parameters<typeof stubZeke>[0] = {}) => {
  const sheet = sheetFor(person);
  const spaceRole = sheet.role;
  // Ada made the Space only as its "creator"; Grace, who owns the sheet, is a member.
  const createdBy = person === "creator" ? adaAccount.id : "grace-id";
  const members = [
    { userId: adaAccount.id, name: "Ada Lovelace", image: null, role: spaceRole },
    { userId: "grace-id", name: "Grace Hopper", image: null, role: "edit" as const },
  ];
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    docs: engineDocs([sheet]),
    spaces: adaSpaces([
      fakeSpaceSummary(q1, "Q1 planning", { createdBy, role: spaceRole, memberCount: 2 }),
      fakeSpaceSummary(board, "Board materials", { role: "edit" }),
    ]),
    spaceHomes: {
      [q1]: fakeSpaceDetails(q1, "Q1 planning", { createdBy, role: spaceRole, members }),
    },
    openDocSnapshot: (id) => (id === sheetId ? liveSnapshot : undefined),
    versions: [kept],
    ...options,
  });
  render(<App />);
  return zeke;
};

const openSheet = async () => {
  const user = userEvent.setup();
  await openDocsPlace(user);
  const spaces = within(docsNav()).getByRole("list", { name: "Spaces" });
  await user.click(within(spaces).getByRole("button", { name: /^Q1 planning/ }));
  const home = await screen.findByRole("main", { name: "Q1 planning" });
  await user.click(within(home).getByRole("button", { name: /FY27 revenue model/ }));
  const main = await screen.findByRole("main", { name: "FY27 revenue model" });
  await within(main).findByRole("grid", { name: "Spreadsheet Model" });
  return { user, main };
};

const header = (main: HTMLElement) => {
  const found = main.querySelector("header");
  if (found === null) throw new Error("No header");
  return found;
};

const menuItems = async (user: ReturnType<typeof userEvent.setup>, main: HTMLElement) => {
  await user.click(within(header(main)).getByRole("button", { name: "Sheet options" }));
  const menu = await screen.findByRole("menu");
  return within(menu)
    .getAllByRole("menuitem")
    .map((item) => ({
      name: item.getAttribute("aria-label") ?? item.textContent,
      disabled: item.getAttribute("aria-disabled") === "true" || item.hasAttribute("data-disabled"),
    }));
};

const everyoneCanOpen = [
  { name: "Export a copy to XLSX", disabled: false },
  { name: "Export a copy to CSV", disabled: false },
  { name: "Take a private copy to Studio", disabled: false },
];

describe("The sheet's ⋯ for each role (D25)", () => {
  it.each([
    [
      "owner",
      [
        ...everyoneCanOpen,
        { name: "Move to another Space…", disabled: false },
        { name: "Make private", disabled: false },
        { name: "Delete sheet", disabled: false },
      ],
    ],
    ["editor", everyoneCanOpen],
    ["commenter", everyoneCanOpen],
    ["viewer", everyoneCanOpen],
    ["creator", [...everyoneCanOpen, { name: "Delete sheet", disabled: false }]],
  ] as const)(
    "offers the %s what they may do",
    async (person, expected) => {
      launch(person);
      const { user, main } = await openSheet();
      await waitFor(async () => {
        // The Space's members load for its delete rule.
        expect(await menuItems(user, main)).toEqual(expected);
        await user.keyboard("{Escape}");
      });
    },
    20_000,
  );

  it("opens the move and Make private dialogs, and Delete's confirmation, for the owner", async () => {
    launch("owner");
    const { user, main } = await openSheet();
    await menuItems(user, main);
    await user.click(screen.getByRole("menuitem", { name: "Move to another Space…" }));
    expect(
      await screen.findByRole("dialog", { name: /Move “FY27 revenue model” to/ }),
    ).toBeTruthy();
    await user.keyboard("{Escape}");
    await menuItems(user, main);
    await user.click(screen.getByRole("menuitem", { name: "Make private" }));
    expect(
      await screen.findByRole("alertdialog", { name: "Make “FY27 revenue model” private?" }),
    ).toBeTruthy();
    await user.keyboard("{Escape}");
    await menuItems(user, main);
    await user.click(screen.getByRole("menuitem", { name: "Delete sheet" }));
    expect(
      await screen.findByRole("alertdialog", { name: /Delete “FY27 revenue model”/ }),
    ).toBeTruthy();
  }, 20_000);
});

describe("Export a copy (AC7)", () => {
  it.each(["owner", "editor", "commenter", "viewer"] as const)(
    "sends the %s's workbook to main as XLSX, and its open sheet as CSV",
    async (person) => {
      const requests: Array<WorkbookExportRequest> = [];
      launch(person, {
        exportWorkbookCopy: (request) => {
          requests.push(request);
          return { status: "saved", fileName: `FY27.${request.format}`, warnings: [] };
        },
      });
      const { user, main } = await openSheet();
      await menuItems(user, main);
      await user.click(screen.getByRole("menuitem", { name: "Export a copy to XLSX" }));
      await menuItems(user, main);
      await user.click(screen.getByRole("menuitem", { name: "Export a copy to CSV" }));
      await waitFor(() => expect(requests).toHaveLength(2));
      const [xlsx, csv] = requests;
      expect(xlsx?.format).toBe("xlsx");
      expect(xlsx?.title).toBe("FY27 revenue model");
      expect(xlsx?.sheetId).toBeUndefined();
      expect(xlsx?.workbook.sheets[0]?.cells["A1"]?.input).toBe("Live 741");
      expect(csv?.format).toBe("csv");
      expect(csv?.sheetId).toBe("s-model");
    },
    20_000,
  );

  it("says so calmly when the copy could not be saved", async () => {
    launch("editor", {
      exportWorkbookCopy: () => ({ status: "error", message: "Zeke could not export a copy." }),
    });
    const { user, main } = await openSheet();
    await menuItems(user, main);
    await user.click(screen.getByRole("menuitem", { name: "Export a copy to XLSX" }));
    expect(await within(main).findByText("Zeke could not export a copy.")).toBeTruthy();
    await user.click(within(main).getByRole("button", { name: "Dismiss" }));
    expect(within(main).queryByText("Zeke could not export a copy.")).toBeNull();
  }, 20_000);

  it("says what a saved copy left out, quietly, until dismissed", async () => {
    const leftOut = "This .xlsx copy doesn't include charts.";
    launch("editor", {
      exportWorkbookCopy: () => ({ status: "saved", fileName: "FY27.xlsx", warnings: [leftOut] }),
    });
    const { user, main } = await openSheet();
    await menuItems(user, main);
    await user.click(screen.getByRole("menuitem", { name: "Export a copy to XLSX" }));
    const said = await within(main).findByText(leftOut);
    expect(said.getAttribute("role")).toBe("status");
    expect(within(main).queryByRole("alert")).toBeNull();
    await user.click(within(main).getByRole("button", { name: "Dismiss" }));
    expect(within(main).queryByText(leftOut)).toBeNull();
  }, 20_000);

  it("says nothing after a copy saved whole", async () => {
    const saved: Array<string> = [];
    launch("editor", {
      exportWorkbookCopy: (request) => {
        saved.push(request.format);
        return { status: "saved", fileName: "FY27.xlsx", warnings: [] };
      },
    });
    const { user, main } = await openSheet();
    await menuItems(user, main);
    await user.click(screen.getByRole("menuitem", { name: "Export a copy to XLSX" }));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(within(main).queryByRole("button", { name: "Dismiss" })).toBeNull();
  }, 20_000);
});

describe("A sheet's History (AC6)", () => {
  it.each(["commenter", "viewer"] as const)(
    "is never offered to a %s",
    async (person) => {
      const zeke = launch(person);
      const { main } = await openSheet();
      expect(within(header(main)).queryByRole("button", { name: "History" })).toBeNull();
      expect(zeke.docCalls.some((call) => call.name === "listDocVersions")).toBe(false);
    },
    20_000,
  );

  it("previews a version read-only in the grid, goes back to current, and opens it as a new private sheet", async () => {
    const zeke = launch("editor");
    const { user, main } = await openSheet();
    await user.click(within(header(main)).getByRole("button", { name: "History" }));
    const panel = await screen.findByRole("complementary", { name: "History" });
    await user.click(await within(panel).findByRole("button", { name: /Version 1/ }));

    const version = await within(main).findByRole("region", {
      name: "Version of FY27 revenue model",
    });
    expect(await within(version).findByText("Kept 500")).toBeTruthy();
    expect(within(version).getByRole("grid", { name: "Spreadsheet Model" })).toBeTruthy();
    // Read-only: typing over a cell changes nothing, and nothing reaches the live workbook.
    await user.click(within(version).getByText("Kept 500"));
    await user.keyboard("Changed{Enter}");
    expect(within(version).getByText("Kept 500")).toBeTruthy();
    expect(within(version).queryByText("Changed")).toBeNull();
    expect(zeke.docUpdates).toHaveLength(0);
    const strip = within(main).getByRole("region", { name: "Older version" });

    await user.click(within(strip).getByRole("button", { name: "Back to current" }));
    expect(within(main).queryByRole("region", { name: "Older version" })).toBeNull();
    expect(within(main).getByText("Live 741")).toBeTruthy();

    await user.click(within(panel).getByRole("button", { name: /Version 1/ }));
    const again = await within(main).findByRole("region", { name: "Older version" });
    await user.click(within(again).getByRole("button", { name: "Open as a new sheet" }));
    await waitFor(() =>
      expect(zeke.docCalls.filter((call) => call.name === "copyDocVersion")).toHaveLength(1),
    );
    expect(zeke.docCalls.find((call) => call.name === "copyDocVersion")?.args.slice(2)).toEqual([
      sheetId,
      kept.id,
    ]);
    // The copy is a new private sheet of Ada's, opened in the grid; the live one is untouched.
    const copy = await screen.findByRole("main", { name: "FY27 revenue model (copy)" });
    expect(within(copy).queryByRole("button", { name: "Share" })).toBeNull();
    expect(zeke.docUpdates).toHaveLength(0);
  }, 20_000);
});

describe("A private sheet outside a Space (AC8, A7)", () => {
  it("is in Private with the sheet mark, opens in the grid, and offers Move to a Space with no sharing", async () => {
    const budget = fakeDoc("d-budget", "Budget", { kind: "sheets" });
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      docs: engineDocs([budget]),
      spaces: adaSpaces([fakeSpaceSummary(q1, "Q1 planning", { role: "edit" })]),
      openDocSnapshot: (id) => (id === budget.id ? liveSnapshot : undefined),
    });
    render(<App />);
    const user = userEvent.setup();
    await openDocsPlace(user);
    const privateList = within(docsNav()).getByRole("list", { name: "Private" });
    const row = within(privateList).getByRole("button", { name: "Budget" });
    expect(row.querySelector("svg")).toBeTruthy();
    await user.click(row);
    const main = await screen.findByRole("main", { name: "Budget" });
    await within(main).findByRole("grid", { name: "Spreadsheet Model" });

    const bar = within(header(main));
    expect(bar.queryByRole("button", { name: "Share" })).toBeNull();
    expect(bar.queryByText(/public link/i)).toBeNull();
    expect(bar.getByRole("button", { name: "History" })).toBeTruthy();
    // A7: private to you, with a lock, and how sheets are shared.
    expect(header(main).textContent).toContain("Private to you · Edited");
    expect(bar.getByText("Decks and sheets are shared by putting them in a Space.")).toBeTruthy();
    expect(bar.getByRole("button", { name: "Move to a Space" }).querySelector("svg")).toBeTruthy();
    const items = (await menuItems(user, main)).map((item) => item.name);
    expect(items).toEqual([
      "Export a copy to XLSX",
      "Export a copy to CSV",
      "Take a private copy to Studio",
      "Move to a Space…",
      "Delete sheet",
    ]);
    const menu = screen.getByRole("menu");
    expect(within(menu).getByRole("group", { name: "Export" })).toBeTruthy();
    expect(within(menu).getByRole("menuitem", { name: "Export a copy to XLSX" }).textContent).toBe(
      "XLSX.xlsx",
    );
    expect(within(menu).getAllByRole("separator")).toHaveLength(2);
    expect(items.some((name) => name !== null && /share|link|private$/i.test(name))).toBe(false);
    await user.keyboard("{Escape}");
    await user.click(bar.getByRole("button", { name: "Move to a Space" }));
    expect(await screen.findByRole("dialog", { name: "Move “Budget” to a Space" })).toBeTruthy();
  }, 20_000);
});
