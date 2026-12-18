// @vitest-environment jsdom
import type { MembersViewEncoded, WorkspaceRole } from "@zeke/shared";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocDetailsEncoded, DocSessionState } from "../src/docsIpc.ts";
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
import { adaSpaces, fakeSpaceDetails } from "./fakeSpaces.ts";
import { adaAccount, emptyMembers, installDialogShims, stubZeke } from "./fakeZeke.tsx";

/**
 * Managing Spaces in the window (boards A5, A6a, A6b): the Members dialog
 * for each role, with the last-editor rule; renaming, describing and
 * deleting a Space; Share on a Space's document opening its Members;
 * moving a document into a Space and between Spaces; Make private; a
 * Space document's Delete following the Space's rule; and the
 * access-ended page when access to an open Space document ends.
 */

installDialogShims();
installEditorShims();

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const ada = adaAccount.id;
const q1 = "60000000-0000-4000-8000-000000000001";
const board = "60000000-0000-4000-8000-000000000002";
const crit = "60000000-0000-4000-8000-000000000003";

const person = (userId: string, name: string, role: "view" | "comment" | "edit") => ({
  userId,
  name,
  image: null,
  role,
});
const q1Members = [
  person(ada, "Ada Lovelace", "edit"),
  person("u-priya", "Priya Raman", "edit"),
  person("u-dev", "Dev Malhotra", "comment"),
];
const q1Details = fakeSpaceDetails(q1, "Q1 planning", {
  description: "Everything for January to March.",
  memberCount: 3,
  members: q1Members,
});
const boardDetails = fakeSpaceDetails(board, "Board materials", {
  role: "view",
  createdBy: "u-grace",
  canDelete: false,
  memberCount: 2,
  members: [person("u-grace", "Grace Hopper", "edit"), person(ada, "Ada Lovelace", "view")],
});
const critDetails = fakeSpaceDetails(crit, "Design crit", {
  createdBy: "u-priya",
  canDelete: false,
  memberCount: 2,
  members: [person(ada, "Ada Lovelace", "edit"), person("u-priya", "Priya Raman", "edit")],
});
const summaryOf = ({ members: _members, _tag, ...rest }: typeof q1Details) => ({
  _tag: "SpaceSummary" as const,
  ...rest,
});

const offsite = fakeDoc("d-offsite", "Planning offsite notes", {
  spaceId: q1,
  isShared: true,
  ownerId: ada,
});
const review = fakeDoc("d-review", "Q4 business review", {
  spaceId: q1,
  isShared: true,
  isOwner: false,
  ownerId: "u-priya",
  ownerName: "Priya Raman",
});
const launchList = fakeDoc("d-launch", "Launch checklist", {
  ownerId: ada,
  isShared: true,
  hasPublicLink: true,
  sharedChannelIds: ["c-launch"],
});

const launchDetails: DocDetailsEncoded = {
  ...launchList,
  _tag: "DocDetails",
  ownerImage: null,
  entries: [
    { kind: "channel", channelId: "c-launch", name: "launch", role: "view" },
    { kind: "user", userId: "u-tomas", name: "Tomás Ruiz", image: null, role: "comment" },
    { kind: "user", userId: "u-priya", name: "Priya Raman", image: null, role: "view" },
  ],
  publicLink: {
    url: "https://zeke.test/p/launch",
    enabledByUserId: ada,
    enabledByName: "Ada Lovelace",
    enabledAt: "2026-12-01T12:00:00.000Z",
  },
};

type MemberEncoded = NonNullable<MembersViewEncoded["workspace"]>["members"][number];
const workspaceMember = (
  userId: string,
  name: string,
  role: WorkspaceRole = "member",
): MemberEncoded => ({
  userId,
  name,
  email: `${userId}@test.invalid`,
  image: null,
  role,
  accessEndsAt: null,
  joinedAt: "2026-11-01T12:00:00.000Z",
  accessEnded: false,
  isYou: userId === ada,
});
const members: MembersViewEncoded = {
  ...emptyMembers,
  workspace: {
    accountId: ada,
    workspaceId: engineId,
    status: "loaded",
    members: [
      workspaceMember(ada, "Ada Lovelace", "owner"),
      workspaceMember("u-priya", "Priya Raman"),
      workspaceMember("u-dev", "Dev Malhotra"),
      workspaceMember("u-tomas", "Tomás Ruiz"),
    ],
    invites: null,
    createdInvite: null,
  },
};

const launchEngine = (
  options: Parameters<typeof stubZeke>[0] & { readonly role?: WorkspaceRole } = {},
) => {
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(options.role),
    channels: channelsView(),
    members,
    docs: engineDocs([offsite, review, launchList]),
    spaces: adaSpaces([summaryOf(q1Details), summaryOf(boardDetails), summaryOf(critDetails)]),
    spaceHomes: { [q1]: q1Details, [board]: boardDetails, [crit]: critDetails },
    details: (docId) => (docId === launchList.id ? launchDetails : { ...launchDetails, id: docId }),
    ...options,
  });
  render(<App />);
  return zeke;
};

const user = () => userEvent.setup();

const spacesList = () => within(docsNav()).getByRole("list", { name: "Spaces" });

/** Opens Docs, then the Space called `name` (which shows its documents); answers its home. */
async function openSpace(events: ReturnType<typeof user>, name: string) {
  await openDocsPlace(events);
  await events.click(
    within(spacesList()).getByRole("button", { name: new RegExp(`^${name}(\\s*,.*)?$`) }),
  );
  return screen.findByRole("main", { name });
}

/** Opens the Space's Members from its page bar; answers the dialog. */
async function openMembers(events: ReturnType<typeof user>, space: string) {
  const home = await openSpace(events, space);
  await events.click(await within(home).findByRole("button", { name: "Members" }));
  return screen.findByRole("dialog", { name: `Members of ${space}` });
}

