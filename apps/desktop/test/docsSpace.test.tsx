// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { docsSidebarStorageKey } from "../src/renderer/lib/docsSidebarPreferences.ts";
import {
  channelsView,
  docsNav,
  engineDocs,
  engineId,
  installEditorShims,
  launch,
  leads,
  oneAccount,
  openDocsPlace,
  workspacesAs,
} from "./docsFixtures.tsx";
import { fakeDoc, fakeFolder } from "./fakeDocs.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";

installDialogShims();
installEditorShims();

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const notes = fakeDoc("d-notes", "My notes");
const shared = (id: string, title: string, extra: Parameters<typeof fakeDoc>[2] = {}) =>
  fakeDoc(id, title, { isOwner: false, isShared: true, ownerId: "u-grace", ...extra });

const section = (name: "Private" | "Shared in channels") =>
  within(docsNav()).getByRole("list", { name });
const rowTitles = (list: HTMLElement) =>
  within(list)
    .getAllByRole("button")
    .filter((button) => !button.hasAttribute("aria-haspopup"))
    .map((button) => button.textContent)
    .filter((text) => !/^\d+ more$/.test(text ?? ""));

describe("The Docs place", () => {
  it("sits after Inbox on the rail, lists Private and Shared, and closes the doc on leaving", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      docs: engineDocs([notes, shared("d-plan", "Hiring plan")]),
    });
    const user = userEvent.setup();
    render(<App />);
    const places = await screen.findByRole("navigation", { name: "Places" });
    const names = within(places)
      .getAllByRole("button")
      .map((button) => button.textContent);
    // Inbox, then Later, then Spaces.
    expect(names.indexOf("Later")).toBe(names.indexOf("Inbox") + 1);
    expect(names.indexOf("Spaces")).toBe(names.indexOf("Later") + 1);

    await openDocsPlace(user);
    expect(
      within(places).getByRole("button", { name: "Spaces" }).getAttribute("aria-current"),
    ).toBe("page");
    expect(rowTitles(section("Private"))).toEqual(["My notes"]);
    expect(rowTitles(section("Shared in channels"))).toEqual(["Hiring plan"]);
    expect(await screen.findByRole("main", { name: "Docs" })).toBeTruthy();

    await user.click(within(section("Private")).getByRole("button", { name: "My notes" }));
    await screen.findByRole("main", { name: "My notes" });
    expect(zeke.docCalls.filter((call) => call.name === "openDoc")).toEqual([
      { name: "openDoc", args: [adaAccount.id, engineId, "d-notes"] },
    ]);
    expect(
      within(section("Private"))
        .getByRole("button", { name: "My notes" })
        .getAttribute("aria-current"),
    ).toBe("page");

    await user.click(within(places).getByRole("button", { name: "Home" }));
    await waitFor(() => expect(zeke.closedDocSessions).toEqual(["s-1"]));
    expect(screen.queryByRole("navigation", { name: "Docs" })).toBeNull();

    // Back in Docs, the doc opens again: a session of its own.
    await openDocsPlace(user);
    await screen.findByRole("main", { name: "My notes" });
    expect(zeke.docCalls.filter((call) => call.name === "openDoc")).toHaveLength(2);
  });

  it("opens each section's newest doc from its heading, and a new doc from the foot", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      docs: engineDocs([shared("d-plan", "Hiring plan"), notes, fakeDoc("d-older", "Older notes")]),
    });
    const user = userEvent.setup();
    render(<App />);
    const nav = await openDocsPlace(user);
    await user.click(within(nav).getByRole("button", { name: "Private" }));
    await screen.findByRole("main", { name: "My notes" });
    await user.click(within(nav).getByRole("button", { name: "Shared in channels" }));
    await screen.findByRole("main", { name: "Hiring plan" });

    await user.click(within(sidebarOf()).getByRole("button", { name: "New doc" }));
    const title = await screen.findByRole("textbox", { name: "Title" });
    await waitFor(() => expect(document.activeElement).toBe(title));
    expect(zeke.docCalls.find((call) => call.name === "createDoc")?.args).toEqual([
      adaAccount.id,
      engineId,
      {},
    ]);
    expect(within(section("Private")).getByRole("button", { name: "Untitled" })).toBeTruthy();
  });
});

const sidebarOf = () => screen.getByRole("complementary", { name: "Workspace" });

