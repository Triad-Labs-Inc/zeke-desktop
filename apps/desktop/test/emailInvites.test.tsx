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
  emptyView,
  emptyWorkspaces,
  installDialogShims,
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

const engineSelected = {
  ...emptyWorkspaces,
  accounts: [{ accountId: adaAccount.id, status: "loaded", workspaces: [engine] }],
  selected: { accountId: adaAccount.id, workspaceId: engine.id },
} satisfies WorkspacesViewEncoded;

type MemberEncoded = NonNullable<MembersViewEncoded["workspace"]>["members"][number];
type InviteEncoded = NonNullable<NonNullable<MembersViewEncoded["workspace"]>["invites"]>[number];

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

const emailInvite: InviteEncoded = {
  id: "00000000-0000-4000-8000-0000000000e1",
  role: "member",
  email: "newcomer@test.invalid",
  createdAt: "2026-11-27T12:00:00.000Z",
  expiresAt: "2026-12-04T12:00:00.000Z",
  guestAccessEndsAt: null,
  createdByName: "Ada Lovelace",
};

const adminEmailInvite: InviteEncoded = {
  id: "00000000-0000-4000-8000-0000000000e2",
  role: "admin",
  email: "lead@test.invalid",
  createdAt: "2026-11-27T12:00:00.000Z",
  expiresAt: "2026-12-04T12:00:00.000Z",
  guestAccessEndsAt: null,
  createdByName: "Ada Lovelace",
};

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
    invites: you === "owner" || you === "admin" ? [memberLink] : null,
    createdInvite: null,
    ...extra,
  },
});

const openInvite = async (user: ReturnType<typeof userEvent.setup>) => {
  const places = await screen.findByRole("navigation", { name: "Places" });
  await user.click(await within(places).findByRole("button", { name: "Invite" }));
};

/** The addresses shown as chips in the field, in order. */
const chipsOf = () => {
  const list = screen.queryByRole("list", { name: "Recipients" });
  return list === null
    ? []
    : within(list)
        .getAllByRole("listitem")
        .map((chip) => chip.querySelector("span")?.textContent);
};