const rowOf = (dialog: HTMLElement, name: string) => {
  const row = within(within(dialog).getByRole("list", { name: "Members" }))
    .getAllByRole("listitem")
    .find((item) => item.textContent?.includes(name));
  if (row === undefined) throw new Error(`No row for ${name}`);
  return row;
};

/** What a screen reader reads of `element`: its text without the faces it hides. */
const readText = (element: HTMLElement) => {
  const copy = element.cloneNode(true);
  if (!(copy instanceof HTMLElement)) return null;
  for (const hidden of copy.querySelectorAll("[aria-hidden='true']")) hidden.remove();
  return copy.textContent;
};

const callsOf = (zeke: ReturnType<typeof stubZeke>, name: string) =>
  zeke.spaceCalls.filter((call) => call.name === name).map((call) => call.args);
const docCallsOf = (zeke: ReturnType<typeof stubZeke>, name: string) =>
  zeke.docCalls.filter((call) => call.name === name).map((call) => call.args);

type SpaceHome = NonNullable<
  Awaited<ReturnType<typeof window.zeke.spaces>>["workspace"]
>["homes"][number];

/** Pushes the Space's home as main would, over the one held. */
async function pushHome(zeke: ReturnType<typeof stubZeke>, home: SpaceHome) {
  const view = await window.zeke.spaces();
  const workspace = view.workspace;
  if (workspace === null) throw new Error("No Spaces view");
  act(() =>
    zeke.pushSpaces({
      ...view,
      workspace: {
        ...workspace,
        homes: [...workspace.homes.filter((each) => each.spaceId !== home.spaceId), home],
      },
    }),
  );
}

const failedHome = (spaceId: string): SpaceHome => ({
  spaceId,
  details: null,
  status: "error",
  fromCache: false,
  reloading: false,
  error: "Zeke could not load this Space.",
  gone: false,
});

