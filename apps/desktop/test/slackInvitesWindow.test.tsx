// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  MembersViewEncoded,
  SlackViewEncoded,
  WorkspaceRole,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resendCancelledSuffix, slackPersonGoneNotice } from "../src/memberNotices.ts";
import { App } from "../src/renderer/App.tsx";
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
const engineId = "00000000-0000-4000-8000-000000000001";

const workspacesAs = (role: WorkspaceRole): WorkspacesViewEncoded => ({
  ...emptyWorkspaces,
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      workspaces: [{ id: engineId, name: "Analytical Engine", role }],
    },
  ],
  selected: { accountId: adaAccount.id, workspaceId: engineId },
});

type SlackWorkspace = NonNullable<SlackViewEncoded["workspace"]>;
type SlackPeopleView = NonNullable<SlackWorkspace["people"]>;
type SlackPerson = SlackPeopleView["people"][number];

const slackPerson = (
  overrides: Partial<SlackPerson> & Pick<SlackPerson, "id" | "name">,
): SlackPerson => ({
  kind: "person",
  company: null,
  external: false,
  match: null,
  pinned: false,
  ...overrides,
});

const connectedSlack = (people: SlackPeopleView | null = null): SlackViewEncoded => ({
  _tag: "SlackView",
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    connection: {
      available: true,
      workspace: {
        teamName: "Example Team",
        status: "connected",
        connectedByName: "Ada Lovelace",
        connectedAt: "2026-12-01T10:00:00.000Z",
        disconnectedBy: null,
      },
      account: null,
      people: {
        readAt: "2026-12-01T10:00:00.000Z",
        count: 4,
        members: 4,
        apps: 0,
        ownPersonFound: true,
      },
    },
    connecting: "idle",
    canRetryFinish: false,
    connectingPurpose: "workspace",
    disconnecting: false,
    disconnectingAccount: false,
    refreshing: false,
    refreshFailure: null,
    disconnectAccountFailure: null,
    disconnectAccountRemoveCopies: false,
    autoSync: null,
    switchingAutoSync: false,
    autoSyncSwitchFailure: null,
    switchingDmPolicy: false,
    dmPolicyFailure: null,
    switchingDmSync: false,
    dmSyncFailure: null,
    switchingSharedChannels: false,
    sharedChannelsFailure: null,
    people,
    channels: null,
  },
  notice: null,
});

const disconnectedSlack = (): SlackViewEncoded => ({
  ...connectedSlack(null),
  workspace: {
    ...connectedSlack(null).workspace!,
    connection: {
      available: true,
      workspace: null,
      account: null,
    },
  },
});

const membersAs = (
  you: WorkspaceRole,
  extra: Partial<NonNullable<MembersViewEncoded["workspace"]>> = {},
  notice: string | null = null,
): MembersViewEncoded => ({
  ...emptyMembers,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    members: [
      {
        userId: adaAccount.id,
        name: adaAccount.name,
        email: adaAccount.email,
        image: null,
        role: you,
        accessEndsAt: null,
        joinedAt: "2026-11-01T12:00:00.000Z",
        accessEnded: false,
        isYou: true,
      },
    ],
    invites: you === "owner" || you === "admin" ? [] : null,
    createdInvite: null,
    emailEnabled: true,
    ...extra,
  },
  notice,
});

const openSlackMembersTab = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(await screen.findByRole("button", { name: "Account menu" }));
  await user.click(await screen.findByRole("menuitem", { name: /^Settings/ }));
  const sections = await screen.findByRole("navigation", { name: "Settings sections" });
  await user.click(within(sections).getByRole("button", { name: "Slack" }));
  await user.click(await screen.findByRole("tab", { name: /^Members/ }));
};

/** The Invite page, from the rail, for the owner and admins. */
const openInvitePage = async (user: ReturnType<typeof userEvent.setup>) => {
  const places = await screen.findByRole("navigation", { name: "Places" });
  await user.click(await within(places).findByRole("button", { name: "Invite" }));
};

const openWorkspaceMembersPage = async (user: ReturnType<typeof userEvent.setup>) => {
  const sidebar = await screen.findByRole("complementary", { name: "Workspace" });
  await user.click(await within(sidebar).findByRole("button", { name: "Members" }));
};

const chooseRole = async (
  user: ReturnType<typeof userEvent.setup>,
  container: HTMLElement,
  personName: string,
  roleLabel: "Member" | "Guest",
) => {
  await user.click(within(container).getByRole("combobox", { name: `Role for ${personName}` }));
  await user.click(await screen.findByRole("option", { name: roleLabel }));
};

const danaId = "00000000-0000-4000-8000-000000000401";
const eliGuestId = "00000000-0000-4000-8000-000000000402";
const noMailGuestId = "00000000-0000-4000-8000-000000000403";
const emailedId = "00000000-0000-4000-8000-000000000404";
const linkedId = "00000000-0000-4000-8000-000000000405";
const emailedInviteUuid = "00000000-0000-4000-8000-000000000901";
const replacementInviteUuid = "00000000-0000-4000-8000-000000000902";