/** Opens the search results for `words` from the title bar's Search, as Ctrl+Enter does. */
async function openSearchResults(user: ReturnType<typeof userEvent.setup>, words: string) {
  await user.click(await screen.findByRole("button", { name: "Search Analytical Engine" }));
  const dialog = await screen.findByRole("dialog", { name: "Search Analytical Engine" });
  await user.type(
    within(dialog).getByRole("combobox", { name: "Jump to a channel or person" }),
    words,
  );
  await user.keyboard("{Control>}{Enter}{/Control}");
  return screen.findByRole("main", { name: "Search results" });
}

describe("The Docs sidebar over search results", () => {
  it("leaves the results to open a doc or a new one", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      docs: engineDocs([notes]),
    });
    const user = userEvent.setup();
    render(<App />);
    await openDocsPlace(user);

    await openSearchResults(user, "kestrel");
    await user.click(within(section("Private")).getByRole("button", { name: "My notes" }));
    await screen.findByRole("main", { name: "My notes" });
    expect(screen.queryByRole("main", { name: "Search results" })).toBeNull();

    await openSearchResults(user, "kestrel");
    await user.click(within(sidebarOf()).getByRole("button", { name: "New doc" }));
    await screen.findByRole("main", { name: "Untitled" });
    expect(screen.queryByRole("main", { name: "Search results" })).toBeNull();
    expect(zeke.docCalls.filter((call) => call.name === "createDoc")).toHaveLength(1);
  });
});

describe("Private folders", () => {
  it("creates a folder and a doc in it, folds it (remembered), renames and deletes it", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      docs: engineDocs([notes]),
    });
    const user = userEvent.setup();
    const { unmount } = render(<App />);
    const nav = await openDocsPlace(user);

    await user.click(within(nav).getByRole("button", { name: "Add to Private" }));
    await user.click(await screen.findByRole("menuitem", { name: "New folder" }));
    const dialog = await screen.findByRole("dialog", { name: "New folder" });
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Board prep");
    await user.click(within(dialog).getByRole("button", { name: "Create folder" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "New folder" })).toBeNull());
    expect(zeke.docCalls.find((call) => call.name === "createDocFolder")?.args).toEqual([
      adaAccount.id,
      engineId,
      "Board prep",
    ]);
    const folder = within(nav).getByRole("button", { name: "Board prep" });
    expect(folder.getAttribute("aria-expanded")).toBe("true");

    // New doc in the folder: created there, and opened.
    await user.click(
      within(nav).getByRole("button", { name: "Options for the folder Board prep" }),
    );
    await user.click(await screen.findByRole("menuitem", { name: "New doc" }));
    await waitFor(() =>
      expect(
        within(within(nav).getByRole("list", { name: "Board prep" })).getByRole("button", {
          name: "Untitled",
        }),
      ).toBeTruthy(),
    );
    expect(zeke.docCalls.find((call) => call.name === "createDoc")?.args).toEqual([
      adaAccount.id,
      engineId,
      { folderId: "f-new-1" },
    ]);
    await waitFor(() =>
      expect(zeke.docCalls.filter((call) => call.name === "openDoc").at(-1)?.args[2]).toBe(
        "d-new-2",
      ),
    );

    // Folding is remembered on this computer, across a restart.
    await user.click(folder);
    expect(folder.getAttribute("aria-expanded")).toBe("false");
    expect(within(nav).queryByRole("list", { name: "Board prep" })).toBeNull();
    expect(
      JSON.parse(window.localStorage.getItem(docsSidebarStorageKey(adaAccount.id, engineId)) ?? ""),
    ).toEqual({ closedFolders: ["f-new-1"], closedChannels: [] });
    unmount();
    render(<App />);
    const again = await openDocsPlace(user);
    expect(
      within(again).getByRole("button", { name: "Board prep" }).getAttribute("aria-expanded"),
    ).toBe("false");

    await user.click(
      within(again).getByRole("button", { name: "Options for the folder Board prep" }),
    );
    await user.click(await screen.findByRole("menuitem", { name: "Rename" }));
    const rename = await screen.findByRole("dialog", { name: "Rename folder" });
    const field = within(rename).getByRole("textbox", { name: "Name" });
    await user.clear(field);
    await user.type(field, "Board{Enter}");
    await waitFor(() => expect(within(again).getByRole("button", { name: "Board" })).toBeTruthy());
    expect(zeke.docCalls.find((call) => call.name === "renameDocFolder")?.args).toEqual([
      adaAccount.id,
      engineId,
      "f-new-1",
      "Board",
    ]);

    await user.click(within(again).getByRole("button", { name: "Options for the folder Board" }));
    await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Delete the folder “Board”?" });
    expect(within(confirm).getByText("Its docs move to Private. No doc is deleted.")).toBeTruthy();
    await user.click(within(confirm).getByRole("button", { name: "Delete folder" }));
    await waitFor(() => expect(within(again).queryByRole("button", { name: "Board" })).toBeNull());
    // Its doc stays, at the top of Private.
    expect(rowTitles(section("Private"))).toEqual(["Untitled", "My notes"]);
  });

  it("moves a doc into a folder and out again from its menu", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      docs: engineDocs([notes], [fakeFolder("f-board", "Board prep")]),
    });
    const user = userEvent.setup();
    render(<App />);
    const nav = await openDocsPlace(user);

    await user.click(within(nav).getByRole("button", { name: "Options for My notes" }));
    await user.click(await screen.findByRole("menuitem", { name: "Move to folder" }));
    await user.click(await screen.findByRole("menuitem", { name: "Board prep" }));
    await waitFor(() =>
      expect(rowTitles(within(nav).getByRole("list", { name: "Board prep" }))).toEqual([
        "My notes",
      ]),
    );
    expect(zeke.docCalls.find((call) => call.name === "moveDoc")?.args).toEqual([
      adaAccount.id,
      engineId,
      "d-notes",
      "f-board",
    ]);

    await user.click(within(nav).getByRole("button", { name: "Options for My notes" }));
    await user.click(await screen.findByRole("menuitem", { name: "Move to folder" }));
    await user.click(await screen.findByRole("menuitem", { name: "Remove from folder" }));
    await waitFor(() =>
      expect(
        within(within(nav).getByRole("list", { name: "Board prep" })).queryAllByRole("button"),
      ).toEqual([]),
    );
    expect(zeke.docCalls.filter((call) => call.name === "moveDoc").at(-1)?.args[3]).toBeNull();
  });

  it("deletes a doc after a calm confirmation", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      docs: engineDocs([notes]),
    });
    const user = userEvent.setup();
    render(<App />);
    const nav = await openDocsPlace(user);
    await user.click(within(nav).getByRole("button", { name: "Options for My notes" }));
    await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Delete “My notes”?" });
    await user.click(within(confirm).getByRole("button", { name: "Delete doc" }));
    await waitFor(() => expect(within(nav).queryByRole("button", { name: "My notes" })).toBeNull());
    expect(zeke.docCalls.find((call) => call.name === "deleteDoc")?.args).toEqual([
      adaAccount.id,
      engineId,
      "d-notes",
    ]);
  });
});

