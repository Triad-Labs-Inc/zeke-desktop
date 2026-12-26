// @vitest-environment jsdom
import type { MembersViewEncoded, WorkspaceRole } from "@zeke/shared";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  channelsView,
  docsNav,
  engineDocs,
  engineId,
  installEditorShims,
  oneAccount,
  openDocsPlace,
  sidebar,
  workspacesAs,
} from "./docsFixtures.tsx";
import { fakeDoc } from "./fakeDocs.ts";
import { adaSpaces, fakeSpaceDetails, fakeSpaceSummary } from "./fakeSpaces.ts";
import { adaAccount, emptyMembers, installDialogShims, stubZeke } from "./fakeZeke.tsx";

/**
 * Browsing and creating Spaces in the window (boards A1 to A4): the Docs
 * sidebar's Spaces section, the overview, a Space's home with its tabs,
 * sort, search, New and keyboard, its empty, loading and error states,
 * Create a Space, and a Space's docs in ⌘T with their kind mark.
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

const spaceList = adaSpaces([
  fakeSpaceSummary(q1, "Q1 planning", {
    description: "Business review, revenue model, offsite",
    memberCount: 6,
  }),
  fakeSpaceSummary(board, "Board materials", {
    role: "view",
    memberCount: 4,
    createdBy: "u-grace",
  }),
]);

const review = fakeDoc("d-review", "Q4 business review", {
  spaceId: q1,
  kind: "slides",
  isShared: true,
  isOwner: false,
  ownerId: "u-priya",
  ownerName: "Priya Raman",
  editedAt: "2026-12-17T10:00:00.000Z",
  editedBy: { userId: "u-priya", name: "Priya Raman" },
});
const offsite = fakeDoc("d-offsite", "Planning offsite notes", {
  spaceId: q1,
  isShared: true,
  editedAt: "2026-12-16T10:00:00.000Z",
  editedBy: { userId: adaAccount.id, name: "Ada Lovelace" },
});
// Edited before editors were recorded: from an older server, with no `editedBy`.
const agenda = fakeDoc("d-agenda", "Agenda", {
  spaceId: q1,
  isShared: true,
  isOwner: false,
  ownerId: "u-jonah",
  ownerName: "Jonah Okafor",
  editedAt: "2026-12-10T10:00:00.000Z",
});
const notes = fakeDoc("d-notes", "My notes");

type MemberEncoded = NonNullable<MembersViewEncoded["workspace"]>["members"][number];
const member = (userId: string, name: string, role: WorkspaceRole = "member"): MemberEncoded => ({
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
const members: MembersViewEncoded = {
  ...emptyMembers,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    members: [member(adaAccount.id, "Ada Lovelace", "owner"), member("u-priya", "Priya Raman")],
    invites: null,
    createdInvite: null,
  },
};

const launchEngine = (options: Parameters<typeof stubZeke>[0] = {}) => {
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    members,
    docs: engineDocs([notes, review, offsite, agenda]),
    spaces: spaceList,
    spaceHomes: {
      [q1]: fakeSpaceDetails(q1, "Q1 planning", {
        description: "Everything for January to March.",
        memberCount: 6,
        createdBy: "u-priya",
      }),
      [board]: fakeSpaceDetails(board, "Board materials", { role: "view", createdBy: "u-grace" }),
    },
    ...options,
  });
  render(<App />);
  return zeke;
};

const spacesList = () => within(docsNav()).getByRole("list", { name: "Spaces" });
const tilesIn = (element: HTMLElement) => [
  ...element.querySelectorAll<HTMLElement>('[data-slot="space-tile"]'),
];
/** The square of a Space's row in the sidebar. */
const tileOf = (name: RegExp) => tilesIn(within(spacesList()).getByRole("button", { name }))[0];
const homeOf = (name: string) => screen.findByRole("main", { name });
const rowsOf = (main: HTMLElement) =>
  [...within(main).getByRole("list", { name: "Documents" }).querySelectorAll("[data-row]")].map(
    (row) => row.querySelector(".truncate")?.textContent,
  );