const rosterPeople: ReadonlyArray<SlackPerson> = [
  slackPerson({ id: danaId, name: "Dana Member", isGuest: false, hasEmail: true }),
  slackPerson({ id: eliGuestId, name: "Eli Guest", isGuest: true, hasEmail: true }),
  slackPerson({ id: noMailGuestId, name: "NoMail Guest", isGuest: true, hasEmail: false }),
  slackPerson({
    id: emailedId,
    name: "Ines Emailed",
    invited: true,
    emailInviteId: emailedInviteUuid,
  }),
  slackPerson({ id: linkedId, name: "Lin Linked", invited: true, emailInviteId: null }),
];

const peoplePage = (
  people: ReadonlyArray<SlackPerson>,
  filter: "all" | "notInZeke" = "all",
  query = "",
): SlackPeopleView => ({
  query,
  show: { tab: "members", filter },
  counts: { all: people.length, inZeke: 0, invited: 2, notInZeke: 3 },
  status: "loaded",
  people,
  hasMore: false,
  loadingMore: false,
  matchedUserIds: [],
  matching: [],
  refused: false,
  matchFailures: [],
});

const nameCellOf = (row: HTMLTableRowElement) => row.querySelectorAll("td")[1]!;

describe("Settings › Slack › Members invites", () => {
  it("shows Guest badges and distinguishes Invite emailed from Invite link made", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      members: membersAs("owner"),
      slack: connectedSlack(peoplePage(rosterPeople)),
    });
    const user = userEvent.setup();
    render(<App />);
    await openSlackMembersTab(user);

    const danaRow = (await screen.findByText("Dana Member")).closest("tr")!;
    const eliRow = screen.getByText("Eli Guest").closest("tr")!;
    const noMailRow = screen.getByText("NoMail Guest").closest("tr")!;
    const emailedRow = screen.getByText("Ines Emailed").closest("tr")!;
    const linkedRow = screen.getByText("Lin Linked").closest("tr")!;

    expect(within(nameCellOf(danaRow)).queryByText("Guest")).toBeNull();
    expect(within(nameCellOf(eliRow)).getByText("Guest")).toBeTruthy();
    expect(within(nameCellOf(noMailRow)).getByText("Guest")).toBeTruthy();
    expect(within(emailedRow).getByText("Invite emailed")).toBeTruthy();
    expect(within(linkedRow).getByText("Invite link made")).toBeTruthy();
  });

  it("bulk-invites selected people with overridden roles and guest end date, keeping only failures selected", async () => {
    const partialOutcome = membersAs("owner", {
      slackInviteOutcome: {
        sentCount: 1,
        alreadyMembers: ["Already Here"],
        noEmail: ["No Mail"],
        duplicateEmail: ["Twin Mail"],
        failed: [
          {
            slackPersonId: eliGuestId,
            name: "Eli Guest",
            message: "Could not deliver email.",
          },
        ],
      },
    });
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      members: membersAs("owner"),
      slack: connectedSlack(peoplePage(rosterPeople)),
      answerMembers: { sendSlackInvites: partialOutcome },
    });
    const user = userEvent.setup();
    render(<App />);
    await openSlackMembersTab(user);

    const danaRow = (await screen.findByText("Dana Member")).closest("tr")!;
    const eliRow = screen.getByText("Eli Guest").closest("tr")!;

    // Select Dana (default Member): no guest end date until a guest is selected or role overridden.
    await user.click(within(danaRow).getByRole("checkbox", { name: "Select Dana Member" }));
    const bulkBar = await screen.findByRole("region", { name: "Selected Slack members" });
    expect(within(bulkBar).getByText("1 Slack member selected")).toBeTruthy();
    expect(within(bulkBar).queryByLabelText("Last day of access (optional)")).toBeNull();

    // Override Dana to Guest and Eli to Member: guest end date applies only to Dana.
    await chooseRole(user, danaRow, "Dana Member", "Guest");
    await chooseRole(user, eliRow, "Eli Guest", "Member");
    await user.click(within(eliRow).getByRole("checkbox", { name: "Select Eli Guest" }));
    expect(within(bulkBar).getByText("2 Slack members selected")).toBeTruthy();
    await user.type(within(bulkBar).getByLabelText("Last day of access (optional)"), "2099-01-01");

    await user.click(within(bulkBar).getByRole("button", { name: "Send 2 invites" }));
    expect(zeke.memberCalls).toContainEqual({
      name: "sendSlackInvites",
      arguments: [
        adaAccount.id,
        engineId,
        [
          { slackPersonId: danaId, role: "guest", guestAccessEndDay: "2099-01-01" },
          { slackPersonId: eliGuestId, role: "member", guestAccessEndDay: null },
        ],
      ],
    });

    expect(await screen.findByText("Sent 1 invite.")).toBeTruthy();
    expect(screen.getByText("Already in this workspace: Already Here.")).toBeTruthy();
    expect(screen.getByText("No email on file in Slack: No Mail.")).toBeTruthy();
    expect(screen.getByText("Skipped duplicate email: Twin Mail.")).toBeTruthy();
    expect(screen.getByText("Could not send to Eli Guest: Could not deliver email.")).toBeTruthy();
    expect(within(bulkBar).getByText("1 Slack member selected")).toBeTruthy();
    expect(zeke.slackCalls).toContainEqual({
      name: "searchSlackPeople",
      arguments: [adaAccount.id, engineId, "", "members", "all"],
    });
  });

  it("sets one role for everyone selected from the bulk bar, saying Mixed while their rows differ", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      members: membersAs("owner"),
      slack: connectedSlack(peoplePage(rosterPeople)),
    });
    const user = userEvent.setup();
    render(<App />);
    await openSlackMembersTab(user);

    const danaRow = (await screen.findByText("Dana Member")).closest("tr")!;
    const eliRow = screen.getByText("Eli Guest").closest("tr")!;
    await user.click(within(danaRow).getByRole("checkbox", { name: "Select Dana Member" }));
    const bulkBar = await screen.findByRole("region", { name: "Selected Slack members" });
    // A calm hairline card on the sidebar tint, never a stripe on one side.
    expect(bulkBar.className).toContain("rounded-[10px]");
    expect(bulkBar.className).toContain("bg-sidebar/60");
    expect(bulkBar.className).not.toMatch(/border-l-/);
    const role = within(bulkBar).getByRole("combobox", { name: "Role for selected Slack members" });
    expect(role.textContent).toContain("Member");
    expect(within(bulkBar).getByRole("button", { name: "Send 1 invite" })).toBeTruthy();

    // Eli is a guest in Slack: the two rows differ.
    await user.click(within(eliRow).getByRole("checkbox", { name: "Select Eli Guest" }));
    expect(role.textContent).toContain("Mixed");
    expect(within(bulkBar).getByLabelText("Last day of access (optional)")).toBeTruthy();

    // Member for both: every selected row follows, and no guest end date.
    await user.click(role);
    await user.click(await screen.findByRole("option", { name: "Member" }));
    expect(role.textContent).toContain("Member");
    expect(
      within(eliRow).getByRole("combobox", { name: "Role for Eli Guest" }).textContent,
    ).toContain("Member");
    expect(within(bulkBar).queryByLabelText("Last day of access (optional)")).toBeNull();

    // Guest for both, then send.
    await user.click(role);
    await user.click(await screen.findByRole("option", { name: "Guest" }));
    expect(
      within(danaRow).getByRole("combobox", { name: "Role for Dana Member" }).textContent,
    ).toContain("Guest");
    await user.click(within(bulkBar).getByRole("button", { name: "Send 2 invites" }));
    expect(zeke.memberCalls).toContainEqual({
      name: "sendSlackInvites",
      arguments: [
        adaAccount.id,
        engineId,
        [
          { slackPersonId: danaId, role: "guest", guestAccessEndDay: null },
          { slackPersonId: eliGuestId, role: "guest", guestAccessEndDay: null },
        ],
      ],
    });
  });

  it("passes the chosen role and visible guest end date when clicking Copy link, and drops a gone person", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      members: membersAs("owner"),
      slack: connectedSlack(peoplePage(rosterPeople)),
      answerMembers: {
        createInvite: membersAs("owner", {}, slackPersonGoneNotice),
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await openSlackMembersTab(user);

    const danaRow = (await screen.findByText("Dana Member")).closest("tr")!;
    await user.click(within(danaRow).getByRole("checkbox", { name: "Select Dana Member" }));
    await chooseRole(user, danaRow, "Dana Member", "Guest");
    const bulkBar = await screen.findByRole("region", { name: "Selected Slack members" });
    await user.type(within(bulkBar).getByLabelText("Last day of access (optional)"), "2099-03-03");
    await user.click(within(danaRow).getByRole("button", { name: "Copy link for Dana Member" }));

    expect(zeke.memberCalls).toContainEqual({
      name: "createInvite",
      arguments: [adaAccount.id, engineId, "guest", "2099-03-03", danaId],
    });
    await user.click((await screen.findAllByRole("button", { name: "Close" }))[0]!);
    expect(screen.queryByRole("region", { name: "Selected Slack members" })).toBeNull();
  });

  it("handles direct Invite with visible guest end date, no-email Invite to Zeke, and unlocks after roster reload", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      members: membersAs("owner"),
      slack: connectedSlack(peoplePage(rosterPeople)),
      answerMembers: {
        sendSlackInvites: membersAs("owner", {
          slackInviteOutcome: {
            sentCount: 1,
            alreadyMembers: [],
            noEmail: [],
            duplicateEmail: [],
            failed: [],
          },
        }),
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await openSlackMembersTab(user);

    const eliRow = (await screen.findByText("Eli Guest")).closest("tr")!;
    const noMailRow = screen.getByText("NoMail Guest").closest("tr")!;

    // Row without email keeps Invite to Zeke passing guest role for Slack guests.
    expect(within(noMailRow).queryByRole("checkbox")).toBeNull();
    await user.click(
      within(noMailRow).getByRole("button", { name: "Invite to Zeke (NoMail Guest)" }),
    );
    expect(zeke.memberCalls).toContainEqual({
      name: "createInvite",
      arguments: [adaAccount.id, engineId, "guest", null, noMailGuestId],
    });
    await user.click((await screen.findAllByRole("button", { name: "Close" }))[0]!);

    // Selecting Eli Guest and typing a bulk end date applies that visible date on direct Invite.
    await user.click(within(eliRow).getByRole("checkbox", { name: "Select Eli Guest" }));
    const bulkBar = await screen.findByRole("region", { name: "Selected Slack members" });
    await user.type(within(bulkBar).getByLabelText("Last day of access (optional)"), "2099-02-02");

    const inviteEli = within(eliRow).getByRole("button", { name: "Invite Eli Guest" });
    await user.click(inviteEli);
    expect(zeke.memberCalls).toContainEqual({
      name: "sendSlackInvites",
      arguments: [
        adaAccount.id,
        engineId,
        [{ slackPersonId: eliGuestId, role: "guest", guestAccessEndDay: "2099-02-02" }],
      ],
    });
    expect(inviteEli.hasAttribute("disabled")).toBe(true);

    // Once the reloaded roster marks Eli as Invited, the row transitions cleanly.
    await act(async () => {
      zeke.pushSlack(
        connectedSlack(
          peoplePage([
            slackPerson({
              id: eliGuestId,
              name: "Eli Guest",
              isGuest: true,
              invited: true,
              emailInviteId: replacementInviteUuid,
            }),
          ]),
        ),
      );
    });
    expect(screen.getByText("Invite emailed")).toBeTruthy();
  });

  it("holds the mixed-batch lock across stale in-flight publishes and unlocks skipped people once reloaded", async () => {
    const initialRows = [rosterPeople[0]!, rosterPeople[1]!];
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      members: membersAs("owner"),
      slack: connectedSlack(peoplePage(initialRows)),
      answerMembers: {
        sendSlackInvites: membersAs("owner", {
          slackInviteOutcome: {
            sentCount: 1,
            alreadyMembers: [],
            noEmail: [],
            duplicateEmail: ["Eli Guest"],
            failed: [],
          },
        }),
      },
    });
    let resolveReload: ((view: SlackViewEncoded) => void) | undefined;
    vi.spyOn(window.zeke, "searchSlackPeople").mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveReload = resolve;
        }),
    );
    const user = userEvent.setup();
    render(<App />);
    await openSlackMembersTab(user);

    const danaRow = (await screen.findByText("Dana Member")).closest("tr")!;
    const eliRow = screen.getByText("Eli Guest").closest("tr")!;
    await user.click(within(danaRow).getByRole("checkbox", { name: "Select Dana Member" }));
    await user.click(within(eliRow).getByRole("checkbox", { name: "Select Eli Guest" }));
    await user.click(screen.getByRole("button", { name: /^Send \d+ invites?$/ }));

    await waitFor(() => {
      expect(resolveReload).toBeDefined();
    });

    // While the post-send reload is in flight, intermediate publishes with pre-send rows keep both locked.
    await act(async () => {
      zeke.pushSlack(connectedSlack({ ...peoplePage(initialRows), refreshing: true }));
    });
    expect(
      screen.getByRole("button", { name: "Invite Dana Member" }).hasAttribute("disabled"),
    ).toBe(true);
    expect(screen.getByRole("button", { name: "Invite Eli Guest" }).hasAttribute("disabled")).toBe(
      true,
    );

    await act(async () => {
      zeke.pushSlack(connectedSlack(peoplePage(initialRows)));
    });
    expect(
      screen.getByRole("button", { name: "Invite Dana Member" }).hasAttribute("disabled"),
    ).toBe(true);

    // Once the reload resolves with the fresh roster, Dana transitions and skipped Eli unlocks.
    const reloaded = connectedSlack(
      peoplePage([
        slackPerson({
          id: danaId,
          name: "Dana Member",
          invited: true,
          emailInviteId: replacementInviteUuid,
        }),
        slackPerson({ id: eliGuestId, name: "Eli Guest", isGuest: true, hasEmail: true }),
      ]),
    );
    await act(async () => {
      zeke.pushSlack(reloaded);
      resolveReload!(reloaded);
    });
    expect(screen.getByText("Invite emailed")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Invite Eli Guest" }).hasAttribute("disabled")).toBe(
      false,
    );
  });

  it("unlocks a skipped on-screen person after reload when the emailed person is off the current search page", async () => {
    const danaOnly = peoplePage([rosterPeople[0]!], "all", "");
    const eliOnly = peoplePage([rosterPeople[1]!], "all", "Eli");
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      members: membersAs("owner"),
      slack: connectedSlack(danaOnly),
      answerMembers: {
        sendSlackInvites: membersAs("owner", {
          slackInviteOutcome: {
            sentCount: 1,
            alreadyMembers: [],
            noEmail: [],
            duplicateEmail: ["Eli Guest"],
            failed: [],
          },
        }),
      },
    });
    vi.spyOn(window.zeke, "searchSlackPeople").mockImplementation(
      (_accountId, _workspaceId, query) =>
        Promise.resolve(connectedSlack(query === "Eli" ? eliOnly : danaOnly)),
    );
    const user = userEvent.setup();
    render(<App />);
    await openSlackMembersTab(user);

    // Select Dana on the first page, then search "Eli" and select Eli as well.
    const danaRow = (await screen.findByText("Dana Member")).closest("tr")!;
    await user.click(within(danaRow).getByRole("checkbox", { name: "Select Dana Member" }));
    const searchBox = screen.getByRole("searchbox", { name: "Search members" });
    await user.type(searchBox, "Eli");
    const eliRow = (await screen.findByText("Eli Guest")).closest("tr")!;
    await user.click(within(eliRow).getByRole("checkbox", { name: "Select Eli Guest" }));

    // Send invites: Dana (off-page) is emailed, Eli (on-page) is skipped as duplicateEmail.
    await user.click(screen.getByRole("button", { name: /^Send \d+ invites?$/ }));
    expect(await screen.findByText("Sent 1 invite.")).toBeTruthy();

    // After the reload of "Eli" settles, skipped Eli must unlock even though Dana is off-page.
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Invite Eli Guest" }).hasAttribute("disabled"),
      ).toBe(false);
    });
  });

  it("keeps the mixed-batch lock while Show more or an unreachable reload leaves pre-send rows on screen", async () => {
    const initialRows = [rosterPeople[0]!, rosterPeople[1]!];
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      members: membersAs("owner"),
      slack: connectedSlack({ ...peoplePage(initialRows), hasMore: true, loadingMore: true }),
      answerMembers: {
        sendSlackInvites: membersAs("owner", {
          slackInviteOutcome: {
            sentCount: 1,
            alreadyMembers: [],
            noEmail: [],
            duplicateEmail: ["Eli Guest"],
            failed: [],
          },
        }),
      },
      answerSlack: {
        // Simulates searchSlackPeople deferring behind an in-flight Show more.
        searchSlackPeople: connectedSlack({
          ...peoplePage(initialRows),
          hasMore: true,
          loadingMore: true,
          refreshing: true,
        }),
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await openSlackMembersTab(user);

    const danaRow = (await screen.findByText("Dana Member")).closest("tr")!;
    const eliRow = screen.getByText("Eli Guest").closest("tr")!;
    await user.click(within(danaRow).getByRole("checkbox", { name: "Select Dana Member" }));
    await user.click(within(eliRow).getByRole("checkbox", { name: "Select Eli Guest" }));
    await user.click(screen.getByRole("button", { name: /^Send \d+ invites?$/ }));

    // Even after searchSlackPeople returns, both rows stay locked while loadingMore / refreshing.
    expect(await screen.findByText("Sent 1 invite.")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Invite Dana Member" }).hasAttribute("disabled"),
    ).toBe(true);
    expect(screen.getByRole("button", { name: "Invite Eli Guest" }).hasAttribute("disabled")).toBe(
      true,
    );

    // If the follow-up reload fails, pre-send rows stay on screen with status "unreachable" and stay locked.
    await act(async () => {
      zeke.pushSlack(
        connectedSlack({
          ...peoplePage(initialRows),
          status: "unreachable",
          loadingMore: false,
        }),
      );
    });
    expect(
      screen.getByRole("button", { name: "Invite Dana Member" }).hasAttribute("disabled"),
    ).toBe(true);

    // Once a subsequent reload succeeds, Dana transitions and skipped Eli unlocks.
    await act(async () => {
      zeke.pushSlack(
        connectedSlack(
          peoplePage([
            slackPerson({
              id: danaId,
              name: "Dana Member",
              invited: true,
              emailInviteId: replacementInviteUuid,
            }),
            slackPerson({ id: eliGuestId, name: "Eli Guest", isGuest: true, hasEmail: true }),
          ]),
        ),
      );
    });
    expect(screen.getByText("Invite emailed")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Invite Eli Guest" }).hasAttribute("disabled")).toBe(
      false,
    );
  });

  it("keeps Send invites and guest end-date visibility aligned with live isGuest changes on reload", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      members: membersAs("owner"),
      slack: connectedSlack(peoplePage([rosterPeople[0]!])),
      answerMembers: {
        sendSlackInvites: membersAs("owner", {
          slackInviteOutcome: {
            sentCount: 1,
            alreadyMembers: [],
            noEmail: [],
            duplicateEmail: [],
            failed: [],
          },
        }),
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await openSlackMembersTab(user);

    const danaRow = (await screen.findByText("Dana Member")).closest("tr")!;
    await user.click(within(danaRow).getByRole("checkbox", { name: "Select Dana Member" }));
    expect(screen.queryByLabelText("Last day of access (optional)")).toBeNull();

    // A roster reload updates Dana's live Slack guest flag from false to true while checked.
    await act(async () => {
      zeke.pushSlack(
        connectedSlack(
          peoplePage([
            slackPerson({ id: danaId, name: "Dana Member", isGuest: true, hasEmail: true }),
          ]),
        ),
      );
    });

    const endDateInput = await screen.findByLabelText("Last day of access (optional)");
    await user.type(endDateInput, "2099-01-01");
    await user.click(screen.getByRole("button", { name: /^Send \d+ invites?$/ }));

    expect(zeke.memberCalls).toContainEqual({
      name: "sendSlackInvites",
      arguments: [
        adaAccount.id,
        engineId,
        [{ slackPersonId: danaId, role: "guest", guestAccessEndDay: "2099-01-01" }],
      ],
    });
  });

  it("reloads the roster when an all-alreadyMembers batch returns sentCount 0", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      members: membersAs("owner"),
      slack: connectedSlack(peoplePage([rosterPeople[0]!])),
      answerMembers: {
        sendSlackInvites: membersAs("owner", {
          slackInviteOutcome: {
            sentCount: 0,
            alreadyMembers: ["Dana Member"],
            noEmail: [],
            duplicateEmail: [],
            failed: [],
          },
        }),
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await openSlackMembersTab(user);

    const danaRow = (await screen.findByText("Dana Member")).closest("tr")!;
    await user.click(within(danaRow).getByRole("checkbox", { name: "Select Dana Member" }));
    await user.click(screen.getByRole("button", { name: /^Send \d+ invites?$/ }));

    expect(await screen.findByText("Already in this workspace: Dana Member.")).toBeTruthy();
    expect(zeke.slackCalls).toContainEqual({
      name: "searchSlackPeople",
      arguments: [adaAccount.id, engineId, "", "members", "all"],
    });
  });

  it("locks Resend and reloads the roster when resend fails after cancelling the previous invite", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      members: membersAs("owner"),
      slack: connectedSlack(peoplePage(rosterPeople)),
      answerMembers: {
        resendInvite: membersAs(
          "owner",
          {},
          `This address can't receive invite emails.${resendCancelledSuffix}`,
        ),
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await openSlackMembersTab(user);

    const resendButton = await screen.findByRole("button", {
      name: "Resend invite to Ines Emailed",
    });
    await user.click(resendButton);
    expect(resendButton.hasAttribute("disabled")).toBe(true);
    expect(zeke.slackCalls).toContainEqual({
      name: "searchSlackPeople",
      arguments: [adaAccount.id, engineId, "", "members", "all"],
    });
  });

  it("reloads and disables Resend for the revoked invite id until the fresh invite id arrives", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      members: membersAs("owner"),
      slack: connectedSlack(peoplePage(rosterPeople)),
    });
    const user = userEvent.setup();
    render(<App />);
    await openSlackMembersTab(user);

    const emailedRow = (await screen.findByText("Ines Emailed")).closest("tr")!;
    const linkedRow = screen.getByText("Lin Linked").closest("tr")!;
    expect(within(linkedRow).queryByRole("button", { name: /Resend/ })).toBeNull();

    const resendButton = within(emailedRow).getByRole("button", {
      name: "Resend invite to Ines Emailed",
    });
    await user.click(resendButton);
    expect(zeke.memberCalls).toContainEqual({
      name: "resendInvite",
      arguments: [adaAccount.id, engineId, emailedInviteUuid],
    });
    expect(
      await screen.findByText(
        "Sent a fresh invite to Ines Emailed. The previous link no longer works.",
      ),
    ).toBeTruthy();
    expect(resendButton.hasAttribute("disabled")).toBe(true);
    expect(zeke.slackCalls).toContainEqual({
      name: "searchSlackPeople",
      arguments: [adaAccount.id, engineId, "", "members", "all"],
    });

    // Once the reloaded roster brings the replacement invite id, Resend re-arms.
    await act(async () => {
      zeke.pushSlack(
        connectedSlack(
          peoplePage([
            slackPerson({
              id: emailedId,
              name: "Ines Emailed",
              invited: true,
              emailInviteId: replacementInviteUuid,
            }),
          ]),
        ),
      );
    });
    expect(
      screen
        .getByRole("button", { name: "Resend invite to Ines Emailed" })
        .hasAttribute("disabled"),
    ).toBe(false);
  });

  it("clears stale selection and reloads the roster when SlackPersonNotFound is returned", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      members: membersAs("owner"),
      slack: connectedSlack(peoplePage(rosterPeople)),
      answerMembers: {
        sendSlackInvites: membersAs("owner", {}, slackPersonGoneNotice),
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await openSlackMembersTab(user);

    const danaRow = (await screen.findByText("Dana Member")).closest("tr")!;
    await user.click(within(danaRow).getByRole("checkbox", { name: "Select Dana Member" }));
    const bulkBar = await screen.findByRole("region", { name: "Selected Slack members" });
    await user.click(within(bulkBar).getByRole("button", { name: /^Send \d+ invites?$/ }));

    const slackMain = screen.getByRole("main", { name: "Slack" });
    expect(await within(slackMain).findByText(slackPersonGoneNotice)).toBeTruthy();
    expect(within(slackMain).queryByRole("region", { name: "Selected Slack members" })).toBeNull();
    expect(zeke.slackCalls).toContainEqual({
      name: "searchSlackPeople",
      arguments: [adaAccount.id, engineId, "", "members", "all"],
    });
  });

  it("caps checkbox selection at 50 people", async () => {
    const fiftyOnePeople = Array.from({ length: 51 }, (_, index) =>
      slackPerson({
        id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
        name: `Person ${String(index + 1).padStart(2, "0")}`,
        hasEmail: true,
      }),
    );
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      members: membersAs("owner", { emailEnabled: true }),
      slack: connectedSlack(peoplePage(fiftyOnePeople)),
    });
    const user = userEvent.setup();
    render(<App />);
    await openSlackMembersTab(user);

    const checkboxes = await screen.findAllByRole("checkbox");
    expect(checkboxes).toHaveLength(51);
    act(() => {
      for (let index = 0; index < 49; index += 1) {
        fireEvent.click(checkboxes[index]!);
      }
    });
    await user.click(checkboxes[49]!);
    expect(screen.getByText("50 Slack members selected (max 50)")).toBeTruthy();
    expect(checkboxes[50]!.getAttribute("aria-disabled")).toBe("true");
  });

  it("falls back to copyable link invites when email invites are disabled", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      members: membersAs("owner", { emailEnabled: false }),
      slack: connectedSlack(peoplePage(rosterPeople)),
    });
    const user = userEvent.setup();
    render(<App />);
    await openSlackMembersTab(user);

    expect(await screen.findByText("Eli Guest")).toBeTruthy();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("button", { name: /Resend/ })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Invite to Zeke (Eli Guest)" }));
    expect(zeke.memberCalls).toContainEqual({
      name: "createInvite",
      arguments: [adaAccount.id, engineId, "guest", null, eliGuestId],
    });
  });

  it("shows Guest badges and invited states to non-admin members without invite or resend controls", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      members: membersAs("member"),
      slack: connectedSlack(peoplePage(rosterPeople)),
    });
    const user = userEvent.setup();
    render(<App />);
    await openSlackMembersTab(user);

    const eliRow = (await screen.findByText("Eli Guest")).closest("tr")!;
    const emailedRow = screen.getByText("Ines Emailed").closest("tr")!;
    const linkedRow = screen.getByText("Lin Linked").closest("tr")!;
    expect(within(eliRow).getByText("Guest")).toBeTruthy();
    expect(within(emailedRow).getByText("Invite emailed")).toBeTruthy();
    expect(within(linkedRow).getByText("Invite link made")).toBeTruthy();
    expect(screen.queryByRole("checkbox")).toBeNull();
    const table = screen.getByRole("table");
    expect(within(table).queryByRole("button", { name: /Invite/ })).toBeNull();
    expect(within(table).queryByRole("button", { name: /Resend/ })).toBeNull();
  });

  it("reloads using the latest filter and search query when they change while a send is in flight", async () => {
    let resolveSend: ((view: MembersViewEncoded) => void) | undefined;
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      members: membersAs("owner"),
      slack: connectedSlack(peoplePage([rosterPeople[0]!, rosterPeople[1]!])),
    });
    vi.spyOn(window.zeke, "sendSlackInvites").mockImplementation(
      (accountId, workspaceId, people) => {
        zeke.memberCalls.push({
          name: "sendSlackInvites",
          arguments: [accountId, workspaceId, people],
        });
        return new Promise((resolve) => {
          resolveSend = resolve;
        });
      },
    );
    const user = userEvent.setup();
    render(<App />);
    await openSlackMembersTab(user);

    const danaRow = (await screen.findByText("Dana Member")).closest("tr")!;
    await user.click(within(danaRow).getByRole("button", { name: "Invite Dana Member" }));
    expect(resolveSend).toBeDefined();

    // While the send is unresolved, switch the Members filter and type a new search query.
    await user.click(
      within(screen.getByRole("group", { name: "Filter Slack members" })).getByRole("button", {
        name: /^Invited/,
      }),
    );
    const searchBox = screen.getByRole("searchbox", { name: "Search members" });
    await user.type(searchBox, "Dana");

    const callsBeforeFinish = zeke.slackCalls.filter(
      (call) => call.name === "searchSlackPeople",
    ).length;

    await act(async () => {
      resolveSend!(
        membersAs("owner", {
          slackInviteOutcome: {
            sentCount: 1,
            alreadyMembers: [],
            noEmail: [],
            duplicateEmail: [],
            failed: [],
          },
        }),
      );
    });

    await waitFor(() => {
      const searchCalls = zeke.slackCalls.filter((call) => call.name === "searchSlackPeople");
      expect(searchCalls.length).toBeGreaterThan(callsBeforeFinish);
      const last = searchCalls.at(-1)!;
      expect(last.arguments).toEqual([adaAccount.id, engineId, "Dana", "members", "invited"]);
    });
  });
});

