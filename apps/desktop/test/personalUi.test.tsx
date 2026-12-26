// @vitest-environment jsdom
import type { DocsViewEncoded, WorkspaceRole } from "@zeke/shared";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { type UserEvent, userEvent } from "@testing-library/user-event";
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
  openDocsSidebar,
  sidebar,
  workspacesAs,
} from "./docsFixtures.tsx";
import { fakeDoc, fakeFolder } from "./fakeDocs.ts";
import { adaSpaces, fakeSpaceDetails, fakeSpaceSummary } from "./fakeSpaces.ts";
import { adaAccount, emptyMembers, installDialogShims, stubZeke } from "./fakeZeke.tsx";
import { stubWindowWidth } from "./windowWidth.ts";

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

/** Makes a sheet from New on Personal's page. */
const makeSheet = async (user: UserEvent) => {
  const main = await screen.findByRole("main", { name: "Personal" });
  await user.click(within(main).getByRole("button", { name: "New" }));
  await user.click(await screen.findByRole("menuitem", { name: /^Sheet/ }));
  return main;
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

  it("makes a document, a folder or a Space from New, and starts an empty Personal", async () => {
    const { zeke, user, main } = await openPersonal({ docs: engineDocs([]) });
    expect(within(main).getByText("Only you")).toBeTruthy();
    await user.click(within(main).getByRole("button", { name: "New" }));
    expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent)).toEqual([
      "DocWriting, notes, plans",
      "SlidesA deck to present",
      "SheetNumbers, tables, charts",
      "WhiteboardLoose ideas, sketches",
      "Choose files…",
      "New folder",
      "New Space",
    ]);
    await user.click(screen.getByRole("menuitem", { name: /^Doc/ }));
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
    await user.click(within(again).getByRole("button", { name: "New" }));
    await user.click(await screen.findByRole("menuitem", { name: "New Space" }));
    expect(await screen.findByRole("dialog", { name: "New Space" })).toBeTruthy();
  });

  it("says why a document could not be made, on the page too where the sidebar is folded", async () => {
    const createDocAnswer = {
      status: "error" as const,
      message: "Zeke could not reach the server.",
    };
    const { user } = await openPersonal({ createDocAnswer });
    const main = await makeSheet(user);
    expect(await within(sidebar()).findByText(createDocAnswer.message)).toBeTruthy();
    expect(within(main).queryByRole("alert")).toBeNull();
    cleanup();

    stubWindowWidth(900);
    launch({ createDocAnswer });
    const again = userEvent.setup();
    const nav = await openDocsSidebar(again);
    await again.click(within(nav).getByRole("button", { name: "Personal" }));
    const folded = await makeSheet(again);
    expect((await within(folded).findByRole("alert")).textContent).toBe(createDocAnswer.message);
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

/** Personal's Shared by you, with Launch checklist's Share menu open. */
const openShareMenu = async () => {
  const { zeke, user, main } = await openPersonal();
  await user.click(within(main).getByRole("tab", { name: "Shared by you 1" }));
  await user.click(within(main).getByRole("button", { name: /^Sharing of Launch checklist/ }));
  const menu = await screen.findByRole("dialog", { name: "Share “Launch checklist”" });
  await within(menu).findByRole("button", { name: "Can comment, #launch" });
  return { zeke, user, main, menu };
};

/** The docs view as main keeps it when the server cannot be read: `from` this computer, or its last answer. */
const unread = (
  view: DocsViewEncoded,
  from: { readonly fromCache: boolean; readonly error: string | null },
): DocsViewEncoded => ({
  ...view,
  workspace: view.workspace === null ? null : { ...view.workspace, ...from },
});

describe("The Share menu in Personal's list", () => {
  it("keeps the arrow, Home and End keys for its own picker and role menu", async () => {
    const { user, menu } = await openShareMenu();
    const picker = within(menu).getByRole("combobox", { name: "Add a person or a channel" });
    await user.type(picker, "a");
    for (const key of ["{ArrowDown}", "{ArrowUp}", "{Home}", "{End}"]) {
      await user.keyboard(key);
      expect(document.activeElement).toBe(picker);
    }
    await user.clear(picker);
    await user.click(within(menu).getByRole("button", { name: "Can comment, #launch" }));
    const roles = await screen.findByRole("menu");
    await user.keyboard("{ArrowDown}");
    expect(roles.contains(document.activeElement)).toBe(true);
    expect(menu.isConnected).toBe(true);
    expect(screen.getByRole("dialog", { name: "Share “Launch checklist”" })).toBe(menu);
  });

  it("keeps a row that is not shared any more until the menu closes, then gives the tab the focus", async () => {
    const { zeke, user, main, menu } = await openShareMenu();
    act(() =>
      zeke.pushDocs(
        engineDocs([
          notes,
          {
            ...checklist,
            isShared: false,
            hasPublicLink: false,
            sharedChannelIds: [],
            sharedChannels: [],
          },
        ]),
      ),
    );
    const tab = await within(main).findByRole("tab", { name: "Shared by you 0" });
    expect(rowsOf(main)).toEqual(["Launch checklist"]);
    expect(menu.isConnected).toBe(true);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(rowsOf(main)).toEqual([]));
    expect(document.activeElement).toBe(tab);
  });

  it("gives its own button the focus back while the doc is still shared", async () => {
    const { user, main } = await openShareMenu();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(
      within(main).getByRole("button", { name: /^Sharing of Launch checklist/ }),
    );
  });
});

/** The titles of a home's rows with the unsent dot. */
const marked = (home: HTMLElement) =>
  [...home.querySelectorAll("[data-row]")]
    .filter((row) => row.querySelector("[data-unsent-dot]") !== null)
    .map((row) => row.querySelector(".truncate")?.textContent);

describe("A home's tabs and marks", () => {
  it("goes back to All when the last whiteboard leaves, with one tab to reach by Tab", async () => {
    const board = fakeDoc("d-board", "Ideas", { kind: "whiteboard" });
    const { zeke, user, main } = await openPersonal({ docs: engineDocs([notes, board]) });
    await user.click(within(main).getByRole("tab", { name: "Whiteboards 1" }));
    expect(rowsOf(main)).toEqual(["Ideas"]);
    act(() => zeke.pushDocs(engineDocs([notes])));
    const all = await within(main).findByRole("tab", { name: "All 1", selected: true });
    expect(rowsOf(main)).toEqual(["My notes"]);
    expect(
      within(main)
        .getAllByRole("tab")
        .filter((tab) => tab.tabIndex === 0),
    ).toEqual([all]);
  });

  it("marks a doc with unsent edits on Shared with me, Personal and a Space's page", async () => {
    const { user, main } = await openPersonal({
      docs: engineDocs(
        [notes, checklist, offer, announcement, plan],
        [],
        [notes.id, offer.id, plan.id],
      ),
    });
    expect(marked(main)).toEqual(["My notes"]);
    expect(within(main).getByRole("button", { name: /^My notes.*, not synced yet/ })).toBeTruthy();
    await user.click(inNav("Shared with me"));
    expect(marked(await screen.findByRole("main", { name: "Shared with me" }))).toEqual([
      "Offer letter notes",
    ]);
    await user.click(inNav(/^Side project/));
    expect(marked(await screen.findByRole("main", { name: "Side project" }))).toEqual([
      "Side plan",
    ]);
  });
});

/** The overview, and a row's Documents and Members cells. */
const openOverview = async (docs: DocsViewEncoded) => {
  const { zeke, user } = await start({ docs });
  await user.click(screen.getByRole("heading", { name: "Spaces" }).querySelector("button")!);
  const main = await screen.findByRole("main", { name: "Spaces" });
  const cells = (name: string) =>
    within(within(main).getByRole("button", { name }).closest("tr")!)
      .getAllByRole("cell")
      .slice(1, 3)
      .map((cell) => cell.textContent);
  return { zeke, user, main, cells };
};

describe("The Spaces overview's cells", () => {
  it("says who can open Personal as its page does", async () => {
    const { cells } = await openOverview(engineDocs([notes, checklist]));
    expect(cells("Personal")).toEqual(["2 docs", "Only you, except 1 doc you shared"]);
    expect(cells("Side project")).toEqual(["Empty", "Only you"]);
  });

  it("is blank, never Empty, until the server's docs are known, with why and Try again", async () => {
    const { zeke, user, main, cells } = await openOverview(
      unread(engineDocs([]), { fromCache: true, error: null }),
    );
    expect(cells("Personal")).toEqual(["", ""]);
    expect(cells("Side project")).toEqual(["", "Only you"]);
    expect(within(main).queryByRole("button", { name: "Try again" })).toBeNull();
    // The load failed: main keeps the list as it was, with why beside it.
    act(() =>
      zeke.pushDocs(
        unread(engineDocs([plan]), { fromCache: true, error: "Zeke could not reach the server." }),
      ),
    );
    expect(await within(main).findByText("Zeke could not reach the server.")).toBeTruthy();
    expect(cells("Personal")).toEqual(["", ""]);
    expect(cells("Side project")).toEqual(["1 doc", "Only you"]);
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

const editor = (userId: string, name: string) =>
  ({ userId, name, image: null, role: "edit" }) as const;

describe("Leaving a Space and removing someone", () => {
  const spaceHomes = {
    [side]: fakeSpaceDetails(side, "Side project", {
      memberCount: 2,
      members: [editor(adaAccount.id, "Ada Lovelace"), editor("u-priya", "Priya Raman")],
    }),
  };
  const inSide = [1, 2].map((n) =>
    fakeDoc(`d-side-${n}`, `Side ${n}`, { spaceId: side, isShared: true }),
  );
  /** What each of the two questions says, asked from the Space's Members. */
  const asked = async (docs: DocsViewEncoded) => {
    const { user } = await start({ docs, spaceHomes });
    await user.click(inNav(/^Side project/));
    const main = await screen.findByRole("main", { name: "Side project" });
    await user.click(await within(main).findByRole("button", { name: "Members" }));
    const members = await screen.findByRole("dialog", { name: "Members of Side project" });
    await user.click(within(members).getByRole("button", { name: "Can edit, Priya Raman" }));
    await user.click(await screen.findByRole("menuitem", { name: /^Remove from Space/ }));
    const removing = await screen.findByRole("alertdialog", { name: "Remove Priya Raman?" });
    const remove = removing.textContent;
    await user.click(within(removing).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await user.click(within(members).getByRole("button", { name: /^Leave/ }));
    const leaving = await screen.findByRole("alertdialog", { name: "Leave Side project?" });
    return { remove, leave: leaving.textContent };
  };

  it("counts the documents they lose once the server's list is known", async () => {
    const { remove, leave } = await asked(engineDocs(inSide));
    expect(remove).toContain("Priya will lose access to all 2 documents in Side project");
    expect(leave).toContain("You will lose access to its 2 documents.");
  });

  it.each([
    ["from this computer's cache", { fromCache: true, error: null }],
    ["left by a failed refresh", { fromCache: false, error: "Zeke could not reach the server." }],
  ])("names no number when the docs list is %s", async (_from, state) => {
    const { remove, leave } = await asked(unread(engineDocs([notes]), state));
    expect(remove).toContain("Priya will lose access to every document in Side project");
    expect(leave).toContain("You will lose access to its documents.");
  });
});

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

  it.each([
    ["from this computer's cache", { fromCache: true, error: null }],
    ["left by a failed refresh", { fromCache: false, error: "Zeke could not reach the server." }],
  ])("asks without a number when the docs list is %s", async (_from, state) => {
    const { added } = await pickPriya({ docs: unread(engineDocs([notes]), state) });
    const asked = await screen.findByRole("alertdialog");
    expect(asked.textContent).toContain("Priya will be able to open everything in Side project.");
    expect(added()).toBe(0);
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
    // Named once: the letter beside the name is not read out.
    const choice = within(dialog).getByRole("radio", { name: /^Side project/ });
    expect(choice.closest("label")?.querySelector('[data-slot="space-tile"]')?.textContent).toBe(
      "S",
    );
    const box = within(dialog).getByRole("region", { name: "Who can open it after the move" });
    expect(await within(box).findByText(/Its own sharing ends:/)).toBeTruthy();
    expect(box.textContent).toContain("Only you, until you add people to Side project.");
    expect(box.textContent).toContain("#launch loses access");
    expect(box.textContent).toContain("The public link stops working");
    expect(zeke.docCalls.some((call) => call.name === "moveDocToSpace")).toBe(false);
  });
});

describe("Moving a doc from one Space to another only the person is in", () => {
  it("says only they can open it there, not that a member gains access", async () => {
    const other = "60000000-0000-4000-8000-000000000002";
    const { user } = await start({
      docs: engineDocs([plan]),
      spaces: adaSpaces([fakeSpaceSummary(side, "Side project"), fakeSpaceSummary(other, "Attic")]),
      spaceHomes: {
        [side]: fakeSpaceDetails(side, "Side project"),
        [other]: fakeSpaceDetails(other, "Attic"),
      },
    });
    await user.click(inNav("Show the documents of Side project"));
    await user.click(inNav("Options for Side plan"));
    await user.click(await screen.findByRole("menuitem", { name: "Move to another Space…" }));
    const box = await screen.findByRole("region", { name: "Who can open it after the move" });
    expect(await within(box).findByText("Only you, until you add people to Attic.")).toBeTruthy();
    expect(box.textContent).not.toContain("gain");
  });
});

describe("A guest", () => {
  it("is told when the people they can add could not be read, in both dialogs, with Try again", async () => {
    const view = channelsView();
    const { zeke, user } = await start({
      workspaces: workspacesAs("guest"),
      channels: {
        ...view,
        workspace: view.workspace && {
          ...view.workspace,
          candidates: { status: "unreachable", people: [] },
        },
      },
    });
    const asks = () =>
      zeke.channelCalls.filter((call) => call.name === "loadConversationCandidates").length;
    const line = "Zeke could not load the people you can add.";
    await user.click(screen.getByRole("button", { name: "New Space" }));
    const create = await screen.findByRole("dialog", { name: "New Space" });
    expect(within(create).getByText(line)).toBeTruthy();
    const before = asks();
    await user.click(within(create).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(asks()).toBe(before + 1));
    await user.click(within(create).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await user.click(inNav(/^Side project/));
    const main = await screen.findByRole("main", { name: "Side project" });
    await user.click(await within(main).findByRole("button", { name: "Members" }));
    const members = await screen.findByRole("dialog", { name: "Members of Side project" });
    expect(within(members).getByText(line)).toBeTruthy();
    expect(within(members).getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("makes a Space, and is offered only people they share a channel with", async () => {
    const { user } = await start({ workspaces: workspacesAs("guest") });
    await user.click(screen.getByRole("button", { name: "New Space" }));
    const dialog = await screen.findByRole("dialog", { name: "New Space" });
    await user.type(within(dialog).getByRole("combobox", { name: "People" }), "pri");
    expect(within(dialog).queryByRole("option")).toBeNull();
  });
});