describe("The sidebar's one list of Spaces (board 14)", () => {
  it("lists Personal first, then each Space with how many are in it or what the person may do", async () => {
    launchEngine();
    const user = userEvent.setup();
    await openDocsPlace(user);
    const nav = docsNav();
    expect(within(nav).queryAllByRole("heading")).toEqual([]);
    const list = spacesList();
    const opened = () =>
      [...list.querySelectorAll<HTMLElement>("[aria-expanded]:not([aria-haspopup])")].map(
        (button) => button.getAttribute("aria-label"),
      );
    expect(opened()).toEqual([
      "Hide the documents of Personal",
      "Show the documents of Board materials",
      "Show the documents of Q1 planning",
    ]);
    expect(
      within(list).getByRole("button", { name: /^Board materials\s*,\s*Can view$/ }),
    ).toBeTruthy();
    expect(within(list).getByRole("button", { name: /^Q1 planning.*6 members$/ })).toBeTruthy();
    // A Space's doc is in its Space, not in Personal.
    const personal = within(list).getByRole("list", { name: "Personal" });
    expect(within(personal).getByText("My notes")).toBeTruthy();
    expect(within(personal).queryByText("Planning offsite notes")).toBeNull();
    await user.click(
      within(list).getByRole("button", { name: "Show the documents of Q1 planning" }),
    );
    const docs = within(list).getByRole("list", { name: "Q1 planning" });
    expect(within(docs).getByText("Q4 business review")).toBeTruthy();
    expect(docs.querySelector('svg[data-kind="slides"]')).not.toBeNull();
  });

  it("draws Spaces in general as shapes, each Space as its letter, and Personal as a face", async () => {
    launchEngine();
    const user = userEvent.setup();
    await openDocsPlace(user);
    const place = within(screen.getByRole("navigation", { name: "Places" })).getByRole("button", {
      name: "Spaces",
    });
    expect(place.querySelector(".lucide-shapes")).not.toBeNull();
    const list = spacesList();
    expect(tilesIn(list).map((tile) => tile.textContent)).toEqual(["B", "Q"]);
    // The row says the name: a letter read before it would only be noise.
    expect(tilesIn(list).every((tile) => tile.ariaHidden === "true")).toBe(true);
    const personal = within(list).getByRole("button", { name: "Personal" });
    expect(tilesIn(personal)).toEqual([]);
    expect(personal.querySelector('[data-shape="circle"]')?.textContent).toBe("A");

    await user.click(within(list).getByRole("button", { name: /^Q1 planning/ }));
    const main = await homeOf("Q1 planning");
    expect(tilesIn(main).map((tile) => tile.textContent)).toEqual(["Q"]);
    expect(within(main).getByRole("heading", { level: 1, name: "Q1 planning" })).toBeTruthy();
  });

  it("draws a Space whose name has no letter as shapes", async () => {
    launchEngine({
      spaces: adaSpaces([fakeSpaceSummary(q1, "—"), fakeSpaceSummary(board, "🚀 Go")]),
    });
    await openDocsPlace(userEvent.setup());
    expect(tileOf(/^—/)?.querySelector(".lucide-shapes")).not.toBeNull();
    expect(tileOf(/^🚀 Go/)?.textContent).toBe("🚀");
  });
});

