// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { MembersViewEncoded, WorkspaceRole, WorkspacesViewEncoded } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { formatDay, todayInputValue } from "../src/renderer/lib/days.ts";
import {
  adaAccount,
  emptyMembers,
  emptyView,
  emptyWorkspaces,
  installDialogShims,
  openWorkspaceMenu,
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

const workspacesAs = (role: WorkspaceRole) =>
  ({
    ...emptyWorkspaces,
    accounts: [{ accountId: adaAccount.id, status: "loaded", workspaces: [{ ...engine, role }] }],
    selected: { accountId: adaAccount.id, workspaceId: engine.id },
  }) satisfies WorkspacesViewEncoded;

type WorkspaceEncoded = NonNullable<MembersViewEncoded["workspace"]>;
type MemberEncoded = WorkspaceEncoded["members"][number];
type InviteEncoded = NonNullable<WorkspaceEncoded["invites"]>[number];
type CreatedEncoded = NonNullable<WorkspaceEncoded["createdInvite"]>;

const person = (userId: string, name: string, role: WorkspaceRole): MemberEncoded => ({
  userId,
  name,
  email: `${userId}@test.invalid`,
  image: null,
  role,
  accessEndsAt: null,
  joinedAt: "2026-11-01T12:00:00.000Z",
  accessEnded: false,
  isYou: false,
});

const people = [
  person("u-owner", "Ada Lovelace", "owner"),
  person("u-admin", "Charles Babbage", "admin"),
  person("u-member", "Mary Somerville", "member"),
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

const { day: futureGuestEndDay, iso: futureGuestEndIso } = relativeDay(30);

const guestLink: InviteEncoded = {
  id: "00000000-0000-4000-8000-0000000000a2",
  role: "guest",
  createdAt: "2026-11-27T12:00:00.000Z",
  expiresAt: "2026-12-04T12:00:00.000Z",
  guestAccessEndsAt: futureGuestEndIso,
  createdByName: null,
};

const slackPersonLink: InviteEncoded = {
  id: "00000000-0000-4000-8000-0000000000a4",
  role: "member",
  forSlackPerson: true,
  createdAt: "2026-11-27T12:00:00.000Z",
  expiresAt: "2026-12-04T12:00:00.000Z",
  guestAccessEndsAt: null,
  createdByName: "Ada Lovelace",
};

const emailInvite: InviteEncoded = {
  id: "00000000-0000-4000-8000-0000000000e1",
  role: "member",
  email: "newcomer@test.invalid",
  createdAt: "2026-11-27T12:00:00.000Z",
  expiresAt: "2026-12-04T12:00:00.000Z",
  guestAccessEndsAt: null,
  createdByName: "Ada Lovelace",
};

const membersAs = (
  you: WorkspaceRole,
  extra: Partial<WorkspaceEncoded> = {},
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

const dayMs = 24 * 60 * 60 * 1000;

/** A link the server just made: it expires 7 days from now. */
const createdLink = (role: CreatedEncoded["role"], extra: Partial<CreatedEncoded> = {}) => ({
  id: "00000000-0000-4000-8000-0000000000a3",
  role,
  createdAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 7 * dayMs).toISOString(),
  guestAccessEndsAt: null,
  createdByName: "Ada Lovelace",
  link: "http://localhost:1337/invite#abc",
  ...extra,
});

const places = () => screen.getByRole("navigation", { name: "Places" });

const openInvite = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(
    await within(await screen.findByRole("navigation", { name: "Places" })).findByRole("button", {
      name: "Invite",
    }),
  );
};

/** The create form's role choices, each with its line. */
const roleChoices = () =>
  within(screen.getByRole("radiogroup", { name: "Role" }))
    .getAllByRole("radio")
    .map((radio) => radio.closest("label")?.textContent);

const liveRows = () =>
  within(screen.getByRole("list", { name: "Live links" }))
    .getAllByRole("listitem")
    .map((row) => row.firstChild?.textContent);

describe("The Invite place", () => {
  it.each(["owner", "admin"] as const)(
    "is the rail's Invite for the %s, current while it shows",
    async (role) => {
      stubZeke({ view: oneAccount, workspaces: workspacesAs(role), members: membersAs(role) });
      const user = userEvent.setup();
      render(<App />);
      await openInvite(user);
      expect(await screen.findByRole("heading", { level: 1, name: "Invite people" })).toBeTruthy();
      expect(
        within(places()).getByRole("button", { name: "Invite" }).getAttribute("aria-current"),
      ).toBe("page");
      expect(within(places()).queryByRole("button", { name: "Members" })).toBeNull();
      expect(screen.getByRole("heading", { name: "Invite by email" })).toBeTruthy();
      expect(screen.getByRole("heading", { name: "Invite links" })).toBeTruthy();
    },
  );

  it.each(["member", "guest"] as const)("is Members on the rail for a %s", async (role) => {
    stubZeke({ view: oneAccount, workspaces: workspacesAs(role), members: membersAs(role) });
    const user = userEvent.setup();
    render(<App />);
    const members = await within(
      await screen.findByRole("navigation", { name: "Places" }),
    ).findByRole("button", { name: "Members" });
    expect(within(places()).queryByRole("button", { name: "Invite" })).toBeNull();
    await user.click(members);
    expect(await screen.findByRole("heading", { level: 1, name: "Members" })).toBeTruthy();
    expect(members.getAttribute("aria-current")).toBe("page");
  });

  it("opens from the workspace menu's Invite teammates, and its Members goes to Members", async () => {
    stubZeke({ view: oneAccount, workspaces: workspacesAs("owner"), members: membersAs("owner") });
    const user = userEvent.setup();
    render(<App />);
    const menu = await openWorkspaceMenu(user);
    await user.click(within(menu).getByRole("menuitem", { name: "Invite teammates" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Invite people" })).toBeTruthy();

    await user.click(within(screen.getByRole("main")).getByRole("button", { name: /^Members/ }));
    expect(await screen.findByRole("heading", { level: 1, name: "Members" })).toBeTruthy();
    expect(await screen.findByRole("list", { name: "People" })).toBeTruthy();

    await user.click(
      within(await openWorkspaceMenu(user)).getByRole("menuitem", { name: "Invite teammates" }),
    );
    expect(await screen.findByRole("heading", { level: 1, name: "Invite people" })).toBeTruthy();
    await user.click(
      within(await openWorkspaceMenu(user)).getByRole("menuitem", { name: "Members" }),
    );
    expect(await screen.findByRole("heading", { level: 1, name: "Members" })).toBeTruthy();
  });

  it("shows Members, with no invite controls, once the person may no longer invite", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      members: membersAs("admin"),
    });
    const user = userEvent.setup();
    render(<App />);
    await openInvite(user);
    expect(await screen.findByRole("heading", { name: "Invite links" })).toBeTruthy();

    // Made a member elsewhere: the window is still on the Invite place.
    act(() => {
      zeke.pushWorkspaces(workspacesAs("member"));
      zeke.pushMembers(membersAs("member"));
    });
    expect(await screen.findByRole("heading", { level: 1, name: "Members" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Invite links" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Invite by email" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Create link" })).toBeNull();
    expect(
      within(places()).getByRole("button", { name: "Members" }).getAttribute("aria-current"),
    ).toBe("page");
  });

  it("says the people could not load, over the lists it still has", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      members: membersAs("owner", { status: "unreachable" }),
    });
    const user = userEvent.setup();
    render(<App />);
    await openInvite(user);
    expect(
      await screen.findByText("Zeke could not load the people in this workspace."),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Invite links" })).toBeTruthy();
  });

  it("draws no invite control while the members view gives no invites", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      // The workspace list says owner, but the members view has not caught up.
      members: membersAs("member"),
    });
    const user = userEvent.setup();
    render(<App />);
    await openInvite(user);
    expect(
      await screen.findByText("Only the owner and admins can invite people to Analytical Engine."),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Create link" })).toBeNull();
  });
});

