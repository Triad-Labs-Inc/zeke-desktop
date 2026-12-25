// @vitest-environment jsdom
import type { WorkspaceRole } from "@zeke/shared";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocDetailsEncoded, DocEncoded } from "../src/docsIpc.ts";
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
import { fakeDoc, fakeFolder } from "./fakeDocs.ts";
import { adaSpaces, fakeSpaceDetails, fakeSpaceSummary } from "./fakeSpaces.ts";
import { adaAccount, emptyMembers, installDialogShims, stubZeke } from "./fakeZeke.tsx";

/**
 * "Everything is a Space" in the window (boards 14, 15, 16 and 18):
 * Personal's home and its sharing, Shared with me, the first person added
 * to a Space, moving a shared doc, and docs that must stay reachable.
 */

installDialogShims();
installEditorShims();

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const side = "60000000-0000-4000-8000-000000000001";

const notes = fakeDoc("d-notes", "My notes");
const deck = fakeDoc("d-talk", "Talk for the offsite", { kind: "slides" });
const checklist = fakeDoc("d-checklist", "Launch checklist", {
  isShared: true,
  hasPublicLink: true,
  sharedChannelIds: ["c-launch"],
  sharedChannels: [{ channelId: "c-launch", name: "launch", role: "comment" }],
});
const theirs = { isOwner: false, isShared: true, role: "view" as const };
const announcement = fakeDoc("d-announcement", "Launch announcement", {
  ...theirs,
  ownerId: "u-dev",
  ownerName: "Dev Shah",
  sharedChannelIds: ["c-launch"],
  sharedChannels: [{ channelId: "c-launch", name: "launch", role: "view" }],
  editedAt: "2026-12-17T10:00:00.000Z",
});
const offer = fakeDoc("d-offer", "Offer letter notes", {
  ...theirs,
  ownerId: "u-priya",
  ownerName: "Priya Raman",
  sharedPeople: [{ userId: adaAccount.id, name: "Ada Lovelace", role: "view" }],
});
const plan = fakeDoc("d-plan", "Side plan", { spaceId: side, isShared: true });

const person = (userId: string, name: string, role: WorkspaceRole = "member") => ({
  userId,
  name,
  email: `${userId}@test.invalid`,
  image: null,
  role,
  accessEndsAt: null,
  joinedAt: "2026-11-01T12:00:00.000Z",
  accessEnded: false,
  isYou: userId === adaAccount.id,
});

const checklistDetails: DocDetailsEncoded = {
  ...checklist,
  _tag: "DocDetails",
  ownerImage: null,
  entries: [{ kind: "channel", channelId: "c-launch", name: "launch", role: "comment" }],
  publicLink: {
    url: "https://work.zeke.so/p/token",
    enabledByUserId: "u-ada",
    enabledByName: "Ada Lovelace",
    enabledAt: "2026-12-11T10:00:00.000Z",
  },
};

const launch = (options: Parameters<typeof stubZeke>[0] = {}) => {
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    members: {
      ...emptyMembers,
      workspace: {
        accountId: adaAccount.id,
        workspaceId: engineId,
        status: "loaded",
        members: [person(adaAccount.id, "Ada Lovelace"), person("u-priya", "Priya Raman")],
        invites: null,
        createdInvite: null,
      },
    },
    docs: engineDocs([notes, deck, checklist, announcement, offer, plan]),
    spaces: adaSpaces([fakeSpaceSummary(side, "Side project")]),
    spaceHomes: { [side]: fakeSpaceDetails(side, "Side project") },
    details: () => checklistDetails,
    ...options,
  });
  render(<App />);
  return zeke;
};

const start = async (options?: Parameters<typeof stubZeke>[0]) => {
  const zeke = launch(options);
  const user = userEvent.setup();
  await openDocsPlace(user);
  return { zeke, user };
};
const inNav = (name: string | RegExp) => within(docsNav()).getByRole("button", { name });
const tabsOf = (main: HTMLElement) =>
  within(main)
    .getAllByRole("tab")
    .map((tab) => tab.textContent);
const rowsOf = (main: HTMLElement) =>
  [...main.querySelectorAll("[data-row]")].map(
    (row) => row.querySelector(".truncate")?.textContent,
  );
const openPersonal = async (options?: Parameters<typeof stubZeke>[0]) => {
  const { zeke, user } = await start(options);
  await user.click(inNav("Personal"));
  return { zeke, user, main: await screen.findByRole("main", { name: "Personal" }) };
};

