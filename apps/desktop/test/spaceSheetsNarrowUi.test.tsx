// @vitest-environment jsdom
import { workbookToYjsUpdate } from "@zeke/doc-format/workbookEditing";
import {
  type StudioSheetCellAlign,
  type StudioSheetsWorkbook,
  studioSheetsSchemaVersion,
} from "@zeke/shared/studioSheets";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocEncoded } from "../src/docsIpc.ts";
import { App } from "../src/renderer/App.tsx";
import { StudioSheetsToolbar } from "../src/renderer/components/studio/studio-sheets-toolbar.tsx";
import {
  channelsView,
  docsNav,
  engineDocs,
  installEditorShims,
  oneAccount,
  openDocsSidebar,
  workspacesAs,
} from "./docsFixtures.tsx";
import { fakeDoc } from "./fakeDocs.ts";
import { adaSpaces, fakeSpaceDetails, fakeSpaceSummary } from "./fakeSpaces.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";
import { stubWindowWidth } from "./windowWidth.ts";

/**
 * A Space workbook in a narrow window (#455, F31): under 1,180 px the
 * header's faces fold to the first and +N, History moves into ⋯ (for
 * who may edit only) and the toolbar's alignment folds into one menu;
 * under 1,100 px the Docs sidebar's toggle sits at the header's left.
 * The grid stays editable at any width.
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
const sessionId = "s-1";

const fy27Workbook: StudioSheetsWorkbook = {
  schemaVersion: studioSheetsSchemaVersion,
  sheets: [{ sheetId: "s-model", name: "Model", index: 0, cells: { A1: { input: "Team plan" } } }],
  charts: [],
};
const fy27Snapshot = workbookToYjsUpdate(fy27Workbook);

const launch = (role: DocEncoded["role"] = "edit") => {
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
    spaces: adaSpaces([fakeSpaceSummary(q1, "Q1 planning", { role, memberCount: 4 })]),
    spaceHomes: { [q1]: fakeSpaceDetails(q1, "Q1 planning", { role, createdBy: adaAccount.id }) },
    openDocSnapshot: (docId) => (docId === fy27.id ? fy27Snapshot : undefined),
  });
  render(<App />);
  return zeke;
};

const openSheet = async () => {
  const user = userEvent.setup();
  await openDocsSidebar(user);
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

const othersArrive = (zeke: ReturnType<typeof launch>) =>
  act(() => {
    zeke.pushDocSessionEvent({
      kind: "presence",
      sessionId,
      people: [
        { userId: adaAccount.id, name: "Ada Lovelace" },
        { userId: "u-priya", name: "Priya Raman" },
        { userId: "u-jonah", name: "Jonah Okafor" },
      ],
      cursorConnections: [],
    });
  });

describe.each([900, 740])("A Space workbook in a %i px window", (width) => {
  it("folds the faces, moves History into ⋯ and folds the alignment into a menu", async () => {
    stubWindowWidth(width);
    const zeke = launch();
    const { user, main } = await openSheet();
    othersArrive(zeke);

    const bar = header(main);
    expect(bar.firstElementChild).toBe(
      within(bar).getByRole("button", { name: "Show Docs sidebar" }),
    );
    const faces = within(bar).getByRole("list", {
      name: "Priya Raman and Jonah Okafor are here",
    });
    expect(faces.getAttribute("data-testid")).toBe("presence-collapsed");
    expect(faces.textContent).toContain("+1");

    expect(within(bar).queryByRole("button", { name: "History" })).toBeNull();
    await user.click(within(bar).getByRole("button", { name: "Sheet options" }));
    await user.click(await screen.findByRole("menuitem", { name: "History" }));
    expect(await screen.findByRole("complementary", { name: "History" })).toBeTruthy();

    const toolbar = within(main).getByRole("toolbar", {
      name: "Spreadsheet formatting and view controls",
    });
    expect(within(toolbar).queryByRole("button", { name: "Align left" })).toBeNull();
    for (const name of [
      "Undo",
      "Number format",
      "Bold",
      "Italic",
      "Freeze headers",
      "Filter column",
    ]) {
      expect(within(toolbar).getByRole("button", { name })).toBeTruthy();
    }
    await user.click(within(toolbar).getByRole("button", { name: "Align" }));
    const menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((choice) => choice.textContent),
    ).toEqual(["Align left", "Align center", "Align right"]);
  }, 20_000);

  it("offers a viewer no History, and Take a private copy shortened in the header and in ⋯", async () => {
    stubWindowWidth(width);
    launch("view");
    const { user, main } = await openSheet();
    const copy = within(header(main)).getByRole("button", { name: "Take a private copy" });
    expect(copy.textContent).toBe("Private copy");
    await user.click(within(header(main)).getByRole("button", { name: "Sheet options" }));
    await screen.findByRole("menuitem", { name: "Export a copy to XLSX" });
    expect(screen.queryByRole("menuitem", { name: "History" })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "Take a private copy to Studio" })).toBeTruthy();
  }, 20_000);
});

describe("The narrow Align menu", () => {
  it("applies the current alignment again, as for a selection of mixed cells", async () => {
    stubWindowWidth(900);
    const onSetAlign = vi.fn<(align: StudioSheetCellAlign) => void>();
    render(
      <StudioSheetsToolbar
        readOnly={false}
        saving={false}
        activeCell={{ input: "Team plan", style: { align: "center" } }}
        frozenRows={0}
        frozenCols={0}
        activeRow={0}
        activeCol={0}
        canUndo={false}
        canRedo={false}
        filterOpen={false}
        filterActive={false}
        chartsOpen={false}
        chartCount={0}
        formulaErrorCount={0}
        onUndo={() => undefined}
        onRedo={() => undefined}
        onApplyNumberFormat={() => undefined}
        onToggleBold={() => undefined}
        onToggleItalic={() => undefined}
        onSetAlign={onSetAlign}
        onSetFreeze={() => undefined}
        onToggleFilter={() => undefined}
        onToggleCharts={() => undefined}
      />,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Align" }));
    const current = await screen.findByRole("menuitem", { name: "Align center" });
    expect(current.hasAttribute("data-current")).toBe(true);
    await user.click(current);
    expect(onSetAlign).toHaveBeenCalledExactlyOnceWith("center");
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

describe("A Space workbook in a wide window", () => {
  it("keeps History, every face and the alignment buttons in place", async () => {
    stubWindowWidth(1_400);
    const zeke = launch();
    const { user, main } = await openSheet();
    othersArrive(zeke);
    const bar = header(main);
    expect(within(bar).queryByRole("button", { name: "Show Docs sidebar" })).toBeNull();
    expect(
      within(bar).getByRole("group", { name: "Priya Raman and Jonah Okafor are here" }).textContent,
    ).toBe("PJ");
    expect(within(bar).getByRole("button", { name: "History" })).toBeTruthy();
    await user.click(within(bar).getByRole("button", { name: "Sheet options" }));
    await screen.findByRole("menuitem", { name: "Export a copy to XLSX" });
    expect(screen.queryByRole("menuitem", { name: "History" })).toBeNull();
    await user.keyboard("{Escape}");
    const toolbar = within(main).getByRole("toolbar", {
      name: "Spreadsheet formatting and view controls",
    });
    expect(within(toolbar).getByRole("button", { name: "Align left" })).toBeTruthy();
    expect(within(toolbar).queryByRole("button", { name: "Align" })).toBeNull();
  }, 20_000);
});
