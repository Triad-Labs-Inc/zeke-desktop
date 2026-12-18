// @vitest-environment jsdom
import { workbookFromYjsUpdate, workbookToYjsUpdate } from "@zeke/doc-format/workbookEditing";
import type { StudioLibraryFile } from "@zeke/shared";
import { type StudioSheetsWorkbook, studioSheetsSchemaVersion } from "@zeke/shared/studioSheets";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { DocEncoded, DocSessionState } from "../src/docsIpc.ts";
import { App } from "../src/renderer/App.tsx";
import { StudioCopiedFromNote } from "../src/renderer/components/studio/studio-copied-from-note.tsx";
import { canTakePrivateCopyOf } from "../src/renderer/lib/studioPrivateCopy.ts";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import type {
  StudioPrivateCopyAnswer,
  StudioPrivateCopyRequest,
} from "../src/studioPrivateCopyIpc.ts";
import {
  channelsView,
  docsNav,
  engineDocs,
  installEditorShims,
  oneAccount,
  openDocsPlace,
  workspacesAs,
} from "./docsFixtures.tsx";
import { fakeDoc } from "./fakeDocs.ts";
import { emptyStudioSnapshot } from "./fakeStudio.ts";
import { adaSpaces, fakeSpaceDetails, fakeSpaceSummary } from "./fakeSpaces.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";

/**
 * "Take a private copy" of a Space workbook into Studio (#439): offered to
 * everyone who can open the sheet, from the ⋯ and a viewer's or
 * commenter's line; it sends the window's Yjs copy to main, says it is
 * saving, then saved with Open in Studio (which opens the copy there), or
 * why not with Try again. Nothing reaches the sheet or its room.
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
const sheetId = "d-fy27";
const copyFileId = "f-private-copy";

const workbook: StudioSheetsWorkbook = {
  schemaVersion: studioSheetsSchemaVersion,
  sheets: [
    {
      sheetId: "s-model",
      name: "Model",
      index: 0,
      cells: { A1: { input: "Live 741" }, A2: { input: '=A1&"!"' } },
    },
  ],
  charts: [],
};

type Role = DocEncoded["role"];

/** The copy as Studio's library lists it once main saved it. */
const copyFile: StudioLibraryFile = {
  fileId: copyFileId,
  sourceChatId: null,
  sourceChatTitle: null,
  origin: "generated",
  relativePath: "FY27-revenue-model.sheets.json",
  storagePath: `library/${copyFileId}/current/FY27-revenue-model.sheets.json`,
  originalPath: null,
  displayName: "FY27-revenue-model.sheets.json",
  mimeType: "application/json",
  sizeBytes: 4096,
  latestVersionId: "v-1",
  createdAt: "2026-12-18T12:00:00Z",
  updatedAt: "2026-12-18T12:00:00Z",
  deletedAt: null,
};

const launch = (
  role: Role,
  options: {
    readonly answer?: () => Promise<StudioPrivateCopyAnswer>;
    readonly snapshot?: Uint8Array;
    readonly openState?: (base: DocSessionState) => DocSessionState;
  } = {},
) => {
  const requests: Array<StudioPrivateCopyRequest> = [];
  const sheet = fakeDoc(sheetId, "FY27 revenue model", {
    kind: "sheets",
    spaceId: q1,
    isShared: true,
    role,
    isOwner: false,
    ownerId: "grace-id",
    ownerName: "Grace Hopper",
  });
  const members = [
    { userId: adaAccount.id, name: "Ada Lovelace", image: null, role },
    { userId: "grace-id", name: "Grace Hopper", image: null, role: "edit" as const },
  ];
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    docs: engineDocs([sheet]),
    spaces: adaSpaces([
      fakeSpaceSummary(q1, "Q1 planning", { createdBy: "grace-id", role, memberCount: 2 }),
    ]),
    spaceHomes: {
      [q1]: fakeSpaceDetails(q1, "Q1 planning", { createdBy: "grace-id", role, members }),
    },
    openDocSnapshot: (id) =>
      id === sheetId ? (options.snapshot ?? workbookToYjsUpdate(workbook)) : undefined,
    ...(options.openState === undefined ? {} : { openState: options.openState }),
    studioSnapshot: { ...emptyStudioSnapshot(), libraryFiles: [copyFile] },
    studioPrivateCopyHandlers: {
      takeStudioPrivateCopy: (request) => {
        requests.push(request);
        return (
          options.answer?.() ??
          Promise.resolve({
            status: "saved",
            fileId: copyFileId,
            displayName: "FY27-revenue-model.sheets.json",
          })
        );
      },
    },
  });
  render(<App />);
  return { zeke, requests };
};

const openSheet = async (grid = true) => {
  const user = userEvent.setup();
  await openDocsPlace(user);
  const spaces = within(docsNav()).getByRole("list", { name: "Spaces" });
  await user.click(within(spaces).getByRole("button", { name: /^Q1 planning/ }));
  const home = await screen.findByRole("main", { name: "Q1 planning" });
  await user.click(within(home).getByRole("button", { name: /FY27 revenue model/ }));
  const main = await screen.findByRole("main", { name: "FY27 revenue model" });
  if (grid) await within(main).findByRole("grid", { name: "Spreadsheet Model" });
  return { user, main };
};

