// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { MembersViewEncoded, WorkspaceRole, WorkspacesViewEncoded } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { todayInputValue } from "../src/renderer/lib/days.ts";
import {
  adaAccount,
  emptyMembers,
  emptyMessages,
  emptyView,
  emptyWorkspaces,
  installDialogShims,
  openMembers,
  stubZeke,
} from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const oneAccount = { ...emptyView, accounts: [adaAccount] };
const engine = { id: "w-engine", name: "Analytical Engine", role: "owner" } as const;
const notes = { id: "w-notes", name: "notes", role: "member" } as const;

const engineSelected = {
  ...emptyWorkspaces,
  accounts: [{ accountId: adaAccount.id, status: "loaded", workspaces: [engine, notes] }],
  selected: { accountId: adaAccount.id, workspaceId: engine.id },
} satisfies WorkspacesViewEncoded;

/** The same workspaces, with the person `role` in the Analytical Engine. */
const workspacesAs = (role: WorkspaceRole): WorkspacesViewEncoded => ({
  ...engineSelected,
  accounts: [
    { accountId: adaAccount.id, status: "loaded", workspaces: [{ ...engine, role }, notes] },
  ],
});

type MemberEncoded = NonNullable<MembersViewEncoded["workspace"]>["members"][number];
type InviteEncoded = NonNullable<NonNullable<MembersViewEncoded["workspace"]>["invites"]>[number];

const person = (
  userId: string,
  name: string,
  role: WorkspaceRole,
  extra: Partial<MemberEncoded> = {},
): MemberEncoded => ({
  userId,
  name,
  email: `${userId}@test.invalid`,
  image: null,
  role,
  accessEndsAt: null,
  joinedAt: "2026-11-01T12:00:00.000Z",
  accessEnded: false,
  isYou: false,
  ...extra,
});

/** One person of each role, owner first, as the main process orders them. */
const people = [
  person("u-owner", "Ada Lovelace", "owner"),
  person("u-admin", "Charles Babbage", "admin"),
  person("u-member", "Mary Somerville", "member"),
  person("u-guest", "Alan Turing", "guest", { accessEndsAt: "2026-12-12T12:00:00.000Z" }),
];

const memberLink: InviteEncoded = {
  id: "00000000-0000-4000-8000-0000000000a1",
  role: "member",
  createdAt: "2026-11-27T12:00:00.000Z",
  expiresAt: "2026-12-04T12:00:00.000Z",
  guestAccessEndsAt: null,
  createdByName: "Ada Lovelace",
};

const relativeDay = (days: number) => {
  const date = new Date();
  date.setDate(date.getDate() + days);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return {
    day: `${date.getFullYear()}-${month}-${day}`,
    iso: new Date(date.getFullYear(), date.getMonth(), date.getDate(), 12).toISOString(),
  };
};

const guestLink: InviteEncoded = {
  id: "00000000-0000-4000-8000-0000000000a2",
  role: "guest",
  createdAt: "2026-11-27T12:00:00.000Z",
  expiresAt: "2026-12-04T12:00:00.000Z",
  guestAccessEndsAt: relativeDay(30).iso,
  createdByName: null,
};

/**
 * The Analytical Engine's members as seen by the person with `you`'s role;
 * the owner and admins also see the live links.
 */
const membersAs = (
  you: WorkspaceRole,
  extra: Partial<NonNullable<MembersViewEncoded["workspace"]>> = {},
): MembersViewEncoded => ({
  ...emptyMembers,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engine.id,
    status: "loaded",
    members: people.map((member) => ({ ...member, isYou: member.role === you })),
    invites: you === "owner" || you === "admin" ? [memberLink, guestLink] : null,
    createdInvite: null,
    ...extra,
  },
});

const rowOf = async (name: string) => {
  const list = await screen.findByRole("list", { name: "People" });
  const row = within(list)
    .getAllByRole("listitem")
    .find((item) => item.textContent?.includes(name));
  if (row === undefined) throw new Error(`No row for ${name}`);
  return row;
};

/** The names of a row's controls, buttons and role pickers alike. */
const controlsOf = async (name: string) => {
  const row = await rowOf(name);
  return [...within(row).queryAllByRole("button"), ...within(row).queryAllByRole("combobox")].map(
    (control) => control.getAttribute("aria-label") ?? control.textContent,
  );
};

