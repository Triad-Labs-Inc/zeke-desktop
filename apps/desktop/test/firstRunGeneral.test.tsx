// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  ChannelsViewEncoded,
  MembersViewEncoded,
  MessagesViewEncoded,
  SlackHistory,
  SlackViewEncoded,
  WorkspaceRole,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { rememberDismissed } from "../src/renderer/lib/dismissals.ts";
import { rosterLine } from "../src/renderer/lib/roster.ts";
import {
  adaAccount,
  emptyChannels,
  emptyMembers,
  emptyMessages,
  emptySlack,
  emptyView,
  emptyWorkspaces,
  installDialogShims,
  stubZeke,
} from "./fakeZeke.tsx";

/**
 * #general on a workspace's first run: the card for an owner or admin
 * alone in it, the welcome once others are there, and, with Slack
 * connected, the history copy's pill in the header and the strip that
 * invites people from Slack. Names invented.
 */

installDialogShims();

beforeEach(() => {
  window.localStorage.clear();
});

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

type WorkspaceChannels = NonNullable<ChannelsViewEncoded["workspace"]>;
type ChannelEncoded = WorkspaceChannels["channels"][number];
type WorkspaceMembers = NonNullable<MembersViewEncoded["workspace"]>;
type MemberEncoded = WorkspaceMembers["members"][number];

const channel = (
  id: string,
  name: string,
  extra: Partial<ChannelEncoded> = {},
): ChannelEncoded => ({
  id,
  name,
  visibility: "public",
  isGeneral: name === "general",
  isInChannel: true,
  isCreator: false,
  memberCount: 1,
  conversation: null,
  ...extra,
});

const channelsView = (
  general: ChannelEncoded,
  others: ReadonlyArray<ChannelEncoded> = [],
): ChannelsViewEncoded => ({
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    channels: [general, ...others],
    selectedChannelId: general.id,
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: null,
  },
});

const emptyGeneral = (forChannel: ChannelEncoded): MessagesViewEncoded => ({
  ...emptyMessages,
  channel: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    channelId: forChannel.id,
    status: "loaded",
    messages: [],
    hasOlder: false,
    olderStatus: "idle",
    unsent: [],
    unsentReplies: [],
    thread: null,
    sendQueueStatus: "idle",
    queueFull: null,
    savedOnComputer: true,
    edits: [],
    deletes: [],
    editAvailability: "available",
    moderates: false,
    reactionFailures: [],
  },
});

const member = (
  userId: string,
  name: string,
  role: WorkspaceRole = "member",
  isYou = false,
): MemberEncoded => ({
  userId,
  name,
  email: `${name.split(" ")[0]!.toLowerCase()}@example.com`,
  image: null,
  role,
  accessEndsAt: null,
  joinedAt: "2026-11-01T12:00:00.000Z",
  accessEnded: false,
  isYou,
});

const people = [
  member("u-grace", "Grace Hopper"),
  member("u-linus", "Linus Torvalds"),
  member("u-alan", "Alan Turing"),
  member("u-edsger", "Edsger Dijkstra"),
  member("u-barbara", "Barbara Liskov"),
  member("u-donald", "Donald Knuth"),
];

const membersView = (
  you: WorkspaceRole,
  others: ReadonlyArray<MemberEncoded> = [],
  extra: Partial<WorkspaceMembers> = {},
): MembersViewEncoded => ({
  ...emptyMembers,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    members: [member(adaAccount.id, adaAccount.name, you, true), ...others],
    invites: you === "owner" || you === "admin" ? [] : null,
    createdInvite: null,
    emailEnabled: true,
    ...extra,
  },
});

const connectedSlack: SlackViewEncoded = {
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
    people: null,
    channels: null,
  },
  notice: null,
};

const notConnectedSlack: SlackViewEncoded = {
  ...connectedSlack,
  workspace: {
    ...connectedSlack.workspace!,
    connection: { available: true, workspace: null, account: null },
  },
};

const show = (options: {
  role: WorkspaceRole;
  general: ChannelEncoded;
  others?: ReadonlyArray<ChannelEncoded>;
  members?: MembersViewEncoded;
  slack?: SlackViewEncoded;
}) => {
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(options.role),
    channels: channelsView(options.general, options.others),
    messages: emptyGeneral(options.general),
    members: options.members ?? membersView(options.role),
    slack: options.slack ?? emptySlack,
  });
  render(<App />);
  return zeke;
};

