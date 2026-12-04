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

const openMembers = async (user: ReturnType<typeof userEvent.setup>) => {
  const sidebar = await screen.findByRole("complementary", { name: "Workspace" });
  await user.click(await within(sidebar).findByRole("button", { name: "Members" }));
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
    await openMembers(user);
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
    await openMembers(user);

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

    const fiftyOne = Array.from({ length: 51 }, (_, index) => `p${index}@test.invalid`).join(", ");
    await user.clear(field);
    await user.click(field);
    await user.paste(fiftyOne);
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
    await openMembers(user);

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
    expect(field instanceof HTMLTextAreaElement && field.value).toBe("");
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
    await openMembers(user);

    const form = await screen.findByRole("form", { name: "Invite people by email" });
    const field = within(form).getByLabelText("Email addresses");
    await user.type(field, "Newcomer@test.invalid, u-member@test.invalid\nbounce@test.invalid");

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
    expect(field instanceof HTMLTextAreaElement && field.value).toBe("bounce@test.invalid");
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
    await openMembers(user);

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
    expect(field instanceof HTMLTextAreaElement && field.value).toBe("");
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
    await openMembers(user);

    const live = await screen.findByRole("list", { name: "Live links" });
    expect(
      within(live)
        .getAllByRole("listitem")
        .map((row) => row.firstChild?.textContent),
    ).toEqual([
      "newcomer@test.invalidMemberSent by Ada Lovelace · Expires 4 Dec 2026",
      "lead@test.invalidAdminSent by Ada Lovelace · Expires 4 Dec 2026",
      "Member linkMade by Ada Lovelace · Expires 4 Dec 2026",
    ]);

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