const optionsOf = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
  await user.click(screen.getByRole("combobox", { name: `Role of ${name}` }));
  const options = (await screen.findAllByRole("option")).map((option) => option.textContent);
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
  return options;
};

describe("The members page", () => {
  it("is a section of Settings, and lists everyone in plain words", async () => {
    stubZeke({ view: oneAccount, workspaces: engineSelected, members: membersAs("member") });
    const user = userEvent.setup();
    render(<App />);
    await openMembers(user);
    expect(screen.getByRole("heading", { level: 1, name: "Members" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Members" }).getAttribute("aria-current")).toBe(
      "page",
    );
    const list = screen.getByRole("list", { name: "People" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual([
      "AAda Lovelaceu-owner@test.invalidOwner",
      "CCharles Babbageu-admin@test.invalidAdmin",
      "MMary SomervilleYouu-member@test.invalidMember",
      "AAlan TuringGuestu-guest@test.invalidAccess ends 12 Dec 2026Guest",
    ]);
  });

  it("says when a guest's access has ended", async () => {
    const ended = membersAs("member");
    stubZeke({
      view: oneAccount,
      workspaces: engineSelected,
      members: {
        ...ended,
        workspace: ended.workspace && {
          ...ended.workspace,
          members: ended.workspace.members.map((member) =>
            member.role === "guest" ? { ...member, accessEnded: true } : member,
          ),
        },
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await openMembers(user);
    expect((await rowOf("Alan Turing")).textContent).toContain("Access ended 12 Dec 2026");
  });

  it("goes back to the workspace's channel from the rail's Home, and for another selection", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: engineSelected,
      members: membersAs("owner"),
    });
    const user = userEvent.setup();
    render(<App />);
    await openMembers(user);
    const places = screen.getByRole("navigation", { name: "Places" });
    await user.click(within(places).getByRole("button", { name: "Home" }));
    expect(screen.getByRole("heading", { level: 1, name: "Analytical Engine" })).toBeTruthy();
    expect(screen.getByText("Loading the channels…")).toBeTruthy();

    await openMembers(user);
    act(() =>
      zeke.pushWorkspaces({
        ...engineSelected,
        selected: { accountId: adaAccount.id, workspaceId: notes.id },
      }),
    );
    expect(screen.getByRole("heading", { level: 1, name: "notes" })).toBeTruthy();
    expect(screen.queryByRole("list", { name: "People" })).toBeNull();
  });

  it("never shows another workspace's people while the view catches up", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: {
        ...engineSelected,
        selected: { accountId: adaAccount.id, workspaceId: notes.id },
      },
      members: membersAs("owner"),
    });
    const user = userEvent.setup();
    render(<App />);
    await openMembers(user);
    expect((await within(screen.getByRole("main")).findByRole("status")).textContent).toBe(
      "Loading the people in this workspace…",
    );
    expect(screen.queryByText("Charles Babbage")).toBeNull();
    act(() =>
      zeke.pushMembers({
        ...membersAs("member"),
        workspace: { ...membersAs("member").workspace!, workspaceId: notes.id, invites: null },
      }),
    );
    expect(await screen.findByText("Charles Babbage")).toBeTruthy();
  });

  it("says it is loading, and offers Try again when the list could not load", async () => {
    const loading = membersAs("owner", { status: "loading", members: [], invites: null });
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: engineSelected,
      members: loading,
      answerMembers: { refreshMembers: membersAs("owner") },
    });
    const user = userEvent.setup();
    render(<App />);
    await openMembers(user);
    expect((await within(screen.getByRole("main")).findByRole("status")).textContent).toBe(
      "Loading the people in this workspace…",
    );
    act(() =>
      zeke.pushMembers(membersAs("owner", { status: "unreachable", members: [], invites: null })),
    );
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Zeke could not load the people in this workspace.",
    );
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(zeke.memberCalls).toEqual([{ name: "refreshMembers", arguments: [] }]);
    expect(await screen.findByText("Charles Babbage")).toBeTruthy();
  });

  it("shows the members notice, also on another page once the workspace is gone", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: engineSelected,
      members: membersAs("owner"),
    });
    const user = userEvent.setup();
    render(<App />);
    await openMembers(user);
    const refused = "Only the owner can do that.";
    act(() => zeke.pushMembers({ ...membersAs("owner"), notice: refused }));
    expect((await screen.findByRole("alert")).textContent).toBe(refused);

    const gone = "You are no longer in Analytical Engine.";
    act(() => {
      zeke.pushWorkspaces({
        ...emptyWorkspaces,
        accounts: [{ accountId: adaAccount.id, status: "loaded", workspaces: [notes] }],
        selected: { accountId: adaAccount.id, workspaceId: notes.id },
      });
      zeke.pushMembers({ ...emptyMembers, notice: gone });
    });
    expect(screen.getByRole("heading", { level: 1, name: "notes" })).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toBe(gone);
  });
});