describe("Personal's home (boards 14 and 18)", () => {
  it("lists the person's own docs, says who can open them, and keeps the shared ones in a tab", async () => {
    const { user, main } = await openPersonal();
    expect(within(main).getByText("Only you, except 1 doc you shared")).toBeTruthy();
    expect(tabsOf(main)).toEqual(["All 3", "Docs 2", "Slides 1", "Sheets 0", "Shared by you 1"]);
    expect(within(main).getByText("Shared with")).toBeTruthy();
    expect(within(main).queryByText("Last edited by")).toBeNull();
    // It is not the server's Space: nothing to rename, delete or add people to.
    expect(within(main).queryByRole("button", { name: "Members" })).toBeNull();
    expect(within(main).queryByRole("button", { name: "Space options" })).toBeNull();
    // A deck is shared only through a Space: its words are no button.
    expect(within(main).queryByRole("button", { name: /^Sharing of Talk/ })).toBeNull();
    expect(
      within(main).getByRole("button", { name: "Sharing of My notes: Only you" }),
    ).toBeTruthy();
    await user.click(within(main).getByRole("tab", { name: "Shared by you 1" }));
    expect(rowsOf(main)).toEqual(["Launch checklist"]);
    await user.click(within(main).getByRole("button", { name: /^Launch checklist/ }));
    expect(await screen.findByRole("textbox", { name: "Title" })).toBeTruthy();
  });

  it("changes a role, and stops sharing, from the Shared with cell", async () => {
    const { zeke, user, main } = await openPersonal();
    await user.click(
      within(main).getByRole("button", {
        name: "Sharing of Launch checklist: #launch, public link",
      }),
    );
    const menu = await screen.findByRole("dialog", { name: "Share “Launch checklist”" });
    await user.click(await within(menu).findByRole("button", { name: "Can comment, #launch" }));
    await user.click(await screen.findByRole("menuitem", { name: "Can view" }));
    await waitFor(() =>
      expect(zeke.docCalls.find((call) => call.name === "shareDoc")?.args.slice(2)).toEqual([
        checklist.id,
        { kind: "channel", channelId: "c-launch" },
        "view",
      ]),
    );
    await user.click(within(menu).getByRole("button", { name: "Stop sharing" }));
    await waitFor(() =>
      expect(zeke.docCalls.find((call) => call.name === "makeDocPrivate")?.args.slice(2)).toEqual([
        checklist.id,
      ]),
    );
  });

  it("offers Stop sharing for a doc with only a public link", async () => {
    const linked = { ...checklist, isShared: false, sharedChannelIds: [], sharedChannels: [] };
    const { user, main } = await openPersonal({
      docs: engineDocs([linked]),
      details: () => ({ ...checklistDetails, ...linked, _tag: "DocDetails", entries: [] }),
    });
    expect(within(main).getByText("Only you, except 1 doc you shared")).toBeTruthy();
    await user.click(within(main).getByRole("button", { name: /: public link$/ }));
    const menu = await screen.findByRole("dialog", { name: "Share “Launch checklist”" });
    expect(await within(menu).findByRole("button", { name: "Stop sharing" })).toBeTruthy();
  });

  it("makes a doc or a folder from New, and starts an empty Personal", async () => {
    const { zeke, user, main } = await openPersonal({ docs: engineDocs([]) });
    expect(within(main).getByText("Only you")).toBeTruthy();
    await user.click(within(main).getByRole("button", { name: "New doc" }));
    await waitFor(() =>
      expect(zeke.docCalls.find((call) => call.name === "createDoc")?.args).toEqual([
        adaAccount.id,
        engineId,
        {},
      ]),
    );
    await user.click(inNav("Personal"));
    const again = await screen.findByRole("main", { name: "Personal" });
    await user.click(within(again).getByRole("button", { name: "New" }));
    await user.click(await screen.findByRole("menuitem", { name: "New folder" }));
    const dialog = await screen.findByRole("dialog", { name: "New folder" });
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Hiring{Enter}");
    expect(await within(docsNav()).findByRole("button", { name: "Hiring" })).toBeTruthy();
  });

  it("says the docs could not load, never that Personal is empty", async () => {
    const failed = engineDocs([]);
    const { zeke, user, main } = await openPersonal({
      docs: {
        ...failed,
        workspace: failed.workspace && {
          ...failed.workspace,
          status: "error",
          error: "Zeke could not load your docs.",
        },
      },
    });
    expect(within(main).getByText("Zeke could not load your docs.")).toBeTruthy();
    expect(within(main).queryByText(/Nothing here yet/)).toBeNull();
    await user.click(within(main).getByRole("button", { name: "Try again" }));
    expect(zeke.docCalls.map((call) => call.name)).toContain("refreshDocs");
  });
});