const header = (main: HTMLElement) => {
  const found = main.querySelector("header");
  if (found === null) throw new Error("No header");
  return found;
};

const openMenu = async (user: ReturnType<typeof userEvent.setup>, main: HTMLElement) => {
  await user.click(within(header(main)).getByRole("button", { name: "Sheet options" }));
  return screen.findByRole("menuitem", { name: "Take a private copy" });
};

const isDisabled = (item: HTMLElement) =>
  item.getAttribute("aria-disabled") === "true" || item.hasAttribute("data-disabled");

/** The docs calls that write to a doc, its room or its Space. */
const writes = (zeke: ReturnType<typeof launch>["zeke"]) =>
  zeke.docCalls.filter(
    (call) =>
      !/^(docs|openDoc|getDocDetails|calculateWorkbook|listDocVersions|listDocComments)$/.test(
        call.name,
      ),
  );

describe("Take a private copy of a Space sheet", () => {
  it.each(["edit", "comment", "view"] as const)(
    "saves the %s role's copy into Studio, says so, and Open in Studio opens it there",
    async (role) => {
      const { zeke, requests } = launch(role);
      const { user, main } = await openSheet();
      const writesBefore = writes(zeke).length;
      const item = await openMenu(user, main);
      expect(isDisabled(item)).toBe(false);
      expect(item.textContent).toBe("Take a private copy");
      await user.click(item);

      expect(
        await within(main).findByText(
          "Saved a private copy to Studio. Only you can see it, and changes to it stay out of this sheet.",
        ),
      ).toBeTruthy();
      expect(requests).toHaveLength(1);
      const sent = requests[0]!;
      expect(sent.expectedScope.accountId).toBe(adaAccount.id);
      expect(sent.expectedScope.workspaceId).not.toBe("");
      expect(sent.docId).toBe(sheetId);
      expect(sent.docKind).toBe("sheets");
      expect(sent.title).toBe("FY27 revenue model");
      expect(sent.spaceId).toBe(q1);
      expect(sent.spaceName).toBe("Q1 planning");
      // The window's own copy, as it is: inputs and formulas, no values.
      const copied = workbookFromYjsUpdate(sent.state);
      expect(copied.sheets[0]?.cells["A1"]?.input).toBe("Live 741");
      expect(copied.sheets[0]?.cells["A2"]?.input).toBe('=A1&"!"');

      // Nothing reached the sheet, its room or its Space.
      expect(zeke.docUpdates).toHaveLength(0);
      expect(writes(zeke)).toHaveLength(writesBefore);

      await user.click(within(main).getByRole("button", { name: "Open in Studio" }));
      await waitFor(() => {
        const studio = studioStore.getState();
        expect(studio.activeView).toBe("files");
        expect(studio.previewTarget?.fileId).toBe(copyFileId);
      });
      await waitFor(() =>
        expect(screen.queryByRole("main", { name: "FY27 revenue model" })).toBeNull(),
      );
    },
    20_000,
  );

  it.each(["comment", "view"] as const)(
    "offers the %s role a copy from its line too",
    async (role) => {
      const { requests } = launch(role);
      const { user, main } = await openSheet();
      const line = within(main).getByTestId("sheets-role-bar");
      await user.click(within(line).getByRole("button", { name: "Take a private copy" }));
      await waitFor(() => expect(requests).toHaveLength(1));
      expect(await within(main).findByRole("button", { name: "Open in Studio" })).toBeTruthy();
    },
    20_000,
  );

  it("says it is saving, then why it was not saved, with Try again", async () => {
    let answers = 0;
    const saving = Promise.withResolvers<StudioPrivateCopyAnswer>();
    const { requests } = launch("view", {
      answer: () => {
        answers += 1;
        return answers === 1
          ? saving.promise
          : Promise.resolve({ status: "saved", fileId: copyFileId, displayName: "x" });
      },
    });
    const { user, main } = await openSheet();
    await user.click(await openMenu(user, main));
    expect(
      await within(main).findByText("Saving a private copy of this sheet to Studio…"),
    ).toBeTruthy();
    // Not offered twice while one saves.
    expect(isDisabled(await openMenu(user, main))).toBe(true);
    await user.keyboard("{Escape}");

    saving.resolve({
      status: "failed",
      reason: "failed",
      message:
        "The private copy couldn't be saved. Nothing was added to Studio. Try again in a moment.",
    });
    const said = await within(main).findByText(
      "The private copy couldn't be saved. Nothing was added to Studio. Try again in a moment.",
    );
    expect(said.getAttribute("role")).toBe("alert");
    expect(within(main).queryByRole("button", { name: "Open in Studio" })).toBeNull();
    await user.click(within(main).getByRole("button", { name: "Try again" }));
    expect(await within(main).findByRole("button", { name: "Open in Studio" })).toBeTruthy();
    expect(requests).toHaveLength(2);
    await user.click(within(main).getByRole("button", { name: "Dismiss" }));
    expect(within(main).queryByRole("button", { name: "Open in Studio" })).toBeNull();
  }, 20_000);

  it("offers no Try again when trying again cannot help", async () => {
    launch("edit", {
      answer: () =>
        Promise.resolve({
          status: "failed",
          reason: "not-copyable",
          message: "This sheet can't be copied into Studio.",
        }),
    });
    const { user, main } = await openSheet();
    await user.click(await openMenu(user, main));
    expect(await within(main).findByText("This sheet can't be copied into Studio.")).toBeTruthy();
    expect(within(main).queryByRole("button", { name: "Try again" })).toBeNull();
  }, 20_000);

  it("is not offered for a sheet with nothing in it, or in a format this app can't read", async () => {
    const { requests } = launch("edit", { snapshot: Y.encodeStateAsUpdate(new Y.Doc()) });
    const { user, main } = await openSheet(false);
    await within(main).findByText("This sheet has nothing in it.");
    const item = await openMenu(user, main);
    expect(isDisabled(item)).toBe(true);
    await user.keyboard("{Escape}");
    expect(requests).toHaveLength(0);
    cleanup();

    const unsupported = launch("view", {
      openState: (base) => ({ ...base, unsupportedFormat: true }),
    });
    const opened = await openSheet(false);
    expect(isDisabled(await openMenu(opened.user, opened.main))).toBe(true);
    expect(unsupported.requests).toHaveLength(0);
  }, 20_000);
});