describe("The Invite page's Import from Slack", () => {
  it("hides Invite from Slack when Slack is not connected", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      members: membersAs("owner"),
      slack: disconnectedSlack(),
    });
    const user = userEvent.setup();
    render(<App />);
    await openInvitePage(user);
    expect(await screen.findByRole("heading", { name: "Invite by email" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Import from Slack" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Invite from Slack" })).toBeNull();
  });

  it("shows the Import from Slack card with its button while Slack is connected", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      members: membersAs("admin"),
      slack: connectedSlack(null),
    });
    const user = userEvent.setup();
    render(<App />);
    await openInvitePage(user);
    const card = (await screen.findByRole("heading", { name: "Import from Slack" })).closest(
      "section",
    );
    expect(card).not.toBeNull();
    expect(within(card!).getByRole("button", { name: "Invite from Slack" })).toBeTruthy();
  });

  it("hides Invite from Slack when email invites are disabled", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      members: membersAs("owner", { emailEnabled: false }),
      slack: connectedSlack(null),
    });
    const user = userEvent.setup();
    render(<App />);
    await openInvitePage(user);
    expect(await screen.findByRole("heading", { name: "Import from Slack" })).toBeTruthy();
    expect(
      screen.getByText(/Email invites are not set up on this server, so Zeke cannot email people/),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Invite from Slack" })).toBeNull();
  });

  it("hides Invite from Slack for non-admin members", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      members: membersAs("member"),
      slack: connectedSlack(null),
    });
    const user = userEvent.setup();
    render(<App />);
    await openWorkspaceMembersPage(user);
    expect(await screen.findByRole("list", { name: "People" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Import from Slack" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Invite from Slack" })).toBeNull();
  });

  it("loads Not in Zeke Slack people, supports search and role overrides, avoids flashing prior outcomes, and keeps failures selected", async () => {
    const notInZeke = [rosterPeople[0]!, rosterPeople[1]!, rosterPeople[2]!];
    let resolveSend: ((view: MembersViewEncoded) => void) | undefined;
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      // Pre-existing outcome from an earlier batch must NOT flash when Send invites starts.
      members: membersAs("owner", {
        slackInviteOutcome: {
          sentCount: 9,
          alreadyMembers: [],
          noEmail: [],
          duplicateEmail: [],
          failed: [],
        },
      }),
      slack: connectedSlack(null),
      answerSlack: {
        searchSlackPeople: connectedSlack(peoplePage(notInZeke, "notInZeke")),
      },
    });
    vi.spyOn(window.zeke, "sendSlackInvites").mockImplementation(
      (accountId, workspaceId, people) => {
        zeke.memberCalls.push({
          name: "sendSlackInvites",
          arguments: [accountId, workspaceId, people],
        });
        return new Promise((resolve) => {
          resolveSend = resolve;
        });
      },
    );
    const user = userEvent.setup();
    render(<App />);
    await openInvitePage(user);

    await user.click(await screen.findByRole("button", { name: "Invite from Slack" }));

    const dialog = await screen.findByRole("dialog", { name: "Invite from Slack" });
    await waitFor(() => {
      expect(within(dialog).getByText("Dana Member")).toBeTruthy();
    });
    expect(zeke.slackCalls).toContainEqual({
      name: "reportSlackPeopleShown",
      arguments: [adaAccount.id, engineId, true],
    });
    expect(zeke.slackCalls).toContainEqual({
      name: "searchSlackPeople",
      arguments: [adaAccount.id, engineId, "", "members", "notInZeke"],
    });

    await user.type(within(dialog).getByLabelText("Search Slack members"), "eli");
    await waitFor(() => {
      expect(zeke.slackCalls).toContainEqual({
        name: "searchSlackPeople",
        arguments: [adaAccount.id, engineId, "eli", "members", "notInZeke"],
      });
    });

    expect(within(dialog).getByText("No email in Slack")).toBeTruthy();
    expect(
      within(dialog)
        .getByRole("checkbox", { name: "Select NoMail Guest" })
        .getAttribute("aria-disabled"),
    ).toBe("true");

    // Override Eli Guest -> Member and select both Dana (Member) and Eli (now Member), then override Dana -> Guest.
    await chooseRole(user, dialog, "Eli Guest", "Member");
    await chooseRole(user, dialog, "Dana Member", "Guest");
    await user.click(within(dialog).getByRole("checkbox", { name: "Select Dana Member" }));
    await user.click(within(dialog).getByRole("checkbox", { name: "Select Eli Guest" }));
    expect(within(dialog).getByText("2 selected")).toBeTruthy();
    await user.type(within(dialog).getByLabelText("Last day of access (optional)"), "2099-01-01");

    await user.click(within(dialog).getByRole("button", { name: "Send invites" }));
    // While in flight, the previous batch's "Sent invites to 9 people." must NOT flash.
    expect(within(dialog).queryByText("Sent invites to 9 people.")).toBeNull();

    await act(async () => {
      resolveSend?.(
        membersAs("owner", {
          slackInviteOutcome: {
            sentCount: 1,
            alreadyMembers: [],
            noEmail: [],
            duplicateEmail: [],
            failed: [
              {
                slackPersonId: eliGuestId,
                name: "Eli Guest",
                message: "Could not deliver email.",
              },
            ],
          },
        }),
      );
    });

    expect(zeke.memberCalls).toContainEqual({
      name: "sendSlackInvites",
      arguments: [
        adaAccount.id,
        engineId,
        [
          { slackPersonId: danaId, role: "guest", guestAccessEndDay: "2099-01-01" },
          { slackPersonId: eliGuestId, role: "member", guestAccessEndDay: null },
        ],
      ],
    });
    expect(await within(dialog).findByText("Sent 1 invite.")).toBeTruthy();
    expect(
      within(dialog).getByText("Could not send to Eli Guest: Could not deliver email."),
    ).toBeTruthy();
    expect(within(dialog).getByText("1 selected")).toBeTruthy();

    await user.click(within(dialog).getAllByRole("button", { name: "Close" })[0]!);
    await waitFor(() => {
      expect(zeke.slackCalls).toContainEqual({
        name: "reportSlackPeopleShown",
        arguments: [adaAccount.id, engineId, false],
      });
    });
  });

  it("shows one quiet sentence and stops Slack people loads if email invites turn off while open", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      members: membersAs("owner", { emailEnabled: true }),
      slack: connectedSlack(null),
      answerSlack: {
        searchSlackPeople: connectedSlack(peoplePage([rosterPeople[0]!], "notInZeke")),
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await openInvitePage(user);

    await user.click(await screen.findByRole("button", { name: "Invite from Slack" }));
    const dialog = await screen.findByRole("dialog", { name: "Invite from Slack" });
    await waitFor(() => {
      expect(within(dialog).getByText("Dana Member")).toBeTruthy();
    });

    await act(async () => {
      zeke.pushMembers(membersAs("owner", { emailEnabled: false }));
    });

    expect(
      within(dialog).getByText(
        "Email invites are not set up on this server. Use an invite link instead.",
      ),
    ).toBeTruthy();
    expect(within(dialog).queryByLabelText("Search Slack members")).toBeNull();
    await waitFor(() => {
      expect(zeke.slackCalls).toContainEqual({
        name: "reportSlackPeopleShown",
        arguments: [adaAccount.id, engineId, false],
      });
    });
  });
});
