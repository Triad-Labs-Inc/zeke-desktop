// @vitest-environment jsdom
import { workbookToYjsUpdate } from "@zeke/doc-format/workbookEditing";
import { type StudioSheetsWorkbook, studioSheetsSchemaVersion } from "@zeke/shared/studioSheets";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocSessionState } from "../src/docsIpc.ts";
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
 * A Space workbook's states (#454, boards C19 to C21, D23 and D25), all
 * in "sheet" words: the header's live save word, offline, access removed
 * with edits to rescue over a dimmed toolbar or with nothing to keep, and
 * the size limit's warning and its end.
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

const fy27Workbook: StudioSheetsWorkbook = {
  schemaVersion: studioSheetsSchemaVersion,
  sheets: [{ sheetId: "s-model", name: "Model", index: 0, cells: { B1: { input: "741" } } }],
  charts: [],
};
const fy27Snapshot = workbookToYjsUpdate(fy27Workbook);

const launch = (docId: string) => {
  const fy27 = fakeDoc(docId, "FY27 revenue model", {
    kind: "sheets",
    spaceId: q1,
    isShared: true,
  });
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    docs: engineDocs([fy27]),
    spaces: adaSpaces([fakeSpaceSummary(q1, "Q1 planning", { memberCount: 4 })]),
    spaceHomes: { [q1]: fakeSpaceDetails(q1, "Q1 planning", { createdBy: adaAccount.id }) },
    openDocSnapshot: (id) => (id === fy27.id ? fy27Snapshot : undefined),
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

const stateOf =
  (docId: string) =>
  (changes: Partial<DocSessionState> = {}): DocSessionState => ({
    sessionId: "s-1",
    accountId: adaAccount.id,
    workspaceId: engineId,
    docId,
    status: "live",
    role: "edit",
    canEdit: true,
    unsupportedFormat: false,
    synced: true,
    unsentCount: 0,
    unsentConflict: null,
    hasUnsentRescue: false,
    problem: null,
    sizeLimit: "under",
    ...changes,
  });

const push = (zeke: ReturnType<typeof stubZeke>, state: DocSessionState) =>
  act(() => zeke.pushDocSessionEvent({ kind: "state", state }));

const header = (main: HTMLElement) => {
  const found = main.querySelector("header");
  if (found === null) throw new Error("No header");
  return found;
};

describe("The sheet's live save word (D23)", () => {
  it("says Saved, Saving…, Offline and Not saved in the header", async () => {
    const zeke = launch("d-word");
    const { main } = await openSheet();
    const state = stateOf("d-word");
    push(zeke, state());
    expect(within(header(main)).getByText("Saved")).toBeTruthy();
    push(zeke, state({ unsentCount: 2 }));
    expect(within(header(main)).getByText("Saving…")).toBeTruthy();
    push(zeke, state({ status: "offline", unsentCount: 2 }));
    expect(within(header(main)).getByText(/^Offline/)).toBeTruthy();
    push(zeke, state({ unsentCount: 1, sizeLimit: "reached", canEdit: false }));
    expect(within(header(main)).getByText("Not saved")).toBeTruthy();
  }, 20_000);
});

describe("A sheet offline (C19)", () => {
  it("says so in the header's status line, with the edits waiting, and fades the faces", async () => {
    const zeke = launch("d-offline");
    const { main } = await openSheet();
    const state = stateOf("d-offline");
    const banner =
      "You're offline. Edits to this sheet are kept on this computer and sync when Zeke reconnects.";
    const status = () => header(main).querySelector("p.flex")?.textContent;
    push(zeke, state({ status: "offline", unsentCount: 3 }));
    expect(status()).toBe("Q1 planning · Offline · 3 edits will save when you reconnect");
    expect(within(header(main)).getByText(/^Offline · 3 edits/).className).toContain(
      "text-mention",
    );
    // C19a: no banner, and the save word does not say it twice.
    expect(within(main).queryByText(banner)).toBeNull();
    expect(within(header(main)).queryByText("Offline")).toBeNull();
    const faces = header(main).querySelector(".opacity-40");
    expect(faces).not.toBeNull();
    push(zeke, state({ status: "offline", unsentCount: 1 }));
    expect(status()).toBe("Q1 planning · Offline · 1 edit will save when you reconnect");
    push(zeke, state({ status: "offline" }));
    expect(status()).toBe("Q1 planning · Offline");
    // C19b: coming back.
    push(zeke, state({ status: "connecting", unsentCount: 3 }));
    expect(status()).toBe("Q1 planning · Reconnecting… · 3 edits waiting to save");
    expect(within(main).queryByText(banner)).toBeNull();
    push(zeke, state());
    expect(status()).toMatch(/^Q1 planning · Edited /);
    expect(header(main).querySelector(".opacity-40")).toBeNull();
  }, 20_000);
});

describe("Access removed while a sheet is open (C20)", () => {
  it("offers to save unsaved edits as a new private sheet over a dimmed toolbar", async () => {
    const zeke = launch("d-rescue");
    const { user, main } = await openSheet();
    push(
      zeke,
      stateOf("d-rescue")({
        status: "access-ended",
        canEdit: false,
        unsentCount: 2,
        hasUnsentRescue: true,
      }),
    );
    const banner = await within(main).findByRole("alert");
    // C20a: a bold heading, the words, and the buttons on the right.
    expect(
      within(banner).getByText("You no longer have access to this sheet.").className,
    ).toContain("font-semibold");
    expect(banner.textContent).toContain(
      "The edits you made while offline couldn't be saved to it. They are kept on this computer.",
    );
    expect(banner.textContent).not.toContain("doc");
    within(banner).getByRole("button", { name: "Discard" });
    // The grid stays to read, its toolbar dimmed under the banner and out of reach.
    const toolbar = within(main).getByRole("toolbar");
    const dimmed = within(main).getByTestId("sheets-toolbar-dimmed");
    expect(dimmed.contains(toolbar)).toBe(true);
    expect(dimmed.hasAttribute("inert")).toBe(true);
    expect(banner.compareDocumentPosition(toolbar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await user.click(within(banner).getByRole("button", { name: "Save as a new private sheet" }));
    expect(zeke.docCalls.find((call) => call.name === "saveUnsentDocCopy")?.args).toEqual([
      adaAccount.id,
      engineId,
      "d-rescue",
      "FY27 revenue model",
    ]);
  }, 20_000);

  it("discards them and shows only that access was removed", async () => {
    const zeke = launch("d-discard");
    const { user, main } = await openSheet();
    const state = stateOf("d-discard");
    push(
      zeke,
      state({ status: "access-ended", canEdit: false, unsentCount: 1, hasUnsentRescue: true }),
    );
    const banner = await within(main).findByRole("alert");
    await user.click(within(banner).getByRole("button", { name: "Discard" }));
    expect(zeke.docCalls.some((call) => call.name === "discardUnsentDocUpdates")).toBe(true);
    // Main forgot them: nothing is left to keep.
    push(zeke, state({ status: "access-ended", canEdit: false }));
    await within(main).findByRole("heading", { name: "You no longer have access to this sheet" });
    expect(within(main).queryByRole("grid")).toBeNull();
    expect(within(main).queryByRole("toolbar")).toBeNull();
  }, 20_000);

  it("shows the plain access-removed page with nothing to keep", async () => {
    const zeke = launch("d-gone");
    const { main } = await openSheet();
    push(zeke, stateOf("d-gone")({ status: "access-ended", canEdit: false }));
    await within(main).findByRole("heading", { name: "You no longer have access to this sheet" });
    expect(
      within(main).getByText("Pick another document in the sidebar, or start a new one."),
    ).toBeTruthy();
    expect(within(main).queryByRole("grid")).toBeNull();
    expect(within(main).queryByRole("toolbar")).toBeNull();
    // C20b: the header keeps the name and Space, with nothing at its right.
    expect(within(header(main)).getByText("FY27 revenue model")).toBeTruthy();
    expect(header(main).textContent).toContain("Q1 planning");
    expect(within(header(main)).queryByRole("button")).toBeNull();
  }, 20_000);

  it("never offers a lowered role's refused edits to rescue: they are dropped", async () => {
    const zeke = launch("d-lowered");
    const { main } = await openSheet();
    // As the session says it while it drops them: no conflict, no problem.
    push(zeke, stateOf("d-lowered")({ role: "view", canEdit: false, unsentCount: 1 }));
    expect(within(main).queryByRole("button", { name: "Save as a new private sheet" })).toBeNull();
    expect(within(main).queryByText(/Your unsent edits are kept/)).toBeNull();
    expect(within(main).getByTestId("sheets-role-bar").textContent).toContain("View only");
  }, 20_000);

  it("offers to rescue edits made offline that no longer fit the sheet's size limit", async () => {
    const zeke = launch("d-offline-large");
    const { main } = await openSheet();
    push(
      zeke,
      stateOf("d-offline-large")({
        canEdit: false,
        unsentCount: 3,
        unsentConflict: "too-large",
        sizeLimit: "reached",
        problem: "This sheet has reached its size limit. New edits can't be saved.",
      }),
    );
    const banner = await within(main).findByRole("alert");
    expect(banner.textContent).toContain(
      "This sheet has reached its size limit.The edits you made while offline couldn't be saved to it.",
    );
    within(banner).getByRole("button", { name: "Save as a new private sheet" });
    within(banner).getByRole("button", { name: "Discard" });
  }, 20_000);
});

describe("A sheet's size limit (C21, D25)", () => {
  it("warns once at 80%, and stays dismissed for the session", async () => {
    const zeke = launch("d-near");
    const { user, main } = await openSheet();
    const state = stateOf("d-near");
    const warning = "This sheet is nearly at its size limit.";
    push(zeke, state({ sizeLimit: "near" }));
    // D25: a "Nearly full" chip, the bold sentence and the advice, on the warm bar.
    const bar = within(main).getByText(warning).closest("[role=status]");
    if (!(bar instanceof HTMLElement)) throw new Error("No size bar");
    expect(bar.className).toContain("bg-thread-tint");
    expect(within(bar).getByText("Nearly full")).toBeTruthy();
    expect(bar.textContent).toContain(
      "Deleting sheets you no longer need, or old imported data, will make room.",
    );
    await user.click(within(main).getByRole("button", { name: "Dismiss" }));
    expect(within(main).queryByText(warning)).toBeNull();
    push(zeke, state({ sizeLimit: "near", unsentCount: 1 }));
    push(zeke, state({ sizeLimit: "near" }));
    expect(within(main).queryByText(warning)).toBeNull();
    // Opened again in this session: still dismissed.
    cleanup();
    const again = launch("d-near");
    const reopened = await openSheet();
    act(() => again.pushDocSessionEvent({ kind: "state", state: state({ sizeLimit: "near" }) }));
    expect(within(reopened.main).queryByText(warning)).toBeNull();
  }, 20_000);

  it("says the sheet reached its limit, and the grid takes no new edits", async () => {
    const zeke = launch("d-full");
    const { main } = await openSheet();
    push(
      zeke,
      stateOf("d-full")({
        sizeLimit: "reached",
        canEdit: false,
        problem: "This sheet has reached its size limit. New edits can't be saved.",
      }),
    );
    const alert = await within(main).findByRole("alert");
    expect(alert.textContent).toBe(
      "This sheet has reached its size limit. New edits can't be saved.You can still read and export it.",
    );
    // C21b: the toolbar dims, out of reach.
    const dimmed = within(main).getByTestId("sheets-toolbar-dimmed");
    expect(dimmed.contains(within(main).getByRole("toolbar"))).toBe(true);
    const updates = zeke.docUpdates.length;
    const grid = within(main).getByRole("grid");
    act(() => {
      grid.focus();
    });
    await userEvent.setup().keyboard("{Delete}");
    await waitFor(() => expect(zeke.docUpdates).toHaveLength(updates));
  }, 20_000);
});