describe("Who sees which buttons", () => {
  const endDate = "Change end date for Alan Turing";

  it("the owner manages everyone but themselves, and cannot leave", async () => {
    stubZeke({ view: oneAccount, workspaces: engineSelected, members: membersAs("owner") });
    const user = userEvent.setup();
    render(<App />);
    await openMembers(user);
    expect(await controlsOf("Ada Lovelace")).toEqual([]);
    expect(await controlsOf("Charles Babbage")).toEqual([
      "Remove Charles Babbage",
      "Role of Charles Babbage",
    ]);
    expect(await controlsOf("Mary Somerville")).toEqual([
      "Remove Mary Somerville",
      "Role of Mary Somerville",
    ]);
    expect(await controlsOf("Alan Turing")).toEqual([
      endDate,
      "Remove Alan Turing",
      "Role of Alan Turing",
    ]);
    expect(await optionsOf(user, "Mary Somerville")).toEqual(["Admin", "Member", "Guest"]);
    expect(await optionsOf(user, "Charles Babbage")).toEqual(["Admin", "Member", "Guest"]);
    expect(screen.queryByRole("button", { name: "Leave workspace" })).toBeNull();
  });

  it("an admin manages members and guests, never the owner or another admin's role", async () => {
    stubZeke({ view: oneAccount, workspaces: engineSelected, members: membersAs("admin") });
    const user = userEvent.setup();
    render(<App />);
    await openMembers(user);
    expect(await controlsOf("Ada Lovelace")).toEqual([]);
    expect(await controlsOf("Charles Babbage")).toEqual([]);
    expect(await controlsOf("Mary Somerville")).toEqual([
      "Remove Mary Somerville",
      "Role of Mary Somerville",
    ]);
    expect(await controlsOf("Alan Turing")).toEqual([
      endDate,
      "Remove Alan Turing",
      "Role of Alan Turing",
    ]);
    expect(await optionsOf(user, "Mary Somerville")).toEqual(["Member", "Guest"]);
    expect(await optionsOf(user, "Alan Turing")).toEqual(["Member", "Guest"]);
    expect(screen.getByRole("button", { name: "Leave workspace" })).toBeTruthy();
  });

  it.each(["member", "guest"] as const)(
    "a %s manages nobody, sees no invite links, and can leave",
    async (role) => {
      stubZeke({ view: oneAccount, workspaces: engineSelected, members: membersAs(role) });
      const user = userEvent.setup();
      render(<App />);
      await openMembers(user);
      for (const member of people) {
        expect(await controlsOf(member.name)).toEqual([]);
      }
      expect(screen.queryByRole("heading", { name: "Invite by email" })).toBeNull();
      expect(screen.queryByRole("heading", { name: "Invite links" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Create link" })).toBeNull();
      expect(screen.getByRole("button", { name: "Leave workspace" })).toBeTruthy();
    },
  );
});

describe("Managing people", () => {
  it("changes a role with exactly one call for the workspace on screen", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: engineSelected,
      members: membersAs("owner"),
    });
    const user = userEvent.setup();
    render(<App />);
    await openMembers(user);
    await user.click(await screen.findByRole("combobox", { name: "Role of Mary Somerville" }));
    await user.click(await screen.findByRole("option", { name: "Admin" }));
    expect(zeke.memberCalls).toEqual([
      { name: "changeMemberRole", arguments: [adaAccount.id, engine.id, "u-member", "admin"] },
    ]);
  });

  it("removes a person only after the confirmation, and Cancel sends nothing", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: engineSelected,
      members: membersAs("owner"),
    });
    const user = userEvent.setup();
    render(<App />);
    await openMembers(user);
    const remove = await screen.findByRole("button", { name: "Remove Mary Somerville" });
    await user.click(remove);
    const confirm = await screen.findByRole("alertdialog", { name: "Remove Mary Somerville?" });
    expect(confirm.textContent).toContain(
      "They lose access to Analytical Engine at once. They can come back only with a new invite.",
    );
    await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(remove));
    expect(zeke.memberCalls).toEqual([]);

    await user.click(remove);
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Remove" }),
    );
    expect(zeke.memberCalls).toEqual([
      { name: "removeMember", arguments: [adaAccount.id, engine.id, "u-member"] },
    ]);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("changes a guest's end date, starting from the current one", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: engineSelected,
      members: membersAs("admin"),
    });
    const user = userEvent.setup();
    render(<App />);
    await openMembers(user);
    await user.click(
      await screen.findByRole("button", { name: "Change end date for Alan Turing" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "When access ends" });
    const field = within(dialog).getByLabelText("Last day");
    expect(field instanceof HTMLInputElement && field.value).toBe("2026-12-12");
    // A day that has passed cannot be picked; the main process checks again.
    expect(field.getAttribute("min")).toBe(todayInputValue());
    const nextEndDay = relativeDay(30).day;
    await user.clear(field);
    await user.type(field, nextEndDay);
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(zeke.memberCalls).toEqual([
      { name: "setGuestAccessEnd", arguments: [adaAccount.id, engine.id, "u-guest", nextEndDay] },
    ]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("clears a guest's end date", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: engineSelected,
      members: membersAs("owner"),
    });
    const user = userEvent.setup();
    render(<App />);
    await openMembers(user);
    await user.click(
      await screen.findByRole("button", { name: "Change end date for Alan Turing" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "When access ends" });
    await user.click(within(dialog).getByRole("button", { name: "Remove end date" }));
    expect(zeke.memberCalls).toEqual([
      { name: "setGuestAccessEnd", arguments: [adaAccount.id, engine.id, "u-guest", null] },
    ]);
  });

  it("sets an end date for a guest without one, and keeps the dialog open on a problem", async () => {
    const withoutEnd = membersAs("owner");
    const noEnd: MembersViewEncoded = {
      ...withoutEnd,
      workspace: withoutEnd.workspace && {
        ...withoutEnd.workspace,
        members: withoutEnd.workspace.members.map((member) =>
          member.role === "guest" ? { ...member, accessEndsAt: null } : member,
        ),
      },
    };
    const problem = "Zeke could not reach the server. Check your connection, then try again.";
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: engineSelected,
      members: noEnd,
      answerMembers: { setGuestAccessEnd: { ...noEnd, notice: problem } },
    });
    const user = userEvent.setup();
    render(<App />);
    await openMembers(user);
    await user.click(await screen.findByRole("button", { name: "Set end date for Alan Turing" }));
    const dialog = await screen.findByRole("dialog", { name: "When access ends" });
    expect(within(dialog).queryByRole("button", { name: "Remove end date" })).toBeNull();
    const save = within(dialog).getByRole("button", { name: "Save" });
    expect(save.hasAttribute("disabled") || save.hasAttribute("data-disabled")).toBe(true);
    const endDay = relativeDay(14).day;
    await user.type(within(dialog).getByLabelText("Last day"), endDay);
    await user.click(save);
    expect(zeke.memberCalls).toEqual([
      { name: "setGuestAccessEnd", arguments: [adaAccount.id, engine.id, "u-guest", endDay] },
    ]);
    expect((await within(dialog).findByRole("alert")).textContent).toBe(problem);
    expect(screen.getByRole("dialog", { name: "When access ends" })).toBeTruthy();
  });

  it("warns that leaving deletes the messages not sent in the workspace", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: engineSelected,
      members: membersAs("member"),
      messages: {
        ...emptyMessages,
        unsentCounts: [
          {
            accountId: adaAccount.id,
            workspaceId: engine.id,
            channelId: "c-1",
            waiting: 2,
            notSent: 1,
            gone: 0,
          },
          {
            accountId: adaAccount.id,
            workspaceId: notes.id,
            channelId: "c-2",
            waiting: 5,
            notSent: 0,
            gone: 0,
          },
        ],
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await openMembers(user);
    await user.click(await screen.findByRole("button", { name: "Leave workspace" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Leave Analytical Engine?" });
    expect(confirm.textContent).toContain("3 messages have not been sent. Leaving deletes them.");
    await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(zeke.memberCalls).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Leave workspace" }));
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Leave anyway" }),
    );
    expect(zeke.memberCalls).toEqual([
      { name: "leaveWorkspace", arguments: [adaAccount.id, engine.id] },
    ]);
  });

  it("warns that leaving deletes any unsent messages when they could not be checked", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: engineSelected,
      members: membersAs("member"),
      // The account's file was busy: none counted, but there may be some.
      messages: { ...emptyMessages, uncheckedAccounts: [adaAccount.id] },
    });
    const user = userEvent.setup();
    render(<App />);
    await openMembers(user);
    await user.click(await screen.findByRole("button", { name: "Leave workspace" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Leave Analytical Engine?" });
    expect(confirm.textContent).toContain(
      "Zeke could not check for unsent messages. Leaving deletes any there are.",
    );
    expect(within(confirm).getByRole("button", { name: "Leave anyway" })).toBeTruthy();
  });

  it("leaves after the confirmation, and follows the selection the main process moves", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: engineSelected,
      members: membersAs("member"),
    });
    const user = userEvent.setup();
    render(<App />);
    await openMembers(user);
    await user.click(await screen.findByRole("button", { name: "Leave workspace" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Leave Analytical Engine?" });
    await user.click(within(confirm).getByRole("button", { name: "Leave" }));
    expect(zeke.memberCalls).toEqual([
      { name: "leaveWorkspace", arguments: [adaAccount.id, engine.id] },
    ]);
    act(() => {
      zeke.pushWorkspaces({
        ...emptyWorkspaces,
        accounts: [{ accountId: adaAccount.id, status: "loaded", workspaces: [notes] }],
        selected: { accountId: adaAccount.id, workspaceId: notes.id },
      });
      zeke.pushMembers({ ...emptyMembers, workspace: null });
    });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(screen.getByRole("heading", { level: 1, name: "notes" })).toBeTruthy();
    expect(screen.getByText("Loading the channels…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Analytical Engine" })).toBeNull();
    expect(screen.queryByText("Mary Somerville")).toBeNull();
  });
});