describe("Invite by email", () => {
  it("falls back quietly to invite links and hides Resend when email invites are not configured", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: engineSelected,
      members: membersAs("owner", { emailEnabled: false, invites: [emailInvite, memberLink] }),
    });
    const user = userEvent.setup();
    render(<App />);
    await openInvite(user);
    expect(await screen.findByRole("heading", { name: "Invite by email" })).toBeTruthy();
    expect(
      screen.getByText(
        "Email invites are not set up on this server. Use an invite link below instead.",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Send invites" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Resend invite to newcomer@test.invalid" }),
    ).toBeNull();
  });

  it("validates empty, invalid, and oversized email batches locally before calling the main process", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: engineSelected,
      members: membersAs("owner", { emailEnabled: true }),
    });
    const user = userEvent.setup();
    render(<App />);
    await openInvite(user);

    await user.click(await screen.findByRole("button", { name: "Send invites" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Enter at least one email address.",
    );

    const field = screen.getByLabelText("Email addresses");
    await user.type(field, "valid@test.invalid, not-an-email");
    await user.click(screen.getByRole("button", { name: "Send invites" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Check these email addresses: not-an-email.",
    );
    expect(chipsOf()).toEqual(["valid@test.invalid", "not-an-email"]);
    await user.click(screen.getByRole("button", { name: "Remove not-an-email" }));
    await user.click(screen.getByRole("button", { name: "Remove valid@test.invalid" }));
    expect(chipsOf()).toEqual([]);

    const fiftyOne = Array.from({ length: 51 }, (_, index) => `p${index}@test.invalid`).join(", ");
    await user.click(field);
    await user.paste(fiftyOne);
    expect(chipsOf()).toHaveLength(51);
    await user.click(screen.getByRole("button", { name: "Send invites" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Enter at most 50 email addresses at a time.",
    );
    expect(zeke.memberCalls).toEqual([]);
  });

  it("offers an admin only member and guest email roles, drops a typed guest end date for member, and clears the field on full success", async () => {
    const allSent = membersAs("admin", {
      emailEnabled: true,
      invites: [emailInvite],
      emailInviteOutcome: {
        sentEmails: ["newcomer@test.invalid"],
        alreadyMembers: [],
        failed: [],
      },
    });
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: engineSelected,
      members: membersAs("admin", { emailEnabled: true }),
      answerMembers: { sendEmailInvites: allSent },
    });
    const user = userEvent.setup();
    render(<App />);
    await openInvite(user);

    const form = await screen.findByRole("form", { name: "Invite people by email" });
    await user.click(within(form).getByRole("combobox", { name: "Role for email invites" }));
    expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toEqual([
      "Member",
      "Guest",
    ]);
    await user.click(screen.getByRole("option", { name: "Guest" }));
    await user.type(within(form).getByLabelText("Last day of access (optional)"), "2026-12-31");
    await user.click(within(form).getByRole("combobox", { name: "Role for email invites" }));
    await user.click(await screen.findByRole("option", { name: "Member" }));

    const field = within(form).getByLabelText("Email addresses");
    await user.type(field, "newcomer@test.invalid");
    await user.click(within(form).getByRole("button", { name: "Send invites" }));

    expect(zeke.memberCalls).toEqual([
      {
        name: "sendEmailInvites",
        arguments: [adaAccount.id, engine.id, ["newcomer@test.invalid"], "member", null],
      },
    ]);
    expect(await screen.findByText("Sent invite to newcomer@test.invalid.")).toBeTruthy();
    expect(field instanceof HTMLInputElement && field.value).toBe("");
    expect(chipsOf()).toEqual([]);
  });

  it("sends guest email invites with an end date, shows the outcome, and keeps only failed addresses", async () => {
    const partial = membersAs("owner", {
      emailEnabled: true,
      invites: [emailInvite, memberLink],
      emailInviteOutcome: {
        sentEmails: ["newcomer@test.invalid"],
        alreadyMembers: ["u-member@test.invalid"],
        failed: [{ email: "bounce@test.invalid", message: "Could not deliver email." }],
      },
    });
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: engineSelected,
      members: membersAs("owner", { emailEnabled: true }),
      answerMembers: { sendEmailInvites: partial },
    });
    const user = userEvent.setup();
    render(<App />);
    await openInvite(user);

    const form = await screen.findByRole("form", { name: "Invite people by email" });
    const field = within(form).getByLabelText("Email addresses");
    // Enter makes a chip without sending the form.
    await user.type(
      field,
      "Newcomer@test.invalid, u-member@test.invalid{Enter}bounce@test.invalid",
    );
    expect(chipsOf()).toEqual(["newcomer@test.invalid", "u-member@test.invalid"]);
    expect(zeke.memberCalls).toEqual([]);

    await user.click(within(form).getByRole("combobox", { name: "Role for email invites" }));
    await user.click(await screen.findByRole("option", { name: "Guest" }));
    const endField = within(form).getByLabelText("Last day of access (optional)");
    expect(endField.getAttribute("min")).toBe(todayInputValue());
    expect(endField.getAttribute("max")).toBe("9998-12-31");
    await user.type(endField, "2026-12-31");
    await user.click(within(form).getByRole("button", { name: "Send invites" }));

    expect(zeke.memberCalls).toEqual([
      {
        name: "sendEmailInvites",
        arguments: [
          adaAccount.id,
          engine.id,
          ["newcomer@test.invalid", "u-member@test.invalid", "bounce@test.invalid"],
          "guest",
          "2026-12-31",
        ],
      },
    ]);

    expect(await screen.findByText("Sent invite to newcomer@test.invalid.")).toBeTruthy();
    expect(screen.getByText("Already in this workspace: u-member@test.invalid.")).toBeTruthy();
    expect(
      screen.getByText("Could not send to bounce@test.invalid: Could not deliver email."),
    ).toBeTruthy();
    expect(chipsOf()).toEqual(["bounce@test.invalid"]);
  });

  it("disables email form inputs while sending and ignores double submits", async () => {
    const initial = membersAs("owner", { emailEnabled: true });
    stubZeke({
      view: oneAccount,
      workspaces: engineSelected,
      members: initial,
    });
    let resolveSend: ((view: MembersViewEncoded) => void) | undefined;
    const spy = vi.spyOn(window.zeke, "sendEmailInvites").mockImplementation(
      () =>
        new Promise<MembersViewEncoded>((resolve) => {
          resolveSend = resolve;
        }),
    );
    const user = userEvent.setup();
    render(<App />);
    await openInvite(user);

    const form = await screen.findByRole("form", { name: "Invite people by email" });
    const field = within(form).getByLabelText("Email addresses");
    const button = within(form).getByRole("button", { name: "Send invites" });
    await user.type(field, "newcomer@test.invalid");
    await user.click(button);

    expect(spy).toHaveBeenCalledTimes(1);
    expect(field.hasAttribute("disabled")).toBe(true);
    expect(button.hasAttribute("disabled") || button.hasAttribute("data-disabled")).toBe(true);

    act(() => {
      resolveSend?.(
        membersAs("owner", {
          emailEnabled: true,
          emailInviteOutcome: {
            sentEmails: ["newcomer@test.invalid"],
            alreadyMembers: [],
            failed: [],
          },
        }),
      );
    });
    await waitFor(() => expect(field.hasAttribute("disabled")).toBe(false));
    expect(field instanceof HTMLInputElement && field.value).toBe("");
    expect(chipsOf()).toEqual([]);
  });

  it("shows email invite rows with Resend and Revoke, respecting role permissions and clearing stale resend status on failure", async () => {
    const base = membersAs("admin", {
      emailEnabled: true,
      invites: [emailInvite, adminEmailInvite, memberLink],
    });
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: engineSelected,
      members: base,
    });
    const user = userEvent.setup();
    render(<App />);
    await openInvite(user);

    const live = await screen.findByRole("list", { name: "Pending email invites" });
    expect(
      within(live)
        .getAllByRole("listitem")
        .map((row) => row.firstChild?.textContent),
    ).toEqual([
      "newcomer@test.invalidMemberSingle-use · Expires 4 Dec 2026 · Sent by Ada Lovelace",
      "lead@test.invalidAdminSingle-use · Expires 4 Dec 2026 · Sent by Ada Lovelace",
    ]);
    // Email invites are listed here only, never again among the links.
    expect(
      within(screen.getByRole("list", { name: "Live links" }))
        .getAllByRole("listitem")
        .map((row) => row.firstChild?.textContent),
    ).toEqual(["Member linkMemberMulti-use · Expires 4 Dec 2026 · Made by Ada Lovelace"]);

    // An admin can resend a member email invite, but cannot resend an admin email invite.
    expect(
      within(live).queryByRole("button", { name: "Resend invite to lead@test.invalid" }),
    ).toBeNull();
    await user.click(
      within(live).getByRole("button", { name: "Resend invite to newcomer@test.invalid" }),
    );
    expect(zeke.memberCalls).toEqual([
      { name: "resendInvite", arguments: [adaAccount.id, engine.id, emailInvite.id] },
    ]);
    expect(
      await screen.findByText(
        "Sent a fresh invite to newcomer@test.invalid. The previous link no longer works.",
      ),
    ).toBeTruthy();

    // A subsequent failed resend clears the previous success status banner.
    vi.spyOn(window.zeke, "resendInvite").mockResolvedValueOnce({
      ...base,
      notice: "This address can't receive invite emails.",
    });
    await user.click(
      within(live).getByRole("button", { name: "Resend invite to newcomer@test.invalid" }),
    );
    await waitFor(() =>
      expect(
        screen.queryByText(
          "Sent a fresh invite to newcomer@test.invalid. The previous link no longer works.",
        ),
      ).toBeNull(),
    );

    // Revoking an email invite names the recipient in the confirmation dialog.
    await user.click(
      within(live).getByRole("button", { name: "Revoke the invite for newcomer@test.invalid" }),
    );
    const confirm = await screen.findByRole("alertdialog", {
      name: "Revoke the invite for newcomer@test.invalid?",
    });
    await user.click(within(confirm).getByRole("button", { name: "Revoke" }));
    expect(zeke.memberCalls.at(-1)).toEqual({
      name: "revokeInvite",
      arguments: [adaAccount.id, engine.id, emailInvite.id],
    });
  });
});