describe("The sidebar's rows", () => {
  it("marks a doc shared from Personal, in its folder, and a Space only the person is in", async () => {
    await start({
      docs: engineDocs([notes, { ...checklist, folderId: "f-1" }], [fakeFolder("f-1", "Hiring")]),
    });
    const folder = within(docsNav()).getByRole("list", { name: "Hiring" });
    expect(
      within(folder).getByRole("button", { name: /^Launch checklist\s*, shared$/ }),
    ).toBeTruthy();
    expect(inNav("My notes")).toBeTruthy();
    expect(inNav(/^Side project\s*, only you$/)).toBeTruthy();
    // Someone else's docs are on Shared with me, not in the list.
    expect(within(docsNav()).queryByText("Offer letter notes")).toBeNull();
  });

  it("keeps a doc whose Space is not known, and one with unsent edits the list lost, in reach", async () => {
    const early: DocEncoded = { ...plan, id: "d-early", spaceId: "s-unknown", title: "Early plan" };
    const { zeke, user } = await start({
      docs: engineDocs([notes, early], [], ["d-lost"]),
      spaces: adaSpaces([], { status: "error", error: "Zeke could not load your Spaces." }),
    });
    const waiting = within(docsNav()).getByRole("list", { name: "In a Space not loaded yet" });
    expect(within(waiting).getByText("Early plan")).toBeTruthy();
    expect(within(docsNav()).getByText("Zeke could not load your Spaces.")).toBeTruthy();
    await user.click(
      within(within(docsNav()).getByRole("list", { name: "Not synced" })).getByRole("button"),
    );
    await waitFor(() =>
      expect(zeke.docCalls.find((call) => call.name === "openDoc")?.args[2]).toBe("d-lost"),
    );
  });
});

describe("Shared with me (board 16)", () => {
  it("lists others' docs newest first, says who and which channel, and splits them", async () => {
    const { user } = await start();
    await user.click(inNav("Shared with me"));
    const main = await screen.findByRole("main", { name: "Shared with me" });
    expect(inNav("Shared with me").getAttribute("aria-current")).toBe("page");
    expect(tabsOf(main)).toEqual(["All 2", "People 1", "Channels 1"]);
    expect(rowsOf(main)).toEqual(["Launch announcement", "Offer letter notes"]);
    expect(within(main).getByRole("button", { name: "Sort: Newest first" })).toBeTruthy();
    expect(
      within(main).getByRole("button", { name: /^Launch announcement/ }).textContent,
    ).toContain("Dev, in #launch");
    expect(within(main).queryByRole("button", { name: "New" })).toBeNull();
    await user.click(within(main).getByRole("tab", { name: "People 1" }));
    expect(rowsOf(main)).toEqual(["Offer letter notes"]);
  });
});

/** Side project's Members with Priya picked, and Add pressed. */
const pickPriya = async (options?: Parameters<typeof stubZeke>[0]) => {
  const { zeke, user } = await start(options);
  await user.click(inNav(/^Side project/));
  const main = await screen.findByRole("main", { name: "Side project" });
  await user.click(await within(main).findByRole("button", { name: "Members" }));
  const dialog = await screen.findByRole("dialog", { name: "Members of Side project" });
  await user.type(within(dialog).getByRole("combobox"), "pri");
  await user.keyboard("{Enter}");
  await user.click(within(dialog).getByRole("button", { name: "Add" }));
  const added = () => zeke.spaceCalls.filter((call) => call.name === "setSpaceMember").length;
  return { user, added };
};

describe("Adding the first person to a Space (board 15)", () => {
  it("asks once, naming how many documents they will open, and adds nobody on Cancel", async () => {
    const { user, added } = await pickPriya();
    const asked = await screen.findByRole("alertdialog", {
      name: "Add Priya Raman to Side project?",
    });
    expect(asked.textContent).toContain("Priya will be able to open the 1 thing in Side project.");
    await user.click(within(asked).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(added()).toBe(0);
    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Add" }),
    );
    await waitFor(() => expect(added()).toBe(1));
  });

  it("asks nothing for a Space that holds nothing", async () => {
    const { added } = await pickPriya({ docs: engineDocs([notes]) });
    await waitFor(() => expect(added()).toBe(1));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});

describe("Moving a shared doc into a Space", () => {
  it("says its own sharing ends before anything moves", async () => {
    const { zeke, user } = await start();
    await user.click(inNav("Options for Launch checklist"));
    await user.click(await screen.findByRole("menuitem", { name: "Move to a Space…" }));
    const dialog = await screen.findByRole("dialog", { name: /^Move “Launch checklist”/ });
    const box = within(dialog).getByRole("region", { name: "Who can open it after the move" });
    expect(await within(box).findByText(/Its own sharing ends:/)).toBeTruthy();
    expect(box.textContent).toContain("Only you, until you add people to Side project.");
    expect(box.textContent).toContain("#launch loses access");
    expect(box.textContent).toContain("The public link stops working");
    expect(zeke.docCalls.some((call) => call.name === "moveDocToSpace")).toBe(false);
  });
});

describe("A guest", () => {
  it("makes a Space, and is offered only people they share a channel with", async () => {
    const { user } = await start({ workspaces: workspacesAs("guest") });
    await user.click(screen.getByRole("button", { name: "New Space" }));
    const dialog = await screen.findByRole("dialog", { name: "New Space" });
    await user.type(within(dialog).getByRole("combobox", { name: "People" }), "pri");
    expect(within(dialog).queryByRole("option")).toBeNull();
  });
});