describe("A Space's Members (A5)", () => {
  it("lets an editor add people with a role, change a role and remove someone", async () => {
    const zeke = launchEngine();
    const events = user();
    const dialog = await openMembers(events, "Q1 planning");
    expect(
      within(dialog).getByText("A role applies to every document in this Space."),
    ).toBeTruthy();
    expect(within(dialog).getByText("3 members")).toBeTruthy();
    // The person's own row first, with no menu.
    const you = rowOf(dialog, "Ada Lovelace");
    expect(you.textContent).toContain("you");
    expect(within(you).queryByRole("button")).toBeNull();
    expect(within(you).getByText("Can edit")).toBeTruthy();

    // Add Tomás as a commenter.
    await events.type(
      within(dialog).getByRole("combobox", { name: "Add people from Analytical Engine" }),
      "Tom",
    );
    const options = within(dialog).getByRole("listbox", { name: "People" });
    // People already in the Space are never offered.
    expect(within(options).queryByText("Priya Raman")).toBeNull();
    await events.click(within(options).getByRole("option", { name: "Tomás Ruiz" }));
    await events.click(within(dialog).getByRole("button", { name: /^Can edit$/ }));
    await events.click(await screen.findByRole("menuitem", { name: "Can comment" }));
    await events.click(within(dialog).getByRole("button", { name: "Add" }));
    expect(callsOf(zeke, "setSpaceMember")).toEqual([[ada, engineId, q1, "u-tomas", "comment"]]);
    await waitFor(() => expect(within(dialog).getByText("4 members")).toBeTruthy());

    // Each role explained in one line; Dev becomes a viewer.
    await events.click(within(rowOf(dialog, "Dev Malhotra")).getByRole("button"));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: "Can edit" }).textContent).toContain(
      "Change every document here and comment",
    );
    expect(within(menu).getByRole("menuitem", { name: "Can comment" }).textContent).toContain(
      "Read and comment, no changes",
    );
    expect(within(menu).getByRole("menuitem", { name: "Can view" }).textContent).toContain(
      "Read only, no comments",
    );
    await events.click(within(menu).getByRole("menuitem", { name: "Can view" }));
    expect(callsOf(zeke, "setSpaceMember").at(-1)).toEqual([ada, engineId, q1, "u-dev", "view"]);

    // Removing asks once, saying what they lose.
    await events.click(within(rowOf(dialog, "Dev Malhotra")).getByRole("button"));
    await events.click(await screen.findByRole("menuitem", { name: "Remove from Space" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Remove Dev Malhotra?" });
    expect(confirm.textContent).toContain(
      "Dev will lose access to all 2 documents in Q1 planning, including any open right now.",
    );
    await events.click(within(confirm).getByRole("button", { name: "Remove" }));
    expect(callsOf(zeke, "removeSpaceMember")).toEqual([[ada, engineId, q1, "u-dev"]]);
    await waitFor(() => expect(within(dialog).queryByText("Dev Malhotra")).toBeNull());
  });

  it("shows a viewer the list only, and lets them leave", async () => {
    const zeke = launchEngine();
    const events = user();
    const dialog = await openMembers(events, "Board materials");
    expect(within(dialog).queryByRole("combobox")).toBeNull();
    expect(within(dialog).queryByRole("button", { name: /Can edit, Grace Hopper/ })).toBeNull();
    expect(within(rowOf(dialog, "Grace Hopper")).getByText("Can edit")).toBeTruthy();
    expect(within(dialog).getByText("Members who can edit manage members")).toBeTruthy();

    await events.click(within(dialog).getByRole("button", { name: "Leave this Space" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Leave Board materials?" });
    expect(confirm.textContent).toContain(
      "You will lose access to its 0 documents. A member who can edit can add you back.",
    );
    await events.click(within(confirm).getByRole("button", { name: "Leave" }));
    expect(callsOf(zeke, "leaveSpace")).toEqual([[ada, engineId, board]]);
    // Back to the overview, the Space gone from it.
    await screen.findByRole("main", { name: "Spaces" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Members of Board materials" })).toBeNull(),
    );
    expect(within(spacesList()).queryByRole("button", { name: /Board materials/ })).toBeNull();
  });

  it("leaves a newer Members dialog and page alone when Leave answers after a workspace switch", async () => {
    const zeke = launchEngine();
    const events = user();
    const leaving = Promise.withResolvers<{ readonly status: "done"; readonly value: null }>();
    vi.spyOn(window.zeke, "leaveSpace").mockImplementation(() => leaving.promise);
    const reloads = () => docCallsOf(zeke, "refreshDocs").length;
    const dialog = await openMembers(events, "Board materials");
    await events.click(within(dialog).getByRole("button", { name: "Leave this Space" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Leave Board materials?" });
    await events.click(within(confirm).getByRole("button", { name: "Leave" }));
    // Another workspace while Leave is out, then back, where Q1 planning's Members opens.
    const engine = workspacesAs();
    const twoWorkspaces = {
      ...engine,
      accounts: engine.accounts.map((account) => ({
        ...account,
        workspaces: [
          ...(account.status === "loaded" ? account.workspaces : []),
          { id: "w-other", name: "Difference Engine", role: "member" as const },
        ],
      })),
    };
    act(() =>
      zeke.pushWorkspaces({
        ...twoWorkspaces,
        selected: { accountId: ada, workspaceId: "w-other" },
      }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Members of Board materials" })).toBeNull(),
    );
    act(() => zeke.pushWorkspaces(twoWorkspaces));
    const q1Dialog = await openMembers(events, "Q1 planning");
    const before = reloads();
    await act(async () => {
      leaving.resolve({ status: "done", value: null });
      await leaving.promise;
    });
    expect(screen.getByRole("dialog", { name: "Members of Q1 planning" })).toBe(q1Dialog);
    expect(screen.getByRole("main", { name: "Q1 planning" })).toBeTruthy();
    expect(reloads()).toBe(before);
  });

  it("shows a commenter the list only, with no role menus", async () => {
    launchEngine({
      spaceHomes: {
        [q1]: { ...q1Details, role: "comment" },
        [board]: boardDetails,
        [crit]: critDetails,
      },
    });
    const events = user();
    const dialog = await openMembers(events, "Q1 planning");
    expect(within(dialog).queryByRole("combobox")).toBeNull();
    for (const name of ["Priya Raman", "Dev Malhotra"]) {
      expect(within(rowOf(dialog, name)).queryByRole("button")).toBeNull();
    }
  });

  it("keeps the last editor: Leave is disabled and says why", async () => {
    const zeke = launchEngine({
      spaceHomes: {
        [q1]: {
          ...q1Details,
          members: q1Members.map((member) =>
            member.userId === "u-priya" ? { ...member, role: "view" as const } : member,
          ),
        },
        [board]: boardDetails,
        [crit]: critDetails,
      },
    });
    const events = user();
    const dialog = await openMembers(events, "Q1 planning");
    const leave = within(dialog).getByRole("button", { name: "Leave this Space" });
    expect(leave.getAttribute("aria-disabled")).toBe("true");
    expect(leave.getAttribute("aria-describedby")).not.toBeNull();
    expect(document.getElementById(leave.getAttribute("aria-describedby") ?? "")?.textContent).toBe(
      "You are the only member who can edit. Let someone else edit before you leave.",
    );
    await events.click(leave);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(callsOf(zeke, "leaveSpace")).toEqual([]);
  });

  it("explains each role in one line to a viewer too, on every row and none to change", async () => {
    launchEngine();
    const events = user();
    const dialog = await openMembers(events, "Board materials");
    const grace = rowOf(dialog, "Grace Hopper");
    expect(readText(grace)).toContain("Can edit, Change every document here and comment");
    expect(within(grace).getByTitle("Change every document here and comment")).toBeTruthy();
    expect(readText(rowOf(dialog, "Ada Lovelace"))).toContain("Can view, Read only, no comments");
  });

  it("explains each role in the add row's role menu", async () => {
    launchEngine();
    const events = user();
    const dialog = await openMembers(events, "Q1 planning");
    await events.click(within(dialog).getByRole("button", { name: /^Can edit$/ }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: "Can comment" }).textContent).toContain(
      "Read and comment, no changes",
    );
  });

  it("keeps only who is still to add when a later person is refused", async () => {
    const zeke = launchEngine();
    const adding = window.zeke.setSpaceMember.bind(window.zeke);
    window.zeke.setSpaceMember = (...args) =>
      args[3] === "u-tomas"
        ? Promise.resolve({ status: "error", message: "This person can't be added." })
        : adding(...args);
    const events = user();
    const dialog = await openMembers(events, "Design crit");
    const field = within(dialog).getByRole("combobox", {
      name: "Add people from Analytical Engine",
    });
    await events.type(field, "Dev");
    await events.click(within(dialog).getByRole("option", { name: "Dev Malhotra" }));
    await events.type(field, "Tom");
    await events.click(within(dialog).getByRole("option", { name: "Tomás Ruiz" }));
    await events.click(within(dialog).getByRole("button", { name: "Add" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "This person can't be added.",
    );
    expect(callsOf(zeke, "setSpaceMember")).toEqual([[ada, engineId, crit, "u-dev", "edit"]]);
    // Dev was added: only Tomás is still picked.
    expect(within(dialog).queryByRole("button", { name: "Remove Dev Malhotra" })).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Remove Tomás Ruiz" })).toBeTruthy();
  });

  it("says the Space is gone when the person is removed while it is open", async () => {
    const zeke = launchEngine();
    const events = user();
    const dialog = await openMembers(events, "Q1 planning");
    await pushHome(zeke, {
      spaceId: q1,
      details: q1Details,
      status: "loaded",
      fromCache: false,
      reloading: false,
      error: null,
      gone: true,
    });
    expect(
      await within(dialog).findByText(
        "You are not a member of this Space any more, or it was deleted.",
      ),
    ).toBeTruthy();
    expect(within(dialog).queryByRole("list", { name: "Members" })).toBeNull();
    expect(within(dialog).queryByRole("combobox")).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Leave this Space" })).toBeNull();
    // The footer's Close, beside the dialog's own ✕.
    const closes = within(dialog).getAllByRole("button", { name: "Close" });
    expect(closes).toHaveLength(2);
    await events.click(closes[1] ?? dialog);
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Members of Q1 planning" })).toBeNull(),
    );
  });

  it("says why the server refused a change, in the dialog", async () => {
    launchEngine({
      spaceActionAnswer: {
        status: "error",
        message: "A Space needs at least one person who can edit it.",
      },
    });
    const events = user();
    const dialog = await openMembers(events, "Q1 planning");
    await events.click(within(rowOf(dialog, "Priya Raman")).getByRole("button"));
    await events.click(await screen.findByRole("menuitem", { name: "Can view" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "A Space needs at least one person who can edit it.",
    );
    expect(within(rowOf(dialog, "Priya Raman")).getByRole("button").textContent).toContain(
      "Can edit",
    );
  });
});

describe("Renaming, describing and deleting a Space", () => {
  it("lets an editor rename and describe it; a viewer gets no ⋯", async () => {
    const zeke = launchEngine();
    const events = user();
    const home = await openSpace(events, "Q1 planning");
    await events.click(await within(home).findByRole("button", { name: "Space options" }));
    await events.click(await screen.findByRole("menuitem", { name: "Rename" }));
    const rename = await screen.findByRole("dialog", { name: "Rename Space" });
    const field = within(rename).getByRole("textbox", { name: "Name" });
    await events.clear(field);
    await events.type(field, "Q2 planning");
    await events.click(within(rename).getByRole("button", { name: "Save" }));
    expect(callsOf(zeke, "updateSpace")).toEqual([[ada, engineId, q1, { name: "Q2 planning" }]]);
    await screen.findByRole("main", { name: "Q2 planning" });

    await events.click(within(home).getByRole("button", { name: "Space options" }));
    await events.click(await screen.findByRole("menuitem", { name: "Edit description" }));
    const describing = await screen.findByRole("dialog", { name: "Edit description" });
    const text = within(describing).getByRole("textbox", { name: "Description" });
    await events.clear(text);
    await events.click(within(describing).getByRole("button", { name: "Save" }));
    // An empty description clears it.
    expect(callsOf(zeke, "updateSpace").at(-1)).toEqual([ada, engineId, q1, { description: null }]);

    const boardHome = await openSpace(events, "Board materials");
    await within(boardHome).findByRole("button", { name: "Members" });
    expect(within(boardHome).queryByRole("button", { name: "Space options" })).toBeNull();
  });

  it("offers Delete Space to who may, saying its documents are not deleted", async () => {
    const zeke = launchEngine();
    const events = user();
    const home = await openSpace(events, "Q1 planning");
    await events.click(await within(home).findByRole("button", { name: "Space options" }));
    await events.click(await screen.findByRole("menuitem", { name: "Delete Space" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Delete Q1 planning?" });
    expect(confirm.textContent).toContain(
      "Its documents are not deleted: each goes back to its owner's Private docs, and everyone else loses access.",
    );
    await events.click(within(confirm).getByRole("button", { name: "Delete Space" }));
    expect(callsOf(zeke, "deleteSpace")).toEqual([[ada, engineId, q1]]);
    await screen.findByRole("main", { name: "Spaces" });
    expect(docCallsOf(zeke, "refreshDocs").length).toBeGreaterThan(0);
  });

  it("offers an editor who is not the creator no Delete while the creator is in it", async () => {
    launchEngine();
    const events = user();
    const home = await openSpace(events, "Design crit");
    await events.click(await within(home).findByRole("button", { name: "Space options" }));
    const items = (await screen.findAllByRole("menuitem")).map((item) => item.textContent);
    expect(items).toEqual(["Rename", "Edit description"]);
  });

  it("offers any editor Delete once the creator left (the server's canDelete)", async () => {
    launchEngine({
      spaceHomes: {
        [q1]: q1Details,
        [board]: boardDetails,
        [crit]: { ...critDetails, canDelete: true, createdBy: "u-gone" },
      },
    });
    const events = user();
    const home = await openSpace(events, "Design crit");
    await events.click(await within(home).findByRole("button", { name: "Space options" }));
    expect(await screen.findByRole("menuitem", { name: "Delete Space" })).toBeTruthy();
  });
});

/** Shows the doc called `title` in the sidebar: a Space's documents show once it is open. */
async function showRow(events: ReturnType<typeof user>, title: string) {
  if (title !== launchList.title) {
    await openSpace(events, "Q1 planning");
  } else {
    await openDocsPlace(events);
  }
}

/** Opens Docs and the doc called `title`; answers its page. */
async function openDoc(events: ReturnType<typeof user>, title: string) {
  await showRow(events, title);
  await events.click(within(docsNav()).getByRole("button", { name: title }));
  return screen.findByRole("main", { name: title });
}

/** Opens a sidebar doc row's ⋯; answers the menu's item names. */
async function rowMenu(events: ReturnType<typeof user>, title: string) {
  await showRow(events, title);
  await events.click(within(docsNav()).getByRole("button", { name: `Options for ${title}` }));
  return (await screen.findAllByRole("menuitem")).map((item) => item.textContent);
}

describe("Share on a Space's document", () => {
  it("opens the Space's Members instead of per-person sharing", async () => {
    const zeke = launchEngine();
    const events = user();
    const page = await openDoc(events, "Planning offsite notes");
    expect(
      within(page).getByRole("navigation", { name: "Where this doc is" }).textContent,
    ).toContain("Q1 planning");
    await events.click(within(page).getByRole("button", { name: "Share" }));
    const dialog = await screen.findByRole("dialog", { name: "Members of Q1 planning" });
    expect(within(dialog).getByText("Dev Malhotra")).toBeTruthy();
    expect(screen.queryByText(/Share “Planning offsite notes”/)).toBeNull();
    expect(docCallsOf(zeke, "getDocDetails")).toEqual([]);
  });

  it("opens the Members of a Space whose home was never opened, reading it first", async () => {
    const zeke = launchEngine();
    const events = user();
    const page = await openDoc(events, "Q4 business review");
    await events.click(within(page).getByRole("button", { name: "Share" }));
    const dialog = await screen.findByRole("dialog", { name: "Members of Q1 planning" });
    expect(callsOf(zeke, "openSpaceHome")).toContainEqual([ada, engineId, q1]);
    expect(await within(dialog).findByText("Priya Raman")).toBeTruthy();
  });
});

describe("Moving a document into a Space (A6a)", () => {
  it("lists who loses access and that the public link stops working", async () => {
    const zeke = launchEngine();
    const events = user();
    const items = await rowMenu(events, "Launch checklist");
    expect(items).toContain("Move to a Space…");
    await events.click(screen.getByRole("menuitem", { name: "Move to a Space…" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Move “Launch checklist” to a Space",
    });
    expect(
      within(dialog).getByText("Choose the Space. You can only pick Spaces where you can edit."),
    ).toBeTruthy();
    // Only Spaces where Ada can edit, by name: never Board materials.
    expect(within(dialog).getAllByRole("radio").length).toBe(2);
    expect(within(dialog).queryByText("Board materials")).toBeNull();
    await events.click(within(dialog).getByText("Q1 planning"));
    const box = within(dialog).getByRole("region", { name: "Who can open it after the move" });
    await waitFor(() =>
      expect(box.textContent).toContain(
        "Only the 3 members of Q1 planning, each with their Space role. Its current sharing is replaced:",
      ),
    );
    const losses = within(within(box).getByRole("list", { name: "Who loses access" }))
      .getAllByRole("listitem")
      .map(readText);
    // Priya is in Q1 planning: she keeps it with her Space role.
    expect(losses).toEqual([
      "#launch loses access",
      "Tomás Ruiz loses access· not in the Space",
      "The public link stops working",
    ]);
    await events.click(within(dialog).getByRole("button", { name: "Move to Q1 planning" }));
    expect(docCallsOf(zeke, "moveDocToSpace")).toEqual([[ada, engineId, "d-launch", q1]]);
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: /Move “Launch checklist”/ })).toBeNull(),
    );
  });

  it("counts each channel's people and those not in the Space, or names the channel only", async () => {
    const tomasAndOthers = ["u-tomas", "u-x1", "u-x2", "u-x3"];
    launchEngine({
      details: () => ({
        ...launchDetails,
        hasPublicLink: false,
        publicLink: null,
        entries: [
          {
            kind: "channel",
            channelId: "c-launch",
            name: "launch",
            role: "view",
            memberIds: [ada, "u-priya", "u-dev", ...tomasAndOthers],
          },
          {
            kind: "channel",
            channelId: "c-design",
            name: "design",
            role: "view",
            memberIds: [ada, "u-priya"],
          },
          { kind: "channel", channelId: "c-board", name: "board", role: "view" },
          {
            kind: "channel",
            channelId: "c-solo",
            name: "solo",
            role: "view",
            memberIds: ["u-x1"],
          },
        ],
      }),
    });
    const events = user();
    await rowMenu(events, "Launch checklist");
    await events.click(screen.getByRole("menuitem", { name: "Move to a Space…" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Move “Launch checklist” to a Space",
    });
    await events.click(within(dialog).getByText("Q1 planning"));
    const box = within(dialog).getByRole("region", { name: "Who can open it after the move" });
    const losses = await within(box).findByRole("list", { name: "Who loses access" });
    expect(within(losses).getAllByRole("listitem").map(readText)).toEqual([
      "#launch loses access· 7 people, 4 of them not in the Space",
      "#design loses access· 2 people, all in the Space",
      // Ada may not see who is in #board: its name only, no count.
      "#board loses access",
      "#solo loses access· 1 person, not in the Space",
    ]);
  });

  it("names the members of the old Space who are not in the new one", async () => {
    const zeke = launchEngine();
    const events = user();
    const items = await rowMenu(events, "Planning offsite notes");
    expect(items).toContain("Move to another Space…");
    await events.click(screen.getByRole("menuitem", { name: "Move to another Space…" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Move “Planning offsite notes” to Design crit",
    });
    // Its own Space is never offered; Design crit is the only other Space Ada edits.
    expect(within(dialog).getAllByRole("radio").length).toBe(1);
    const box = within(dialog).getByRole("region", { name: "Who can open it after the move" });
    expect(box.textContent).toContain(
      "The 2 members of Design crit gain access, each with their Design crit role.",
    );
    await waitFor(() =>
      expect(box.textContent).toContain(
        "1 person in Q1 planning who isn't in Design crit loses access: Dev Malhotra.",
      ),
    );
    await events.click(within(dialog).getByRole("button", { name: "Move to Design crit" }));
    expect(docCallsOf(zeke, "moveDocToSpace")).toEqual([[ada, engineId, "d-offsite", crit]]);
  });

  it("waits for who has the doc before Move, and says so when that can't be read", async () => {
    launchEngine();
    const details = Promise.withResolvers<Awaited<ReturnType<typeof window.zeke.getDocDetails>>>();
    window.zeke.getDocDetails = () => details.promise;
    const events = user();
    await rowMenu(events, "Launch checklist");
    await events.click(screen.getByRole("menuitem", { name: "Move to a Space…" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Move “Launch checklist” to a Space",
    });
    const move = within(dialog).getByRole("button", { name: /^Move to / });
    expect(within(dialog).getByRole("status").textContent).toContain("Checking who has it now…");
    expect(move).toHaveProperty("disabled", true);
    act(() => details.resolve({ status: "error", message: "Zeke could not reach the server." }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "Zeke could not reach the server.",
    );
    expect(move).toHaveProperty("disabled", true);
  });

  it("waits for the chosen Space's members before Move, and says so when they can't be read", async () => {
    const zeke = launchEngine({ spaceHomes: { [q1]: q1Details, [board]: boardDetails } });
    const events = user();
    await rowMenu(events, "Planning offsite notes");
    await events.click(screen.getByRole("menuitem", { name: "Move to another Space…" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Move “Planning offsite notes” to Design crit",
    });
    // Design crit's home never answers: nobody can say who loses access yet.
    const move = within(dialog).getByRole("button", { name: "Move to Design crit" });
    await waitFor(() =>
      expect(callsOf(zeke, "openSpaceHome")).toContainEqual([ada, engineId, crit]),
    );
    expect(within(dialog).getByText("Checking who loses access…")).toBeTruthy();
    expect(move).toHaveProperty("disabled", true);
    await pushHome(zeke, failedHome(crit));
    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "Zeke could not load this Space.",
    );
    expect(move).toHaveProperty("disabled", true);
    await events.click(move);
    expect(docCallsOf(zeke, "moveDocToSpace")).toEqual([]);
  });

  it("keeps a target's members unknown out of the losses: nobody is named until they are read", async () => {
    const zeke = launchEngine({ spaceHomes: { [board]: boardDetails, [crit]: critDetails } });
    const events = user();
    await rowMenu(events, "Launch checklist");
    await events.click(screen.getByRole("menuitem", { name: "Move to a Space…" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Move “Launch checklist” to a Space",
    });
    await events.click(within(dialog).getByText("Q1 planning"));
    const box = within(dialog).getByRole("region", { name: "Who can open it after the move" });
    // Q1 planning's members are not read yet: Priya, who is one, is never listed as losing it.
    await waitFor(() => expect(callsOf(zeke, "openSpaceHome")).toContainEqual([ada, engineId, q1]));
    expect(within(box).queryByRole("list", { name: "Who loses access" })).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Move to Q1 planning" })).toHaveProperty(
      "disabled",
      true,
    );
    await pushHome(zeke, {
      spaceId: q1,
      details: q1Details,
      status: "loaded",
      fromCache: false,
      reloading: false,
      error: null,
      gone: false,
    });
    const losses = await within(box).findByRole("list", { name: "Who loses access" });
    expect(losses.textContent).not.toContain("Priya");
    expect(within(dialog).getByRole("button", { name: "Move to Q1 planning" })).toHaveProperty(
      "disabled",
      false,
    );
  });

  it("never moves on a target's cached members: it waits for the server, and says so when it fails", async () => {
    const zeke = launchEngine({ spaceHomes: { [board]: boardDetails, [crit]: critDetails } });
    const events = user();
    await rowMenu(events, "Launch checklist");
    await events.click(screen.getByRole("menuitem", { name: "Move to a Space…" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Move “Launch checklist” to a Space",
    });
    await events.click(within(dialog).getByText("Q1 planning"));
    const box = within(dialog).getByRole("region", { name: "Who can open it after the move" });
    const move = within(dialog).getByRole("button", { name: "Move to Q1 planning" });
    const cached: SpaceHome = {
      spaceId: q1,
      details: q1Details,
      status: "loaded",
      fromCache: true,
      reloading: true,
      error: null,
      gone: false,
    };
    await pushHome(zeke, cached);
    expect(within(box).getByText(/Checking who has it now…/)).toBeTruthy();
    expect(within(box).queryByRole("list", { name: "Who loses access" })).toBeNull();
    expect(move).toHaveProperty("disabled", true);
    await pushHome(zeke, {
      ...cached,
      reloading: false,
      error: "Zeke could not reach the server.",
    });
    expect((await within(box).findByRole("alert")).textContent).toBe(
      "Zeke could not reach the server.",
    );
    expect(move).toHaveProperty("disabled", true);
    await events.click(move);
    expect(docCallsOf(zeke, "moveDocToSpace")).toEqual([]);
  });

  it("never moves on members read earlier while a newer read is out or failed", async () => {
    const zeke = launchEngine({ spaceHomes: { [board]: boardDetails, [crit]: critDetails } });
    const events = user();
    await rowMenu(events, "Launch checklist");
    await events.click(screen.getByRole("menuitem", { name: "Move to a Space…" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Move “Launch checklist” to a Space",
    });
    await events.click(within(dialog).getByText("Q1 planning"));
    const box = within(dialog).getByRole("region", { name: "Who can open it after the move" });
    const move = within(dialog).getByRole("button", { name: "Move to Q1 planning" });
    const read: SpaceHome = {
      spaceId: q1,
      details: q1Details,
      status: "loaded",
      fromCache: false,
      reloading: true,
      error: null,
      gone: false,
    };
    await pushHome(zeke, read);
    expect(within(box).getByText(/Checking who has it now…/)).toBeTruthy();
    expect(within(box).queryByRole("list", { name: "Who loses access" })).toBeNull();
    expect(move).toHaveProperty("disabled", true);
    await pushHome(zeke, { ...read, reloading: false, error: "Zeke could not reach the server." });
    expect((await within(box).findByRole("alert")).textContent).toBe(
      "Zeke could not reach the server.",
    );
    expect(within(box).queryByRole("list", { name: "Who loses access" })).toBeNull();
    expect(move).toHaveProperty("disabled", true);
    await events.click(move);
    expect(docCallsOf(zeke, "moveDocToSpace")).toEqual([]);
  });

  it("says why a move was refused, and keeps the dialog open", async () => {
    launchEngine({
      placeAnswer: { status: "error", message: "Your role in this Space does not allow this." },
    });
    const events = user();
    await rowMenu(events, "Launch checklist");
    await events.click(screen.getByRole("menuitem", { name: "Move to a Space…" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Move “Launch checklist” to a Space",
    });
    const move = within(dialog).getByRole("button", { name: /^Move to / });
    await waitFor(() => expect(move).toHaveProperty("disabled", false));
    await events.click(move);
    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "Your role in this Space does not allow this.",
    );
  });
});

describe("Make private (A6b)", () => {
  it("names each member who loses access, for the owner only", async () => {
    const zeke = launchEngine();
    const events = user();
    const items = await rowMenu(events, "Planning offsite notes");
    expect(items).toContain("Make private");
    await events.click(screen.getByRole("menuitem", { name: "Make private" }));
    const confirm = await screen.findByRole("alertdialog", {
      name: "Make “Planning offsite notes” private?",
    });
    expect(confirm.textContent).toContain(
      "You made this doc. It moves out of Q1 planning into your Private docs, and only you will be able to open it.",
    );
    await waitFor(() => expect(confirm.textContent).toContain("2 people lose access"));
    const lost = within(within(confirm).getByRole("list", { name: "Who loses access" }))
      .getAllByRole("listitem")
      .map(readText);
    expect(lost).toEqual(["Dev Malhotra", "Priya Raman"]);
    await events.click(within(confirm).getByRole("button", { name: "Make private" }));
    expect(docCallsOf(zeke, "makeDocPrivate")).toEqual([[ada, engineId, "d-offsite"]]);
  });

  it("waits for the Space's members before Make private, and says so when they can't be read", async () => {
    const zeke = launchEngine({ spaceHomes: { [board]: boardDetails, [crit]: critDetails } });
    const events = user();
    await rowMenu(events, "Planning offsite notes");
    await events.click(screen.getByRole("menuitem", { name: "Make private" }));
    const confirm = await screen.findByRole("alertdialog", {
      name: "Make “Planning offsite notes” private?",
    });
    const button = within(confirm).getByRole("button", { name: "Make private" });
    expect(within(confirm).getByText("Checking who loses access…")).toBeTruthy();
    expect(button).toHaveProperty("disabled", true);
    await pushHome(zeke, failedHome(q1));
    expect((await within(confirm).findByRole("alert")).textContent).toBe(
      "Zeke could not load this Space.",
    );
    expect(button).toHaveProperty("disabled", true);
    await events.click(button);
    expect(docCallsOf(zeke, "makeDocPrivate")).toEqual([]);
  });

  it("never makes private on cached members: it waits for the server, and says so when it fails", async () => {
    const zeke = launchEngine({ spaceHomes: { [board]: boardDetails, [crit]: critDetails } });
    const events = user();
    await rowMenu(events, "Planning offsite notes");
    await events.click(screen.getByRole("menuitem", { name: "Make private" }));
    const confirm = await screen.findByRole("alertdialog", {
      name: "Make “Planning offsite notes” private?",
    });
    const button = within(confirm).getByRole("button", { name: "Make private" });
    const cached: SpaceHome = {
      spaceId: q1,
      details: q1Details,
      status: "loaded",
      fromCache: true,
      reloading: true,
      error: null,
      gone: false,
    };
    await pushHome(zeke, cached);
    expect(within(confirm).getByText("Checking who loses access…")).toBeTruthy();
    expect(within(confirm).queryByRole("list", { name: "Who loses access" })).toBeNull();
    expect(button).toHaveProperty("disabled", true);
    await pushHome(zeke, {
      ...cached,
      reloading: false,
      error: "Zeke could not reach the server.",
    });
    expect((await within(confirm).findByRole("alert")).textContent).toBe(
      "Zeke could not reach the server.",
    );
    expect(button).toHaveProperty("disabled", true);
    await events.click(button);
    expect(docCallsOf(zeke, "makeDocPrivate")).toEqual([]);
  });

  it("never makes private on members read earlier while a newer read is out or failed", async () => {
    const zeke = launchEngine({ spaceHomes: { [board]: boardDetails, [crit]: critDetails } });
    const events = user();
    await rowMenu(events, "Planning offsite notes");
    await events.click(screen.getByRole("menuitem", { name: "Make private" }));
    const confirm = await screen.findByRole("alertdialog", {
      name: "Make “Planning offsite notes” private?",
    });
    const button = within(confirm).getByRole("button", { name: "Make private" });
    const read: SpaceHome = {
      spaceId: q1,
      details: q1Details,
      status: "loaded",
      fromCache: false,
      reloading: true,
      error: null,
      gone: false,
    };
    await pushHome(zeke, read);
    expect(within(confirm).getByText("Checking who loses access…")).toBeTruthy();
    expect(within(confirm).queryByRole("list", { name: "Who loses access" })).toBeNull();
    expect(button).toHaveProperty("disabled", true);
    await pushHome(zeke, { ...read, reloading: false, error: "Zeke could not reach the server." });
    expect((await within(confirm).findByRole("alert")).textContent).toBe(
      "Zeke could not reach the server.",
    );
    expect(within(confirm).queryByRole("list", { name: "Who loses access" })).toBeNull();
    expect(button).toHaveProperty("disabled", true);
    await events.click(button);
    expect(docCallsOf(zeke, "makeDocPrivate")).toEqual([]);
  });

  it("reads the Space again when reopened after a failed read, once, and says so while it does", async () => {
    const zeke = launchEngine({ spaceHomes: { [board]: boardDetails, [crit]: critDetails } });
    const events = user();
    const openConfirm = async () => {
      await rowMenu(events, "Planning offsite notes");
      await events.click(screen.getByRole("menuitem", { name: "Make private" }));
      return screen.findByRole("alertdialog", { name: "Make “Planning offsite notes” private?" });
    };
    let confirm = await openConfirm();
    const offline: SpaceHome = {
      spaceId: q1,
      details: q1Details,
      status: "loaded",
      fromCache: true,
      reloading: false,
      error: "Zeke could not reach the server.",
      gone: false,
    };
    await pushHome(zeke, offline);
    expect((await within(confirm).findByRole("alert")).textContent).toBe(
      "Zeke could not reach the server.",
    );
    await events.click(within(confirm).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    const opensBefore = callsOf(zeke, "openSpaceHome").length;

    confirm = await openConfirm();
    await waitFor(() => expect(callsOf(zeke, "openSpaceHome").length).toBe(opensBefore + 1));
    expect(callsOf(zeke, "openSpaceHome").at(-1)).toEqual([ada, engineId, q1]);
    await pushHome(zeke, { ...offline, reloading: true });
    expect(await within(confirm).findByText("Checking who loses access…")).toBeTruthy();
    expect(within(confirm).queryByRole("alert")).toBeNull();
    await pushHome(zeke, { ...offline, reloading: false });
    expect((await within(confirm).findByRole("alert")).textContent).toBe(
      "Zeke could not reach the server.",
    );
    // The retry failed too: it is not tried again on its own.
    expect(callsOf(zeke, "openSpaceHome").length).toBe(opensBefore + 1);
    expect(within(confirm).getByRole("button", { name: "Make private" })).toHaveProperty(
      "disabled",
      true,
    );
  });

  it("says the members could not be read when only a cached list is held and nothing reads it again", async () => {
    const zeke = launchEngine({ spaceHomes: { [board]: boardDetails, [crit]: critDetails } });
    const events = user();
    await rowMenu(events, "Planning offsite notes");
    await events.click(screen.getByRole("menuitem", { name: "Make private" }));
    const confirm = await screen.findByRole("alertdialog", {
      name: "Make “Planning offsite notes” private?",
    });
    await pushHome(zeke, {
      spaceId: q1,
      details: q1Details,
      status: "loaded",
      fromCache: true,
      reloading: false,
      error: null,
      gone: false,
    });
    expect((await within(confirm).findByRole("alert")).textContent).toBe(
      "Zeke could not load this Space's members.",
    );
  });

  it("is never offered to someone who is not the owner", async () => {
    launchEngine();
    const events = user();
    const items = await rowMenu(events, "Q4 business review");
    expect(items).not.toContain("Make private");
    expect(items.some((item) => item?.startsWith("Move to"))).toBe(false);
  });
});

describe("Deleting a Space's document", () => {
  it("is not offered to a workspace admin for being one, while owner and creator are in it", async () => {
    const zeke = launchEngine({
      role: "admin",
      spaces: adaSpaces([
        summaryOf({ ...q1Details, createdBy: "u-priya" }),
        summaryOf(boardDetails),
        summaryOf(critDetails),
      ]),
      spaceHomes: {
        [q1]: { ...q1Details, createdBy: "u-priya" },
        [board]: boardDetails,
        [crit]: critDetails,
      },
    });
    const events = user();
    await rowMenu(events, "Q4 business review");
    // The menu reads the Space's members for its rule; still no Delete once they came.
    await waitFor(() => expect(callsOf(zeke, "openSpaceHome")).toContainEqual([ada, engineId, q1]));
    const items = (await screen.findAllByRole("menuitem")).map((item) => item.textContent);
    expect(items).not.toContain("Delete");
    expect(items).toContain("Rename");
  });

  it("is offered to the Space's creator, and to an editor once owner and creator are gone", async () => {
    launchEngine();
    const events = user();
    // Ada created Q1 planning (`fakeSpaceDetails`): she may delete Priya's doc.
    expect(await rowMenu(events, "Q4 business review")).toContain("Delete");
    cleanup();

    launchEngine({
      spaces: adaSpaces([
        summaryOf({ ...q1Details, createdBy: "u-gone" }),
        summaryOf(boardDetails),
        summaryOf(critDetails),
      ]),
      spaceHomes: {
        [q1]: {
          ...q1Details,
          createdBy: "u-gone",
          members: q1Members.filter((member) => member.userId !== "u-priya"),
        },
        [board]: boardDetails,
        [crit]: critDetails,
      },
    });
    const again = user();
    await openSpace(again, "Q1 planning");
    await again.click(
      within(docsNav()).getByRole("button", { name: "Options for Q4 business review" }),
    );
    expect(await screen.findByRole("menuitem", { name: "Delete" })).toBeTruthy();
  });
});

describe("A Space document open when access ends", () => {
  it("shows the access-ended page", async () => {
    const zeke = launchEngine();
    const events = user();
    const page = await openDoc(events, "Planning offsite notes");
    const ended: DocSessionState = {
      sessionId: "s-1",
      accountId: ada,
      workspaceId: engineId,
      docId: offsite.id,
      status: "access-ended",
      role: "edit",
      canEdit: false,
      unsupportedFormat: false,
      synced: true,
      unsentCount: 0,
      unsentConflict: null,
      hasUnsentRescue: false,
      problem: null,
      sizeLimit: "under",
    };
    act(() => zeke.pushDocSessionEvent({ kind: "state", state: ended }));
    expect(
      await within(page).findByRole("heading", { name: "You no longer have access to this doc" }),
    ).toBeTruthy();
  });
});