const showEmailOn = (you: WorkspaceRole = "owner") =>
  stubZeke({
    view: oneAccount,
    workspaces: engineSelected,
    members: membersAs(you, { emailEnabled: true }),
  });

describe("The email addresses field", () => {
  it("makes chips at a comma, a space or Enter, once per address, and Backspace takes the last back", async () => {
    showEmailOn();
    const user = userEvent.setup();
    render(<App />);
    await openInvite(user);
    const field = await screen.findByLabelText("Email addresses");
    await user.type(field, "one@test.invalid,two@test.invalid three@test.invalid{Enter}");
    expect(chipsOf()).toEqual(["one@test.invalid", "two@test.invalid", "three@test.invalid"]);
    // The same address again, whatever its case, is not a second chip.
    await user.type(field, "TWO@test.invalid ");
    expect(chipsOf()).toEqual(["one@test.invalid", "two@test.invalid", "three@test.invalid"]);
    expect(field instanceof HTMLInputElement && field.value).toBe("");

    await user.keyboard("{Backspace}");
    expect(chipsOf()).toEqual(["one@test.invalid", "two@test.invalid"]);
    await user.type(field, "fou");
    await user.keyboard("{Backspace}");
    expect(field instanceof HTMLInputElement && field.value).toBe("fo");
    expect(chipsOf()).toHaveLength(2);
  });

  it("makes a chip of each pasted address, and marks one that is not an address", async () => {
    showEmailOn();
    const user = userEvent.setup();
    render(<App />);
    await openInvite(user);
    const field = await screen.findByLabelText("Email addresses");
    await user.click(field);
    await user.paste("a@test.invalid\nb@test.invalid; nope, a@test.invalid");
    expect(chipsOf()).toEqual(["a@test.invalid", "b@test.invalid", "nope"]);
    const recipients = screen.getByRole("list", { name: "Recipients" });
    expect(
      within(recipients)
        .getAllByRole("listitem")
        .map((chip) => chip.hasAttribute("data-invalid")),
    ).toEqual([false, false, true]);
    expect(recipients.textContent).toContain("nope, not an email address");
  });

  it("pastes a list where the caret is, not after what is typed", async () => {
    showEmailOn();
    const user = userEvent.setup();
    render(<App />);
    await openInvite(user);
    const field = await screen.findByLabelText("Email addresses");
    if (!(field instanceof HTMLInputElement)) throw new Error("Expected a text field");
    await user.type(field, "ada@test.invalid");
    // The caret just before "@test.invalid", with "ada" selected.
    field.setSelectionRange(0, 3);
    await user.paste("bob@x.io charles");
    expect(chipsOf()).toEqual(["bob@x.io", "charles@test.invalid"]);
  });

  it("sends what is typed without Enter first", async () => {
    const zeke = showEmailOn();
    const user = userEvent.setup();
    render(<App />);
    await openInvite(user);
    const form = await screen.findByRole("form", { name: "Invite people by email" });
    await user.type(
      within(form).getByLabelText("Email addresses"),
      "a@test.invalid b@test.invalid",
    );
    await user.click(within(form).getByRole("button", { name: "Send invites" }));
    expect(zeke.memberCalls).toEqual([
      {
        name: "sendEmailInvites",
        arguments: [adaAccount.id, engine.id, ["a@test.invalid", "b@test.invalid"], "member", null],
      },
    ]);
  });

  it("offers the owner Member, Guest and Admin in that order, and says where each starts", async () => {
    showEmailOn();
    const user = userEvent.setup();
    render(<App />);
    await openInvite(user);
    const form = await screen.findByRole("form", { name: "Invite people by email" });
    const summary = () => form.querySelector("[data-default-channels]")?.textContent;
    expect(summary()).toBe("#generalJoins #general automatically and can browse public channels.");

    await user.click(within(form).getByRole("combobox", { name: "Role for email invites" }));
    expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toEqual([
      "Member",
      "Guest",
      "Admin",
    ]);
    await user.click(screen.getByRole("option", { name: "Guest" }));
    expect(summary()).toBe(
      "Guests join no channels by default — add them from a channel’s Members tab.",
    );
    await user.click(within(form).getByRole("combobox", { name: "Role for email invites" }));
    await user.click(await screen.findByRole("option", { name: "Admin" }));
    expect(summary()).toContain("Joins #general automatically");
  });
});