describe("The Shared section", () => {
  const launchDocs = Array.from({ length: 7 }, (_, at) =>
    shared(`d-launch-${at}`, `Launch doc ${at + 1}`, { sharedChannelIds: [launch.id] }),
  );

  it("lists people-only docs first, then a group per channel, with N more", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      docs: engineDocs([
        shared("d-board", "January board update", { sharedChannelIds: [launch.id, leads.id] }),
        shared("d-plan", "Hiring plan"),
        ...launchDocs,
        // On a channel Ada can't see: shared with her directly.
        shared("d-other", "Other team notes", { sharedChannelIds: ["c-unknown"] }),
      ]),
    });
    const user = userEvent.setup();
    render(<App />);
    const nav = await openDocsPlace(user);
    const list = section("Shared in channels");
    const top = within(list)
      .getAllByRole("button")
      .filter((button) => !button.hasAttribute("aria-haspopup"))
      .map((button) => button.textContent);
    expect(top.slice(0, 4)).toEqual([
      "Hiring plan",
      "Other team notes",
      "launch",
      "January board update",
    ]);

    const launchGroup = within(nav).getByRole("button", { name: "launch" });
    const leadsGroup = within(nav).getByRole("button", { name: "eng-leads" });
    // Channel icons as in the channel list: a hash, and a lock for a private one.
    expect(launchGroup.querySelector("rect")).toBeNull();
    expect(leadsGroup.querySelector("rect")).not.toBeNull();
    // A doc shared with two channels shows under each.
    expect(rowTitles(within(nav).getByRole("list", { name: "eng-leads" }))).toEqual([
      "January board update",
    ]);
    const inLaunch = within(nav).getByRole("list", { name: "launch" });
    expect(rowTitles(inLaunch)).toHaveLength(5);
    await user.click(within(inLaunch).getByRole("button", { name: "3 more" }));
    expect(rowTitles(inLaunch)).toHaveLength(8);

    await user.click(launchGroup);
    expect(within(nav).queryByRole("list", { name: "launch" })).toBeNull();
    expect(
      JSON.parse(window.localStorage.getItem(docsSidebarStorageKey(adaAccount.id, engineId)) ?? ""),
    ).toEqual({ closedFolders: [], closedChannels: [launch.id] });
  });

  it("offers Rename only to editors and Delete only to the owner or an admin", async () => {
    const docs = engineDocs([
      shared("d-view", "Read me", { role: "view" }),
      shared("d-edit", "Edit me", { role: "edit" }),
      fakeDoc("d-mine", "Mine, shared", { isShared: true, sharedChannelIds: [launch.id] }),
    ]);
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      docs,
    });
    const user = userEvent.setup();
    const { unmount } = render(<App />);
    let nav = await openDocsPlace(user);
    expect(within(nav).queryByRole("button", { name: "Options for Read me" })).toBeNull();
    await user.click(within(nav).getByRole("button", { name: "Options for Edit me" }));
    expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent)).toEqual([
      "Rename",
    ]);
    await user.keyboard("{Escape}");
    // Folders are Private's: a Shared doc of one's own has no Move to folder.
    await user.click(within(nav).getByRole("button", { name: "Options for Mine, shared" }));
    expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent)).toEqual([
      "Rename",
      "Delete",
    ]);
    await user.keyboard("{Escape}");
    unmount();

    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      channels: channelsView(),
      docs,
    });
    render(<App />);
    nav = await openDocsPlace(user);
    await user.click(within(nav).getByRole("button", { name: "Options for Read me" }));
    expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent)).toEqual([
      "Delete",
    ]);
  });

  it("marks a doc with edits not synced yet", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      docs: engineDocs([notes, fakeDoc("d-other", "Other")], [], ["d-notes"]),
    });
    const user = userEvent.setup();
    render(<App />);
    const nav = await openDocsPlace(user);
    expect(within(nav).getByRole("button", { name: "My notes, not synced yet" })).toBeTruthy();
    expect(within(nav).getByRole("button", { name: "Other" })).toBeTruthy();
  });
  it("keeps a row for a doc the list lost with edits not synced, and opens its rescue", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      docs: engineDocs([notes], [], ["d-lost"]),
      openState: (base) =>
        base.docId === "d-lost"
          ? {
              ...base,
              status: "access-ended",
              canEdit: false,
              unsentCount: 2,
              hasUnsentRescue: true,
            }
          : base,
    });
    const user = userEvent.setup();
    render(<App />);
    const nav = await openDocsPlace(user);
    const lost = within(nav).getByRole("list", { name: "Not synced" });
    expect(rowTitles(lost)).toEqual(["Unsent edits"]);

    await user.click(within(lost).getByRole("button", { name: "Unsent edits" }));
    const banner = await screen.findByRole("alert");
    expect(banner.textContent).toContain("You no longer have access to this doc.");
    expect(within(banner).getByRole("button", { name: "Save as a new private doc" })).toBeTruthy();
    expect(within(banner).getByRole("button", { name: "Discard" })).toBeTruthy();
    expect(zeke.docCalls.filter((call) => call.name === "openDoc").at(-1)?.args).toEqual([
      adaAccount.id,
      engineId,
      "d-lost",
    ]);

    // Its row again leaves the banner as it is.
    await user.click(within(lost).getByRole("button", { name: "Unsent edits" }));
    expect(zeke.docCalls.filter((call) => call.name === "openDoc")).toHaveLength(1);
    expect(zeke.closedDocSessions).toEqual([]);
    expect(screen.getByRole("alert")).toBe(banner);
  });

  it("lists nothing under Not synced while every unsent doc is listed", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      docs: engineDocs([notes], [], ["d-notes"]),
    });
    const user = userEvent.setup();
    render(<App />);
    const nav = await openDocsPlace(user);
    expect(within(nav).queryByRole("list", { name: "Not synced" })).toBeNull();
  });
});