describe("The Spaces overview (A1)", () => {
  it("opens from the Spaces title: Personal, each Space, what is inside, members and role", async () => {
    launchEngine();
    const user = userEvent.setup();
    await openDocsPlace(user);
    await user.click(within(sidebar()).getByRole("button", { name: "Spaces" }));
    const main = await homeOf("Spaces");
    expect(within(main).getByRole("heading", { level: 1 }).textContent).toBe("Spaces");
    expect(
      within(main).getByText(
        "Places for docs, slides and sheets. A Space is yours alone until you add people, who each get one role for everything in it.",
      ),
    ).toBeTruthy();
    expect(within(main).getByRole("heading", { level: 2 }).textContent).toBe("All Spaces 3");
    const rows = within(main).getAllByRole("row").slice(1);
    expect(
      rows.map((row) =>
        within(row)
          .getAllByRole("cell")
          .map((cell) => cell.textContent),
      ),
    ).toEqual([
      ["APersonal", "1 doc", "Only you", ""],
      ["QQ1 planningBusiness review, revenue model, offsite", "2 docs · 1 deck", "6", "Can edit"],
      ["BBoard materials", "Empty", "4", "Can view"],
    ]);
    await user.click(within(main).getByRole("button", { name: "Board materials" }));
    expect(await homeOf("Board materials")).toBeTruthy();
  });

  it("says when Spaces could not load, with Try again", async () => {
    const zeke = launchEngine({
      spaces: adaSpaces([], { status: "error", error: "Zeke could not load your Spaces." }),
    });
    const user = userEvent.setup();
    await openDocsPlace(user);
    await user.click(within(sidebar()).getByRole("button", { name: "Spaces" }));
    const main = await homeOf("Spaces");
    await user.click(within(main).getByRole("button", { name: "Try again" }));
    expect(zeke.spaceCalls.map((call) => call.name)).toContain("refreshSpaces");
  });
});