const sessionState = (overrides: Partial<DocSessionState> = {}): DocSessionState => ({
  sessionId: "s-1",
  accountId: "a",
  workspaceId: "w",
  docId: sheetId,
  status: "live",
  role: "view",
  canEdit: false,
  unsupportedFormat: false,
  synced: true,
  unsentCount: 0,
  unsentConflict: null,
  hasUnsentRescue: false,
  problem: null,
  sizeLimit: "under",
  ...overrides,
});

describe("When a private copy can be taken", () => {
  it("is open and readable to every role, with something in it, for sheets only", () => {
    for (const role of ["view", "comment", "edit"] as const) {
      expect(canTakePrivateCopyOf("sheets", sessionState({ role }), true)).toBe(true);
    }
    expect(
      canTakePrivateCopyOf("sheets", sessionState({ status: "offline", synced: false }), true),
    ).toBe(true);
    expect(canTakePrivateCopyOf("sheets", null, true)).toBe(false);
    expect(canTakePrivateCopyOf("sheets", sessionState({ status: "connecting" }), true)).toBe(
      false,
    );
    expect(canTakePrivateCopyOf("sheets", sessionState({ status: "access-ended" }), true)).toBe(
      false,
    );
    expect(canTakePrivateCopyOf("sheets", sessionState({ status: "deleted" }), true)).toBe(false);
    expect(canTakePrivateCopyOf("sheets", sessionState({ unsupportedFormat: true }), true)).toBe(
      false,
    );
    expect(canTakePrivateCopyOf("sheets", sessionState(), false)).toBe(false);
    // Decks and prose docs are copied in later releases.
    expect(canTakePrivateCopyOf("slides", sessionState(), true)).toBe(false);
    expect(canTakePrivateCopyOf("doc", sessionState(), true)).toBe(false);
  });
});

describe("A private copy in Studio", () => {
  const scope = { accountId: adaAccount.id, workspaceId: "w-1" };

  it("says where it was copied from, from this computer's record", async () => {
    const asked: Array<unknown> = [];
    render(
      <StudioCopiedFromNote
        fileId={copyFileId}
        scope={scope}
        api={{
          getStudioCopiedFrom: (request) => {
            asked.push(request);
            return Promise.resolve({
              docId: sheetId,
              spaceId: q1,
              spaceName: "Q1 planning",
              title: "FY27 revenue model",
              copiedAt: "2026-12-18T12:00:00.000Z",
            });
          },
        }}
      />,
    );
    const note = await screen.findByTestId("studio-copied-from-note");
    expect(note.textContent).toMatch(
      /^A private copy of "FY27 revenue model" in Q1 planning, taken .+\. Changes here stay in Studio\.$/,
    );
    expect(asked).toEqual([{ fileId: copyFileId, expectedScope: scope }]);
  });

  it("says nothing for a file that is not a copy", async () => {
    let asked = 0;
    render(
      <StudioCopiedFromNote
        fileId={copyFileId}
        scope={scope}
        api={{
          getStudioCopiedFrom: () => {
            asked += 1;
            return Promise.resolve(null);
          },
        }}
      />,
    );
    await waitFor(() => expect(asked).toBe(1));
    expect(screen.queryByTestId("studio-copied-from-note")).toBeNull();
  });
});