const main = () => screen.getByRole("main");
/** The channel page's `main`, once #general is on screen (onboarding has one too). */
const channelPage = async () => {
  await screen.findByRole("heading", { level: 1, name: /general/ });
  return main();
};
const soloCard = () => screen.findByRole("region", { name: "You’re the first one here" });
const querySoloCard = () => screen.queryByRole("region", { name: "You’re the first one here" });

describe("rosterLine", () => {
  it("names two and three people, then counts the rest", () => {
    expect(rosterLine(["Priya", "Maya"], 2)).toBe("Priya and Maya are here.");
    expect(rosterLine(["Priya", "Maya", "Alex"], 3)).toBe("Priya, Maya, and Alex are here.");
    expect(rosterLine(["Priya", "Maya", "Alex", "Sam"], 4)).toBe(
      "Priya, Maya, Alex, and 1 other are here.",
    );
    expect(rosterLine(["Priya", "Maya", "Alex", "Sam", "Jo"], 5)).toBe(
      "Priya, Maya, Alex, and 2 others are here.",
    );
  });

  it("counts people it cannot name among the others, and says nothing for one person", () => {
    expect(rosterLine(["Priya"], 3)).toBe("Priya and 2 others are here.");
    expect(rosterLine(["Priya"], 1)).toBeNull();
    expect(rosterLine([], 4)).toBeNull();
  });
});