describe("A Space's home (A2)", () => {
  it("lists everything flat, with tabs by kind and counts, sort, search and the keyboard", async () => {
    const zeke = launchEngine();
    const user = userEvent.setup();
    await openDocsPlace(user);
    await user.click(within(spacesList()).getByRole("button", { name: /^Q1 planning/ }));
    expect(zeke.spaceCalls.find((call) => call.name === "openSpaceHome")?.args).toEqual([
      adaAccount.id,
      engineId,
      q1,
    ]);
    const main = await homeOf("Q1 planning");
    expect(within(main).getByText("You can edit").closest("p")?.textContent).toBe(
      "You can edit · Every member's role applies to every document here",
    );
    expect(within(main).getByText("6 members")).toBeTruthy();
    const tabs = within(main)
      .getAllByRole("tab")
      .map((tab) => tab.textContent);
    expect(tabs).toEqual(["All 3", "Docs 2", "Slides 1", "Sheets 0", "Whiteboards 0"]);
    expect(rowsOf(main)).toEqual(["Q4 business review", "Planning offsite notes", "Agenda"]);
    // A row's kind, who made its latest edit ("You" for Ada) and its kind tile.
    expect(within(main).getByText("Last edited by")).toBeTruthy();
    expect(within(main).queryByText("Owner")).toBeNull();
    const rowOf = (name: string) =>
      within(within(main).getByRole("list", { name: "Documents" })).getByRole("button", {
        name: new RegExp(`^${name}`),
      });
    const first = rowOf("Q4 business review");
    expect(first.textContent).toContain("Slides");
    expect(first.textContent).toContain("Priya Raman");
    expect(first.querySelector('svg[data-kind="slides"]')).not.toBeNull();
    expect(rowOf("Planning offsite notes").textContent).toContain("You");
    // Nobody recorded: the cell is empty, never its owner.
    expect(rowOf("Agenda").textContent).not.toContain("Jonah Okafor");
    expect(rowOf("Agenda").textContent).not.toContain("You");
    expect(rowOf("Agenda").querySelector('[data-slot="avatar"], .rounded-full')).toBeNull();

    await user.click(within(main).getByRole("tab", { name: "Docs 2" }));
    expect(rowsOf(main)).toEqual(["Planning offsite notes", "Agenda"]);
    await user.click(within(main).getByRole("tab", { name: "All 3" }));

    await user.click(within(main).getByRole("button", { name: "Sort: Last edited" }));
    await user.click(await screen.findByRole("menuitemradio", { name: "Name" }));
    expect(rowsOf(main)).toEqual(["Agenda", "Planning offsite notes", "Q4 business review"]);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    await user.click(within(main).getByRole("button", { name: "Search this Space" }));
    await user.type(
      await within(main).findByRole("searchbox", { name: "Search this Space" }),
      "offsite",
    );
    expect(rowsOf(main)).toEqual(["Planning offsite notes"]);
    await user.keyboard("zzz");
    expect(within(main).getByText("No documents match “offsitezzz”.")).toBeTruthy();
    await user.keyboard("{Escape}");

    const rows = [...main.querySelectorAll<HTMLElement>("[data-row]")];
    rows[0]?.focus();
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(rows[1]);
    await user.keyboard("{End}");
    expect(document.activeElement).toBe(rows.at(-1));
    // The last row is a deck: it opens in the Slides editor, never as prose.
    await user.keyboard("{Enter}");
    const deck = await screen.findByRole("main", { name: "Q4 business review" });
    // This fake's copy is empty: the deck page offers its first slide.
    expect(await within(deck).findByText("This deck has no slides.")).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "Title" })).toBeNull();
    await waitFor(() => expect(zeke.docCalls.some((call) => call.name === "openDoc")).toBe(true));
  });

  it("makes a doc in the Space from New, and opens it", async () => {
    const zeke = launchEngine();
    const user = userEvent.setup();
    await openDocsPlace(user);
    await user.click(within(spacesList()).getByRole("button", { name: /^Q1 planning/ }));
    const main = await homeOf("Q1 planning");
    await user.click(within(main).getByRole("button", { name: "New" }));
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "DocWriting, notes, plans",
      "SlidesA deck to present",
      "SheetNumbers, tables, charts",
      "WhiteboardLoose ideas, sketches",
      "Choose files…",
      "Move a document here…",
    ]);
    const doc = items[0];
    if (doc === undefined) throw new Error("No Doc entry");
    await user.click(doc);
    await waitFor(() =>
      expect(zeke.docCalls.find((call) => call.name === "createSpaceDoc")?.args).toEqual([
        adaAccount.id,
        engineId,
        q1,
        "doc",
      ]),
    );
    await waitFor(() => expect(zeke.docCalls.some((call) => call.name === "openDoc")).toBe(true));
    // The doc is the docs list's at once: back in the Space, it is listed.
    await user.click(within(spacesList()).getByRole("button", { name: /^Q1 planning/ }));
    expect(rowsOf(await homeOf("Q1 planning"))).toContain("Untitled doc");
  });

  it("says why a doc could not be made in the Space, where New is", async () => {
    launchEngine({
      createSpaceDocAnswer: {
        status: "error",
        message: "Your role in this Space does not allow this.",
      },
    });
    const user = userEvent.setup();
    await openDocsPlace(user);
    await user.click(within(spacesList()).getByRole("button", { name: /^Q1 planning/ }));
    const main = await homeOf("Q1 planning");
    await user.click(within(main).getByRole("button", { name: "New" }));
    const items = await screen.findAllByRole("menuitem");
    const doc = items[0];
    if (doc === undefined) throw new Error("No Doc entry");
    await user.click(doc);
    expect((await within(main).findByRole("alert")).textContent).toBe(
      "Your role in this Space does not allow this.",
    );
  });

  it("offers a viewer no New, and an empty Space its next step (A3)", async () => {
    launchEngine();
    const user = userEvent.setup();
    await openDocsPlace(user);
    await user.click(within(spacesList()).getByRole("button", { name: /^Board materials/ }));
    const main = await homeOf("Board materials");
    expect(within(main).getByText("Nothing here yet.")).toBeTruthy();
    expect(within(main).queryByRole("button", { name: /New/ })).toBeNull();
  });

  it("says the docs could not load, not that a Space is empty, with Try again", async () => {
    const failedDocs = engineDocs([]);
    const zeke = launchEngine({
      docs: {
        ...failedDocs,
        workspace:
          failedDocs.workspace === null
            ? null
            : { ...failedDocs.workspace, status: "error", error: "Zeke could not load your docs." },
      },
    });
    const user = userEvent.setup();
    await openDocsPlace(user);
    await user.click(within(spacesList()).getByRole("button", { name: /^Board materials/ }));
    const main = await homeOf("Board materials");
    expect(await within(main).findByText("Zeke could not load your docs.")).toBeTruthy();
    expect(within(main).queryByText("Nothing here yet.")).toBeNull();
    await user.click(within(main).getByRole("button", { name: "Try again" }));
    expect(zeke.docCalls.map((call) => call.name)).toContain("refreshDocs");
    expect(zeke.spaceCalls.map((call) => call.name)).toContain("refreshSpaces");
  });

  it("shows loading until the home comes, and a failure with Try again", async () => {
    const zeke = launchEngine({ spaceHomes: {} });
    const user = userEvent.setup();
    await openDocsPlace(user);
    await user.click(within(spacesList()).getByRole("button", { name: /^Q1 planning/ }));
    const main = await homeOf("Q1 planning");
    expect(within(main).getByRole("status").textContent).toBe("Loading this Space…");
    const view = adaSpaces(spaceList.workspace?.spaces ?? [], {
      homes: [
        {
          spaceId: q1,
          details: null,
          status: "error",
          fromCache: false,
          reloading: false,
          error: "Zeke could not load this Space.",
          gone: false,
        },
      ],
    });
    zeke.pushSpaces(view);
    expect(await within(main).findByText("Zeke could not load this Space.")).toBeTruthy();
    await user.click(within(main).getByRole("button", { name: "Try again" }));
    expect(zeke.spaceCalls.map((call) => call.name)).toContain("refreshSpaces");
  });
});