describe("Invite links", () => {
  it("offers the owner member, guest and admin links, each said plainly", async () => {
    stubZeke({ view: oneAccount, workspaces: workspacesAs("owner"), members: membersAs("owner") });
    const user = userEvent.setup();
    render(<App />);
    await openInvite(user);
    expect(await screen.findByRole("heading", { name: "Invite links" })).toBeTruthy();
    expect(
      screen.getByText(
        "Anyone with a link can join. Every link stops working 7 days after it is made.",
      ),
    ).toBeTruthy();
    expect(roleChoices()).toEqual([
      "MemberJoins as a full member. The link works many times, for anyone who has it.",
      "GuestSees only the channels they are invited to. The link works once.",
      "AdminCan invite, remove and manage people. The link works once.",
    ]);
  });

  it("offers an admin member and guest links only", async () => {
    stubZeke({ view: oneAccount, workspaces: workspacesAs("admin"), members: membersAs("admin") });
    const user = userEvent.setup();
    render(<App />);
    await openInvite(user);
    await screen.findByRole("heading", { name: "Invite links" });
    expect(roleChoices().map((text) => text?.split("Joins")[0]?.split("Sees")[0])).toEqual([
      "Member",
      "Guest",
    ]);
  });

  it("creates a guest link with an end date, shows it once, copies it, and forgets it on Done", async () => {
    const created = membersAs("owner", {
      createdInvite: createdLink("guest", { guestAccessEndsAt: futureGuestEndIso }),
    });
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      members: membersAs("owner"),
      answerMembers: { createInvite: created, dismissInviteLink: membersAs("owner") },
    });
    const user = userEvent.setup();
    render(<App />);
    await openInvite(user);
    const group = await screen.findByRole("radiogroup", { name: "Role" });
    expect(screen.queryByLabelText("Last day of access (optional)")).toBeNull();
    await user.click(within(group).getByText("Guest"));
    expect(screen.getByLabelText("Last day of access (optional)").getAttribute("min")).toBe(
      todayInputValue(),
    );
    await user.type(screen.getByLabelText("Last day of access (optional)"), futureGuestEndDay);
    await user.click(screen.getByRole("button", { name: "Create link" }));
    expect(zeke.memberCalls).toEqual([
      { name: "createInvite", arguments: [adaAccount.id, engine.id, "guest", futureGuestEndDay] },
    ]);

    const link = await screen.findByLabelText("New guest link");
    expect(link instanceof HTMLInputElement && link.value).toBe("http://localhost:1337/invite#abc");
    const card = link.closest("[data-created-invite]");
    expect(card?.querySelector('[data-role-badge="guest"]')?.textContent).toBe("Guest");
    expect(
      screen.getByText("Zeke will not show this link again. Copy it before you close it."),
    ).toBeTruthy();
    expect(
      screen.getByText(
        `Single-use · Expires in 7 days · Guest access ends ${formatDay(futureGuestEndIso)}`,
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Create link" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Copy link" }));
    expect(zeke.memberCalls.at(-1)).toEqual({
      name: "copyInviteLink",
      arguments: [adaAccount.id, engine.id],
    });
    expect((await screen.findByText("Link copied.")).getAttribute("role")).toBe("status");
    expect(screen.getByRole("button", { name: "Copied" }).textContent).toBe("Copied");

    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(zeke.memberCalls.at(-1)).toEqual({
      name: "dismissInviteLink",
      arguments: [adaAccount.id, engine.id],
    });
    expect(await screen.findByRole("button", { name: "Create link" })).toBeTruthy();
    expect(screen.queryByText("http://localhost:1337/invite#abc")).toBeNull();
  });

  it("says a new member link works many times", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      members: membersAs("owner", { createdInvite: createdLink("member") }),
    });
    const user = userEvent.setup();
    render(<App />);
    await openInvite(user);
    expect(await screen.findByText("Multi-use · Expires in 7 days")).toBeTruthy();
  });

  it("revokes the new link from its card after the confirmation", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      members: membersAs("owner", { createdInvite: createdLink("admin") }),
      answerMembers: { revokeInvite: membersAs("owner") },
    });
    const user = userEvent.setup();
    render(<App />);
    await openInvite(user);
    await user.click(await screen.findByRole("button", { name: "Revoke the new link" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Revoke this admin link?" });
    await user.click(within(confirm).getByRole("button", { name: "Revoke" }));
    expect(zeke.memberCalls).toEqual([
      {
        name: "revokeInvite",
        arguments: [adaAccount.id, engine.id, "00000000-0000-4000-8000-0000000000a3"],
      },
    ]);
    expect(await screen.findByRole("button", { name: "Create link" })).toBeTruthy();
  });

  it("sends no end date for a member link, even after one was typed for a guest", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      members: membersAs("admin"),
    });
    const user = userEvent.setup();
    render(<App />);
    await openInvite(user);
    const group = await screen.findByRole("radiogroup", { name: "Role" });
    await user.click(within(group).getByText("Guest"));
    await user.type(screen.getByLabelText("Last day of access (optional)"), futureGuestEndDay);
    await user.click(within(group).getByText("Member"));
    await user.click(screen.getByRole("button", { name: "Create link" }));
    expect(zeke.memberCalls).toEqual([
      { name: "createInvite", arguments: [adaAccount.id, engine.id, "member", null] },
    ]);
  });

  it("lists the live links, not the email invites, and revokes one only after the confirmation", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      members: membersAs("owner", {
        invites: [memberLink, guestLink, slackPersonLink, emailInvite],
      }),
    });
    const user = userEvent.setup();
    render(<App />);
    await openInvite(user);
    const live = await screen.findByRole("list", { name: "Live links" });
    expect(liveRows()).toEqual([
      "Member linkMemberMulti-use · Expires 4 Dec 2026 · Made by Ada Lovelace",
      `Guest linkGuestSingle-use · Expires 4 Dec 2026 · Guest access ends ${formatDay(futureGuestEndIso)} · Made by someone no longer here`,
      "Member linkMemberFor someone in SlackSingle-use · Expires 4 Dec 2026 · Made by Ada Lovelace",
    ]);
    // A Slack person's link is made from their row in Settings › Slack, so it is not remade here.
    const slackRow = within(live).getAllByRole("listitem")[2]!;
    expect(within(slackRow).queryByRole("button", { name: /^Regenerate/ })).toBeNull();
    expect(live.textContent).not.toContain(guestLink.id);

    const revoke = within(live).getByRole("button", {
      name: "Revoke the guest link that expires 4 Dec 2026",
    });
    await user.click(revoke);
    await screen.findByRole("alertdialog", { name: "Revoke this guest link?" });
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(zeke.memberCalls).toEqual([]);
    await waitFor(() => expect(document.activeElement).toBe(revoke));

    await user.click(revoke);
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Revoke" }),
    );
    expect(zeke.memberCalls).toEqual([
      { name: "revokeInvite", arguments: [adaAccount.id, engine.id, guestLink.id] },
    ]);
  });

  it("says when there are no live links", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      members: membersAs("owner", { invites: [emailInvite] }),
    });
    const user = userEvent.setup();
    render(<App />);
    await openInvite(user);
    expect(await screen.findByText("No live links.")).toBeTruthy();
  });

  it("regenerates a link in one call after the confirmation, and shows the new one to copy", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      members: membersAs("owner"),
      answerMembers: {
        regenerateInvite: membersAs("owner", {
          invites: [guestLink],
          createdInvite: createdLink("member"),
        }),
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await openInvite(user);
    const live = await screen.findByRole("list", { name: "Live links" });
    await user.click(
      within(live).getByRole("button", {
        name: "Regenerate the member link that expires 4 Dec 2026",
      }),
    );
    const confirm = await screen.findByRole("alertdialog", {
      name: "Regenerate this invite link?",
    });
    expect(confirm.textContent).toContain(
      "The old link will stop working and a new link will be created to copy.",
    );
    await user.click(within(confirm).getByRole("button", { name: "Regenerate" }));
    expect(zeke.memberCalls).toEqual([
      { name: "regenerateInvite", arguments: [adaAccount.id, engine.id, memberLink.id] },
    ]);
    const link = await screen.findByLabelText("New member link");
    expect(link instanceof HTMLInputElement && link.value).toBe("http://localhost:1337/invite#abc");
    expect(screen.getByRole("button", { name: "Copy link" })).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("shows the refusal and no new link when regenerating fails", async () => {
    const refused = { ...membersAs("owner"), notice: "That invite link no longer works." };
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      members: membersAs("owner"),
      answerMembers: { regenerateInvite: refused },
    });
    const user = userEvent.setup();
    render(<App />);
    await openInvite(user);
    await user.click(
      await screen.findByRole("button", {
        name: "Regenerate the member link that expires 4 Dec 2026",
      }),
    );
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Regenerate" }),
    );
    expect(zeke.memberCalls.map((call) => call.name)).toEqual(["regenerateInvite"]);
    expect((await screen.findAllByRole("alert")).map((alert) => alert.textContent)).toContain(
      "That invite link no longer works.",
    );
    expect(screen.getByRole("button", { name: "Create link" })).toBeTruthy();
  });

  it("holds Regenerate while a new link still waits to be copied", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      members: membersAs("owner", { createdInvite: createdLink("member") }),
    });
    const user = userEvent.setup();
    render(<App />);
    await openInvite(user);
    const regenerate = within(await screen.findByRole("list", { name: "Live links" })).getByRole(
      "button",
      { name: "Regenerate the member link that expires 4 Dec 2026" },
    );
    expect(regenerate.getAttribute("aria-disabled")).toBe("true");
    await user.hover(regenerate);
    expect(await screen.findAllByText("Finish copying the new link first")).not.toHaveLength(0);
    await user.click(regenerate);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("offers no Regenerate for a guest link whose end date has passed", async () => {
    const endedGuestLink: InviteEncoded = {
      ...guestLink,
      id: "00000000-0000-4000-8000-0000000000a6",
      guestAccessEndsAt: relativeDay(-7).iso,
    };
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      members: membersAs("owner", { invites: [endedGuestLink] }),
    });
    const user = userEvent.setup();
    render(<App />);
    await openInvite(user);
    const live = await screen.findByRole("list", { name: "Live links" });
    expect(within(live).queryByRole("button", { name: /^Regenerate/ })).toBeNull();
    expect(
      within(live).getByRole("button", { name: "Revoke the guest link that expires 4 Dec 2026" }),
    ).toBeTruthy();
  });

  it("offers an admin no Regenerate for an admin link, which only the owner makes", async () => {
    const adminLink: InviteEncoded = {
      ...memberLink,
      id: "00000000-0000-4000-8000-0000000000a5",
      role: "admin",
    };
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      members: membersAs("admin", { invites: [adminLink] }),
    });
    const user = userEvent.setup();
    render(<App />);
    await openInvite(user);
    const live = await screen.findByRole("list", { name: "Live links" });
    expect(within(live).queryByRole("button", { name: /^Regenerate/ })).toBeNull();
    expect(
      within(live).getByRole("button", { name: "Revoke the admin link that expires 4 Dec 2026" }),
    ).toBeTruthy();
  });
});