describe("#general for an owner alone in it", () => {
  const general = channel("c-general", "general");

  it("shows the first-run card with two ways forward and a quiet line about Slack", async () => {
    show({ role: "owner", general, slack: notConnectedSlack });
    const card = await soloCard();
    expect(card.textContent).toContain(
      "Bring your team into Analytical Engine or create channels for your projects.",
    );
    expect(within(card).getByRole("button", { name: "Invite teammates" })).toBeTruthy();
    expect(within(card).getByRole("button", { name: "Create a channel" })).toBeTruthy();
    expect(card.textContent).toContain(
      "Already using Slack? Bridge channels whenever you’re ready.",
    );
    expect(card.querySelector("[data-slack-color-mark]")).not.toBeNull();
    // No checklist, no progress, no nudge to write.
    expect(card.textContent).not.toMatch(/0 of 2|Say hi/);
    expect(within(card).queryByRole("checkbox")).toBeNull();
    expect(within(main()).queryByText("No messages yet.")).toBeNull();
  });

  it("opens the Invite page from Invite teammates", async () => {
    show({ role: "owner", general });
    const user = userEvent.setup();
    await user.click(within(await soloCard()).getByRole("button", { name: "Invite teammates" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Invite people" })).toBeTruthy();
  });

  it("opens Create channel from Create a channel, and creates it as the sidebar does", async () => {
    const zeke = show({ role: "owner", general });
    const user = userEvent.setup();
    await user.click(within(await soloCard()).getByRole("button", { name: "Create a channel" }));
    const dialog = await screen.findByRole("dialog", { name: "Create channel" });
    await user.type(within(dialog).getByRole("textbox", { name: "Channel name" }), "launch");
    await user.click(within(dialog).getByRole("button", { name: "Create" }));
    expect(zeke.channelCalls.filter((call) => call.name === "createChannel")).toEqual([
      { name: "createChannel", arguments: [adaAccount.id, engineId, "launch", "public"] },
    ]);
  });

  it("opens Settings › Slack from Connect Slack", async () => {
    show({ role: "owner", general, slack: notConnectedSlack });
    const user = userEvent.setup();
    await user.click(within(await soloCard()).getByRole("button", { name: "Connect Slack" }));
    expect(await screen.findByRole("main", { name: "Slack" })).toBeTruthy();
  });

  it("leaves out the Slack line once the workspace is connected, when Slack is unavailable, or before Slack loads", async () => {
    show({ role: "owner", general, slack: connectedSlack });
    const card = await soloCard();
    expect(within(card).queryByRole("button", { name: "Connect Slack" })).toBeNull();
    expect(card.textContent).not.toContain("Already using Slack?");

    cleanup();
    show({
      role: "owner",
      general,
      slack: {
        ...notConnectedSlack,
        workspace: {
          ...notConnectedSlack.workspace!,
          connection: { available: false, workspace: null, account: null },
        },
      },
    });
    const unavailableCard = await soloCard();
    expect(within(unavailableCard).queryByRole("button", { name: "Connect Slack" })).toBeNull();
    expect(unavailableCard.textContent).not.toContain("Already using Slack?");

    cleanup();
    show({ role: "owner", general, slack: emptySlack });
    const unloadedCard = await soloCard();
    expect(within(unloadedCard).queryByRole("button", { name: "Connect Slack" })).toBeNull();
  });

  it("stays closed after Dismiss, across a restart, and shows the welcome instead", async () => {
    show({ role: "owner", general });
    const user = userEvent.setup();
    await user.click(within(await soloCard()).getByRole("button", { name: "Dismiss" }));
    expect(querySoloCard()).toBeNull();
    expect(within(main()).getByRole("heading", { name: "Welcome to #general" })).toBeTruthy();
    expect(within(main()).getByText("Write the first one below.")).toBeTruthy();

    cleanup();
    show({ role: "owner", general });
    expect(
      await within(await channelPage()).findByRole("heading", { name: "Welcome to #general" }),
    ).toBeTruthy();
    expect(querySoloCard()).toBeNull();
  });

  it("keeps a dismissal to its own workspace", async () => {
    rememberDismissed("general-solo", adaAccount.id, "w-other");
    show({ role: "owner", general });
    expect(await soloCard()).toBeTruthy();
  });

  it("is for an admin too, never for a member", async () => {
    show({ role: "admin", general });
    expect(await soloCard()).toBeTruthy();

    cleanup();
    show({ role: "member", general });
    expect(
      await within(await channelPage()).findByRole("heading", { name: "Welcome to #general" }),
    ).toBeTruthy();
    expect(querySoloCard()).toBeNull();
  });

  it("stays away from a #general synced with Slack", async () => {
    show({
      role: "owner",
      general: channel("c-general", "general", {
        slack: { channelName: "general", history: null },
      }),
      slack: connectedSlack,
    });
    expect(
      await within(await channelPage()).findByRole("heading", { name: "Welcome to #general" }),
    ).toBeTruthy();
    expect(querySoloCard()).toBeNull();
  });
});

describe("#general with others in it and no messages yet", () => {
  it("retires the card for the owner before anyone writes, and names who is here", async () => {
    show({
      role: "owner",
      general: channel("c-general", "general", { memberCount: 2 }),
      members: membersView("owner", people.slice(0, 1)),
    });
    expect(
      await within(await channelPage()).findByRole("heading", { name: "Welcome to #general" }),
    ).toBeTruthy();
    expect(querySoloCard()).toBeNull();
    expect(within(main()).getByText("You and Grace are here.")).toBeTruthy();
    const avatars = main().querySelector("[data-general-avatars]");
    expect(avatars?.children).toHaveLength(2);
  });

  it("names three people, then counts the others, with five avatars and +N", async () => {
    show({
      role: "member",
      general: channel("c-general", "general", { memberCount: 3 }),
      members: membersView("member", people.slice(0, 2)),
    });
    expect(
      await within(await channelPage()).findByText("You, Grace, and Linus are here."),
    ).toBeTruthy();

    cleanup();
    show({
      role: "member",
      general: channel("c-general", "general", { memberCount: 7 }),
      members: membersView("member", people),
    });
    expect(
      await within(await channelPage()).findByText("You, Grace, Linus, and 4 others are here."),
    ).toBeTruthy();
    const avatars = main().querySelector("[data-general-avatars]");
    // Five people, then "+2" for the rest.
    expect(avatars?.children).toHaveLength(6);
    expect(avatars?.lastElementChild?.textContent).toBe("+2");
  });

  it("leaves other guests out of the names, includes a guest viewer as You, and says 1 other in the singular", async () => {
    show({
      role: "member",
      general: channel("c-general", "general", { memberCount: 4 }),
      members: membersView("member", [
        ...people.slice(0, 3),
        member("u-guest", "Gita Guest", "guest"),
      ]),
    });
    expect(
      await within(await channelPage()).findByText("You, Grace, Linus, and 1 other are here."),
    ).toBeTruthy();
    expect(main().textContent).not.toContain("Gita");

    cleanup();
    show({
      role: "guest",
      general: channel("c-general", "general", { memberCount: 2 }),
      members: membersView("guest", [member("u-grace", "Grace Hopper", "owner")]),
    });
    expect(await within(await channelPage()).findByText("You and Grace are here.")).toBeTruthy();
  });

  it("shows the welcome without names while the members list has not loaded", async () => {
    show({
      role: "owner",
      general: channel("c-general", "general", { memberCount: 3 }),
      members: emptyMembers,
    });
    expect(
      await within(await channelPage()).findByRole("heading", { name: "Welcome to #general" }),
    ).toBeTruthy();
    expect(querySoloCard()).toBeNull();
    expect(main().textContent).not.toContain("are here.");
  });
});

const copying = (percent: number, extra: Partial<SlackHistory> = {}): SlackHistory => ({
  state: "copying",
  percent,
  since: null,
  ...extra,
});

describe("#general with Slack connected", () => {
  const linkedGeneral = (history: SlackHistory | null) =>
    channel("c-general", "general", {
      memberCount: 3,
      slack: { channelName: "general", history },
    });
  const linkedDesign = channel("c-design", "design", {
    memberCount: 3,
    slack: { channelName: "design", history: null },
  });

  it("shows the history copy in the header while it runs, and drops it once done", async () => {
    const zeke = show({ role: "member", general: linkedGeneral(copying(62)) });
    const header = await screen.findByText("Copying history · 62%");
    expect(header.closest("header")).not.toBeNull();
    expect(header.closest("[data-slack-history-pill]")).not.toBeNull();

    act(() => zeke.pushChannels(channelsView(linkedGeneral({ ...copying(100), state: "done" }))));
    expect(screen.queryByText(/Copying history/)).toBeNull();
  });

  it("says the copy is paused while it waits", async () => {
    show({ role: "member", general: linkedGeneral(copying(40, { waiting: "rate-limited" })) });
    const pill = await screen.findByText("History paused · 40%");
    expect(pill.getAttribute("title")).toBe("Paused, waiting for Slack. It continues by itself.");
  });

  it("counts the linked channels in a strip under the header, singular and plural", async () => {
    show({
      role: "owner",
      general: linkedGeneral(null),
      members: membersView("owner", people.slice(0, 2)),
      slack: connectedSlack,
    });
    expect(
      await screen.findByText(
        "1 Slack channel linked · Invite teammates from Slack so they can switch over.",
      ),
    ).toBeTruthy();

    cleanup();
    show({
      role: "owner",
      general: linkedGeneral(null),
      others: [linkedDesign],
      members: membersView("owner", people.slice(0, 2)),
      slack: connectedSlack,
    });
    expect(
      await screen.findByText(
        "2 Slack channels linked · Invite teammates from Slack so they can switch over.",
      ),
    ).toBeTruthy();
  });

  it("opens Invite from Slack from the strip", async () => {
    show({
      role: "owner",
      general: linkedGeneral(null),
      members: membersView("owner", people.slice(0, 2)),
      slack: connectedSlack,
    });
    const user = userEvent.setup();
    await user.click(
      await within(await channelPage()).findByRole("button", { name: "Invite from Slack" }),
    );
    expect(await screen.findByRole("dialog", { name: "Invite from Slack" })).toBeTruthy();
  });

  it("goes to the Invite page instead while email invites are off", async () => {
    show({
      role: "owner",
      general: linkedGeneral(null),
      members: membersView("owner", people.slice(0, 2), { emailEnabled: false }),
      slack: connectedSlack,
    });
    const user = userEvent.setup();
    await user.click(
      await within(await channelPage()).findByRole("button", { name: "Invite from Slack" }),
    );
    expect(await screen.findByRole("heading", { level: 1, name: "Invite people" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "Invite from Slack" })).toBeNull();
  });

  it("stays closed after Dismiss, across a restart", async () => {
    const options = {
      role: "owner" as const,
      general: linkedGeneral(null),
      members: membersView("owner", people.slice(0, 2)),
      slack: connectedSlack,
    };
    show(options);
    const user = userEvent.setup();
    const strip = await screen.findByText(/Slack channel linked/);
    await user.click(within(strip.parentElement!).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText(/Slack channel linked/)).toBeNull();

    cleanup();
    show(options);
    expect(
      await within(await channelPage()).findByText("You, Grace, and Linus are here."),
    ).toBeTruthy();
    expect(screen.queryByText(/Slack channel linked/)).toBeNull();
  });

  it("shows no strip to someone who may not invite, nor without Slack connected", async () => {
    show({
      role: "member",
      general: linkedGeneral(null),
      members: membersView("member", people.slice(0, 2)),
      slack: connectedSlack,
    });
    expect(
      await within(await channelPage()).findByText("You, Grace, and Linus are here."),
    ).toBeTruthy();
    expect(screen.queryByText(/Slack channel linked/)).toBeNull();

    cleanup();
    show({
      role: "owner",
      general: linkedGeneral(null),
      members: membersView("owner", people.slice(0, 2)),
      slack: notConnectedSlack,
    });
    expect(
      await within(await channelPage()).findByText("You, Grace, and Linus are here."),
    ).toBeTruthy();
    expect(screen.queryByText(/Slack channel linked/)).toBeNull();
  });
});