describe("Last edited by on a Space's home (A2)", () => {
  it("changes for everyone when a second person edits, and names nobody where none is recorded", async () => {
    const zeke = launchEngine();
    const user = userEvent.setup();
    await openDocsPlace(user);
    await user.click(within(spacesList()).getByRole("button", { name: /^Q1 planning/ }));
    const main = await homeOf("Q1 planning");
    const rowOf = (name: string) =>
      within(within(main).getByRole("list", { name: "Documents" })).getByRole("button", {
        name: new RegExp(`^${name}`),
      });
    expect(rowOf("Planning offsite notes").textContent).toContain("You");

    // Priya edits Ada's offsite notes: the list read after DocsChanged names her.
    act(() =>
      zeke.pushDocs(
        engineDocs([
          notes,
          review,
          {
            ...offsite,
            editedAt: "2026-12-17T11:00:00.000Z",
            editedBy: { userId: "u-priya", name: "Priya Raman" },
          },
          agenda,
        ]),
      ),
    );
    await waitFor(() =>
      expect(rowOf("Planning offsite notes").textContent).toContain("Priya Raman"),
    );
    expect(rowOf("Planning offsite notes").textContent).not.toContain("You");

    // An editor whose account is gone is sent as nobody: the cell empties.
    act(() => zeke.pushDocs(engineDocs([notes, review, { ...offsite, editedBy: null }, agenda])));
    await waitFor(() =>
      expect(rowOf("Planning offsite notes").textContent).not.toContain("Priya Raman"),
    );
    expect(rowOf("Planning offsite notes").textContent).not.toContain("Ada Lovelace");
  });
});