const filters = () => screen.getByRole("group", { name: "Filter by role" });
const shownNames = () =>
  within(screen.getByRole("list", { name: "People" }))
    .getAllByRole("listitem")
    .map((row) => row.querySelector(".font-medium")?.textContent);

describe("The directory", () => {
  it("counts each role in its pill and shows only that role when pressed", async () => {
    stubZeke({ view: oneAccount, workspaces: engineSelected, members: membersAs("member") });
    const user = userEvent.setup();
    render(<App />);
    await openMembers(user);
    expect(
      within(filters())
        .getAllByRole("button")
        .map((pill) => pill.textContent),
    ).toEqual(["All4 (4)", "Owner1 (1)", "Admin1 (1)", "Member1 (1)", "Guest1 (1)"]);
    const all = within(filters()).getByRole("button", { name: /^All/ });
    expect(all.getAttribute("aria-pressed")).toBe("true");

    await user.click(within(filters()).getByRole("button", { name: /^Guest/ }));
    expect(shownNames()).toEqual(["Alan Turing"]);
    expect(all.getAttribute("aria-pressed")).toBe("false");
    await user.click(all);
    expect(shownNames()).toHaveLength(4);
  });

  it("searches by name, email, role and a guest's company, and Clear search empties it", async () => {
    const withCompany = membersAs("owner");
    stubZeke({
      view: oneAccount,
      workspaces: engineSelected,
      members: {
        ...withCompany,
        workspace: withCompany.workspace && {
          ...withCompany.workspace,
          members: withCompany.workspace.members.map((member) =>
            member.role === "guest" ? { ...member, email: "alan@bletchley.co.uk" } : member,
          ),
        },
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await openMembers(user);
    const search = screen.getByRole("searchbox", { name: "Search people" });

    await user.type(search, "babb");
    expect(shownNames()).toEqual(["Charles Babbage"]);
    await user.clear(search);
    await user.type(search, "u-member@");
    expect(shownNames()).toEqual(["Mary Somerville"]);
    await user.clear(search);
    await user.type(search, "admin");
    expect(shownNames()).toEqual(["Charles Babbage"]);
    await user.clear(search);
    await user.type(search, "bletchley");
    expect(shownNames()).toEqual(["Alan Turing"]);

    await user.click(screen.getByRole("button", { name: "Clear search" }));
    expect(search instanceof HTMLInputElement && search.value).toBe("");
    expect(shownNames()).toHaveLength(4);
  });

  it("shows a guest's Guest badge and company, and never a raw id", async () => {
    const withCompany = membersAs("owner");
    stubZeke({
      view: oneAccount,
      workspaces: engineSelected,
      members: {
        ...withCompany,
        workspace: withCompany.workspace && {
          ...withCompany.workspace,
          members: withCompany.workspace.members.map((member) =>
            member.role === "guest" ? { ...member, email: "alan@bletchley.co.uk" } : member,
          ),
        },
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await openMembers(user);
    const row = await rowOf("Alan Turing");
    expect(row.querySelector('[data-role-badge="guest"]')?.textContent).toBe("Guest");
    expect(row.querySelector("[data-company]")?.textContent).toBe("bletchley.co.uk");
    // Members' companies are never guessed.
    expect((await rowOf("Mary Somerville")).querySelector("[data-company]")).toBeNull();
    expect(screen.getByRole("list", { name: "People" }).textContent).not.toContain("u-guest");
  });

  it("says when nobody matches, and Clear filters shows everyone again", async () => {
    stubZeke({ view: oneAccount, workspaces: engineSelected, members: membersAs("member") });
    const user = userEvent.setup();
    render(<App />);
    await openMembers(user);
    await user.click(within(filters()).getByRole("button", { name: /^Guest/ }));
    await user.type(screen.getByRole("searchbox", { name: "Search people" }), "babbage");
    expect(screen.queryByRole("list", { name: "People" })).toBeNull();
    expect(screen.getByText("Nobody matches “babbage”.").getAttribute("role")).toBe("status");

    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(shownNames()).toHaveLength(4);
    expect(
      within(filters()).getByRole("button", { name: /^All/ }).getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("keeps the owner's row read-only with an Owner badge, even for an admin", async () => {
    stubZeke({ view: oneAccount, workspaces: engineSelected, members: membersAs("admin") });
    const user = userEvent.setup();
    render(<App />);
    await openMembers(user);
    const owner = await rowOf("Ada Lovelace");
    expect(owner.querySelector('[data-role-badge="owner"]')?.textContent).toBe("Owner");
    expect(within(owner).queryByRole("combobox")).toBeNull();
    // Nor does the admin change their own role.
    expect(within(await rowOf("Charles Babbage")).queryByRole("combobox")).toBeNull();
  });

  it("holds the role picker while a change is on its way", async () => {
    stubZeke({ view: oneAccount, workspaces: engineSelected, members: membersAs("owner") });
    let answer: ((view: MembersViewEncoded) => void) | undefined;
    vi.spyOn(window.zeke, "changeMemberRole").mockImplementation(
      () =>
        new Promise<MembersViewEncoded>((resolve) => {
          answer = resolve;
        }),
    );
    const user = userEvent.setup();
    render(<App />);
    await openMembers(user);
    const picker = await screen.findByRole("combobox", { name: "Role of Mary Somerville" });
    await user.click(picker);
    await user.click(await screen.findByRole("option", { name: "Guest" }));
    await waitFor(() => expect(picker.getAttribute("aria-busy")).toBe("true"));
    expect(picker.textContent).toBe("Guest");
    expect(picker.hasAttribute("disabled") || picker.hasAttribute("data-disabled")).toBe(true);

    act(() => answer?.({ ...membersAs("owner"), notice: "Only the owner can do that." }));
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Role of Mary Somerville" }).textContent).toBe(
        "Member",
      ),
    );
  });
});

describe("The Members page's Invite people", () => {
  it.each(["owner", "admin"] as const)("is offered to the %s and opens Invite", async (role) => {
    stubZeke({
      view: oneAccount,
      workspaces: {
        ...engineSelected,
        accounts: [
          {
            accountId: adaAccount.id,
            status: "loaded",
            workspaces: [{ ...engine, role }, notes],
          },
        ],
      },
      members: membersAs(role),
    });
    const user = userEvent.setup();
    render(<App />);
    await openMembers(user);
    expect(screen.getByText("4 people")).toBeTruthy();
    await user.click(
      within(screen.getByRole("main")).getByRole("button", { name: "Invite people" }),
    );
    expect(await screen.findByRole("heading", { level: 1, name: "Invite people" })).toBeTruthy();
    expect(await screen.findByRole("heading", { name: "Invite links" })).toBeTruthy();
  });

  it.each(["member", "guest"] as const)("is hidden from a %s", async (role) => {
    stubZeke({
      view: oneAccount,
      workspaces: {
        ...emptyWorkspaces,
        accounts: [
          {
            accountId: adaAccount.id,
            status: "loaded",
            workspaces: [{ ...engine, role }, notes],
          },
        ],
        selected: { accountId: adaAccount.id, workspaceId: engine.id },
      },
      members: membersAs(role),
    });
    const user = userEvent.setup();
    render(<App />);
    await openMembers(user);
    expect(await screen.findByRole("list", { name: "People" })).toBeTruthy();
    expect(
      within(screen.getByRole("main")).queryByRole("button", { name: "Invite people" }),
    ).toBeNull();
  });

  it("resets search and role filter when switching between two workspaces on Members", async () => {
    const notesSelected = {
      ...engineSelected,
      selected: { accountId: adaAccount.id, workspaceId: notes.id },
    };
    const notesMembers: MembersViewEncoded = {
      _tag: "MembersView",
      workspace: {
        accountId: adaAccount.id,
        workspaceId: notes.id,
        status: "loaded",
        members: [person("u-owner", "Ada Lovelace", "owner", { isYou: true })],
        invites: [],
        createdInvite: null,
      },
      notice: null,
    };
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: engineSelected,
      members: membersAs("owner"),
      answerWorkspaces: { selectWorkspace: notesSelected },
    });
    const user = userEvent.setup();
    render(<App />);
    await openMembers(user);
    const search = await screen.findByRole("searchbox", { name: "Search people" });
    await user.type(search, "Alan");
    await user.click(within(filters()).getByRole("button", { name: /^Guest/ }));
    expect(shownNames()).toEqual(["Alan Turing"]);

    // Settings' own switcher stays on Members, for the other workspace.
    await user.click(screen.getByRole("button", { name: /^Switch workspace:/ }));
    await user.click(await screen.findByRole("option", { name: /^notes/ }));
    act(() => zeke.pushMembers(notesMembers));
    expect(await screen.findByRole("button", { name: `Back to ${notes.name}` })).toBeTruthy();
    expect(screen.getByRole("main", { name: "Members" })).toBeTruthy();
    expect(screen.getByRole("searchbox", { name: "Search people" })).toHaveProperty("value", "");
    expect(screen.getByRole("button", { name: /^All/ }).getAttribute("aria-pressed")).toBe("true");
    expect(shownNames()).toEqual(["Ada Lovelace"]);
  });

  it("follows the person's role while the page is open", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      members: membersAs("admin"),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openMembers(user);
    expect(within(page).getByRole("button", { name: "Invite people" })).toBeTruthy();
    act(() => {
      zeke.pushWorkspaces(workspacesAs("guest"));
      zeke.pushMembers(membersAs("guest"));
    });
    expect(screen.getByRole("main", { name: "Members" })).toBe(page);
    expect(within(page).queryByRole("button", { name: "Invite people" })).toBeNull();
    expect(within(page).queryByRole("button", { name: /^Remove/ })).toBeNull();
  });

  it("clears the search on Escape before it closes Settings", async () => {
    stubZeke({ view: oneAccount, workspaces: engineSelected, members: membersAs("owner") });
    const user = userEvent.setup();
    render(<App />);
    await openMembers(user);
    const search = await screen.findByRole("searchbox", { name: "Search people" });
    await user.type(search, "Alan{Escape}");
    expect(search).toHaveProperty("value", "");
    expect(screen.getByRole("main", { name: "Members" })).toBeTruthy();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("main", { name: "Members" })).toBeNull());
  });
});