describe("A Space's home across workspaces", () => {
  const mill = "w-mill";
  /** Ada in the Engine and the Mill, with `selected` on screen. */
  const inBoth = (selected: string) => {
    const base = workspacesAs();
    const [account] = base.accounts;
    if (account === undefined) throw new Error("No account");
    return {
      ...base,
      accounts: [
        {
          ...account,
          workspaces: [...account.workspaces, { id: mill, name: "Mill", role: "member" as const }],
        },
      ],
      selected: { accountId: adaAccount.id, workspaceId: selected },
    };
  };

  it("opens the home again when its workspace comes back (A → B → A), never loading forever", async () => {
    const zeke = launchEngine({ workspaces: inBoth(engineId) });
    const user = userEvent.setup();
    await openDocsPlace(user);
    await user.click(within(spacesList()).getByRole("button", { name: /^Q1 planning/ }));
    expect(await within(await homeOf("Q1 planning")).findByText("6 members")).toBeTruthy();
    const opened = () => zeke.spaceCalls.filter((call) => call.name === "openSpaceHome").length;
    expect(opened()).toBe(1);

    // Main follows the selected workspace: the Mill's Spaces, then the
    // Engine's again with no home held (main forgot them when it left).
    const engineSpaces = spaceList.workspace;
    if (engineSpaces === null) throw new Error("No Spaces");
    act(() => {
      zeke.pushWorkspaces(inBoth(mill));
      zeke.pushSpaces({
        _tag: "SpacesView",
        workspace: { ...engineSpaces, workspaceId: mill, spaces: [], homes: [] },
      });
    });
    act(() => {
      zeke.pushWorkspaces(inBoth(engineId));
      zeke.pushSpaces(spaceList);
    });
    const again = await homeOf("Q1 planning");
    expect(await within(again).findByText("6 members")).toBeTruthy();
    expect(within(again).queryByText("Loading this Space…")).toBeNull();
    expect(opened()).toBe(2);
  });
});

describe("New Space (board 15)", () => {
  it("needs a name, adds first members with one role, and opens the new, empty Space", async () => {
    const zeke = launchEngine();
    const user = userEvent.setup();
    await openDocsPlace(user);
    await user.click(within(sidebar()).getByRole("button", { name: "New Space" }));
    const dialog = await screen.findByRole("dialog", { name: "New Space" });
    const create = within(dialog).getByRole("button", { name: "Create" });
    expect(create).toHaveProperty("disabled", true);
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Customer research");
    expect(create).toHaveProperty("disabled", false);
    // Nobody picked: just theirs, and no role to choose.
    expect(within(dialog).getByText("Just you for now. You can add people any time.")).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: /Can edit/ })).toBeNull();
    await user.type(within(dialog).getByRole("combobox", { name: "People" }), "pri");
    await user.keyboard("{Enter}");
    expect(within(dialog).getByRole("button", { name: "Remove Priya Raman" })).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: /Can edit/ }));
    await user.click(await screen.findByRole("menuitem", { name: /Can comment/ }));
    await user.click(create);
    await waitFor(() =>
      expect(zeke.spaceCalls.find((call) => call.name === "createSpace")?.args).toEqual([
        adaAccount.id,
        engineId,
        {
          name: "Customer research",
          description: null,
          memberIds: ["u-priya"],
          role: "comment",
        },
      ]),
    );
    const main = await homeOf("Customer research");
    expect(
      await within(main).findByText("Nothing here yet. Start with one of these."),
    ).toBeTruthy();
    expect(within(main).getByText("You can edit").closest("p")?.textContent).toBe(
      "You can edit · You made this Space",
    );
    expect(screen.queryByRole("dialog", { name: "New Space" })).toBeNull();
  });

  it("leaves search results to show the dialog", async () => {
    launchEngine();
    const user = userEvent.setup();
    await openDocsPlace(user);
    await user.click(await screen.findByRole("button", { name: "Search Analytical Engine" }));
    const search = await screen.findByRole("dialog", { name: "Search Analytical Engine" });
    await user.type(
      within(search).getByRole("combobox", { name: "Jump to a channel or person" }),
      "kestrel",
    );
    await user.keyboard("{Control>}{Enter}{/Control}");
    await screen.findByRole("main", { name: "Search results" });
    await user.click(within(sidebar()).getByRole("button", { name: "New Space" }));
    expect(await screen.findByRole("dialog", { name: "New Space" })).toBeTruthy();
    expect(screen.queryByRole("main", { name: "Search results" })).toBeNull();
  });

  it("opens nothing when the dialog closed while the Space was on its way", async () => {
    const slow = Promise.withResolvers<void>();
    const zeke = launchEngine({ createSpaceWaitsFor: slow.promise });
    const user = userEvent.setup();
    await openDocsPlace(user);
    await user.click(within(sidebar()).getByRole("button", { name: "New Space" }));
    const dialog = await screen.findByRole("dialog", { name: "New Space" });
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Later");
    await user.click(within(dialog).getByRole("button", { name: "Create" }));
    await waitFor(() =>
      expect(zeke.spaceCalls.some((call) => call.name === "createSpace")).toBe(true),
    );
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "New Space" })).toBeNull());
    await act(async () => {
      slow.resolve();
      await slow.promise;
    });
    // The Space was made (the sidebar lists it), but the page did not move to it.
    expect(await within(spacesList()).findByRole("button", { name: /^Later/ })).toBeTruthy();
    expect(screen.queryByRole("main", { name: "Later" })).toBeNull();
  });

  it("closes on Escape with nothing made, and says why a Space was refused", async () => {
    const zeke = launchEngine({
      createSpaceAnswer: { status: "error", message: "You can't do that in this workspace." },
    });
    const user = userEvent.setup();
    await openDocsPlace(user);
    await user.click(within(sidebar()).getByRole("button", { name: "New Space" }));
    let dialog = await screen.findByRole("dialog", { name: "New Space" });
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "New Space" })).toBeNull());
    expect(zeke.spaceCalls.some((call) => call.name === "createSpace")).toBe(false);

    await user.click(within(sidebar()).getByRole("button", { name: "Spaces" }));
    await user.click(
      await within(await homeOf("Spaces")).findByRole("button", { name: "New Space" }),
    );
    dialog = await screen.findByRole("dialog", { name: "New Space" });
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Design");
    await user.click(within(dialog).getByRole("button", { name: "Create" }));
    expect(await within(dialog).findByText("You can't do that in this workspace.")).toBeTruthy();
  });
});

describe("Leaving the Spaces", () => {
  it("returns to the start page when Spaces is chosen again", async () => {
    launchEngine();
    const user = userEvent.setup();
    await openDocsPlace(user);
    await user.click(within(spacesList()).getByRole("button", { name: /^Q1 planning/ }));
    expect(await homeOf("Q1 planning")).toBeTruthy();
    const places = screen.getByRole("navigation", { name: "Places" });
    await user.click(within(places).getByRole("button", { name: "Spaces" }));
    expect(await homeOf("Start in Spaces")).toBeTruthy();
    expect(screen.queryByRole("main", { name: "Q1 planning" })).toBeNull();
  });
});

describe("A Space's docs in ⌘T", () => {
  it("offers them in Recent docs and as matches, with their kind mark and Space", async () => {
    window.localStorage.setItem(
      `zeke.quickSwitcher.${adaAccount.id}.${engineId}`,
      JSON.stringify({ channelIds: [], searches: [], docIds: ["d-review"] }),
    );
    launchEngine();
    const user = userEvent.setup();
    await screen.findByRole("button", { name: "Search Analytical Engine" });
    await user.keyboard("{Control>}t{/Control}");
    let dialog = await screen.findByRole("dialog", { name: "Search Analytical Engine" });
    const recent = within(dialog).getByRole("group", { name: "Recent docs" });
    const row = within(recent).getByRole("option", { name: /^Q4 business review/ });
    expect(row.textContent).toContain("Slides · Q1 planning");
    expect(row.querySelector('svg[data-kind="slides"]')).not.toBeNull();
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Search Analytical Engine" })).toBeNull(),
    );

    await user.keyboard("{Control>}t{/Control}");
    dialog = await screen.findByRole("dialog", { name: "Search Analytical Engine" });
    await user.keyboard("offsite");
    const docs = within(dialog).getByRole("group", { name: "Docs" });
    const match = within(docs).getByRole("option", { name: /^Planning offsite notes/ });
    expect(match.textContent).toContain("Doc · Q1 planning");
    expect(match.querySelector('svg[data-kind="doc"]')).not.toBeNull();
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Search Analytical Engine" })).toBeNull(),
    );
    expect(await screen.findByRole("navigation", { name: "Spaces" })).toBeTruthy();
  });
});
