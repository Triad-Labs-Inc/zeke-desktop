// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  ChannelsViewEncoded,
  MembersViewEncoded,
  SlackViewEncoded,
  WorkspaceRole,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  adaAccount,
  chooseChannelAction,
  emptyChannels,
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
const engineId = "w-engine";

/** The Analytical Engine selected, with the person in it as `role`. */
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
type PersonEncoded = NonNullable<WorkspaceChannels["people"]>["people"][number];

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
  memberCount: 3,
  conversation: null,
  ...extra,
});

const general = channel("c-general", "general");
const design = channel("c-design", "design", { isCreator: true });
const plans = channel("c-plans", "plans", { visibility: "private", memberCount: 1 });

/** The channels view for the Analytical Engine, with `selected` on screen. */
const channelsView = (
  selected: ChannelEncoded | null = general,
  extra: Partial<WorkspaceChannels> = {},
  notice: string | null = null,
): ChannelsViewEncoded => ({
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    channels: [general, design, plans],
    selectedChannelId: selected?.id ?? null,
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: null,
    ...extra,
  },
  notice,
});

const person = (
  userId: string,
  name: string,
  role: WorkspaceRole,
  isYou = false,
): PersonEncoded => ({
  userId,
  name,
  email: `${userId}@test.invalid`,
  image: null,
  role,
  isYou,
});

const member = (userId: string, name: string, role: WorkspaceRole, accessEnded = false) => ({
  ...person(userId, name, role),
  accessEndsAt: accessEnded ? "2026-01-01T12:00:00.000Z" : null,
  joinedAt: "2026-11-01T12:00:00.000Z",
  accessEnded,
});

/** Everyone in the workspace, as the members view lists them. */
const membersView: MembersViewEncoded = {
  ...emptyMembers,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    members: [
      member(adaAccount.id, "Ada Lovelace", "owner"),
      member("u-grace", "Grace Hopper", "member"),
      member("u-alan", "Alan Turing", "guest"),
      member("u-old", "Old Guest", "guest", true),
      member("u-mary", "Mary Somerville", "admin"),
    ],
    invites: null,
    createdInvite: null,
  },
};

const sidebar = () => screen.getByRole("complementary", { name: "Workspace" });
// The shell mounts once the main process has answered with the accounts.
const findSidebar = () => screen.findByRole("complementary", { name: "Workspace" });
const channelList = () => within(sidebar()).getByRole("list", { name: "Channels" });

describe("The sidebar's channels", () => {
  it("lists the channels the person is in, marks private ones, and the one on screen", async () => {
    stubZeke({ view: oneAccount, workspaces: workspacesAs("member"), channels: channelsView() });
    render(<App />);
    const list = await waitFor(channelList);
    const buttons = within(list).getAllByRole("button");
    expect(buttons.map((button) => button.textContent)).toEqual([
      "#general",
      "#design",
      "plans, private",
    ]);
    expect(within(list).getByRole("button", { name: "plans, private" })).toBeTruthy();
    expect(within(list).getByRole("button", { name: "general" }).getAttribute("aria-current")).toBe(
      "page",
    );
    expect(
      within(list).getByRole("button", { name: "design" }).getAttribute("aria-current"),
    ).toBeNull();
  });

  it("shows a channel when it is picked, and asks the main process to remember it", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      answerChannels: { selectChannel: channelsView(design) },
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await within(await findSidebar()).findByRole("button", { name: "Members" }));
    await user.click(within(channelList()).getByRole("button", { name: "design" }));
    expect(zeke.channelCalls).toEqual([
      // The Members page loads the people the person may message.
      { name: "loadConversationCandidates", arguments: [adaAccount.id, engineId] },
      { name: "selectChannel", arguments: [adaAccount.id, engineId, design.id] },
    ]);
    expect(await screen.findByRole("heading", { level: 1, name: "design" })).toBeTruthy();
    // No messages view about #design has come yet.
    expect(screen.getByText("Loading the messages…")).toBeTruthy();
    expect(
      within(channelList()).getByRole("button", { name: "design" }).getAttribute("aria-current"),
    ).toBe("page");
  });

  it("says it is loading, and keeps the list with Try again when a load failed", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(null, { status: "loading", channels: [] }),
      answerChannels: { refreshChannels: channelsView() },
    });
    const user = userEvent.setup();
    render(<App />);
    expect(await within(await findSidebar()).findByText("Loading channels…")).toBeTruthy();
    act(() => zeke.pushChannels(channelsView(general, { status: "unreachable" })));
    expect(within(channelList()).getAllByRole("button")).toHaveLength(3);
    expect(within(sidebar()).getByText("Zeke could not load the channels.")).toBeTruthy();
    await user.click(within(sidebar()).getByRole("button", { name: "Try again" }));
    expect(zeke.channelCalls).toEqual([{ name: "refreshChannels", arguments: [] }]);
    await waitFor(() =>
      expect(within(sidebar()).queryByText("Zeke could not load the channels.")).toBeNull(),
    );
  });

  it("loads the list again when the window gets focus", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
    });
    render(<App />);
    await waitFor(channelList);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(zeke.channelCalls).toEqual([{ name: "refreshChannels", arguments: [] }]);
  });

  it("never shows another workspace's channels while the view catches up", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: {
        ...channelsView(),
        workspace: { ...channelsView().workspace!, workspaceId: "w-other" },
      },
    });
    render(<App />);
    expect(await within(await findSidebar()).findByText("Loading channels…")).toBeTruthy();
    expect(within(sidebar()).queryByRole("button", { name: "design" })).toBeNull();
  });
});

describe("The channel page", () => {
  it("tells a guest in no channel that nobody added them yet, with no Create or Browse", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("guest"),
      channels: channelsView(null, { channels: [] }),
    });
    render(<App />);
    expect(await screen.findByText("You have not been added to any channel yet.")).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1, name: "Analytical Engine" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Create channel" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Browse channels/ })).toBeNull();
  });

  it("offers Browse to anyone else in no channel", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(null, { channels: [] }),
    });
    render(<App />);
    expect(await screen.findByText("You are not in any channel yet.")).toBeTruthy();
    expect(
      within(screen.getByRole("main")).getByRole("button", { name: "Browse channels" }),
    ).toBeTruthy();
  });

  it("shows the channels notice above the page", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(general, {}, "You are no longer in #plans, or it no longer exists."),
    });
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "general" });
    expect(within(screen.getByRole("main")).getByRole("alert").textContent).toBe(
      "You are no longer in #plans, or it no longer exists.",
    );
  });

  it("leaves after the confirmation, and gives focus back to the menu's button, which stays", async () => {
    const left = channelsView(general, { channels: [general, plans] });
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(design),
      answerChannels: { leaveChannel: left },
    });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "design" });
    const main = screen.getByRole("main");
    await chooseChannelAction(user, "Leave channel");
    const confirm = await screen.findByRole("alertdialog", { name: "Leave #design?" });
    expect(confirm.textContent).toContain("You can join it again from Browse channels.");
    await user.click(within(confirm).getByRole("button", { name: "Leave" }));
    expect(zeke.channelCalls).toEqual([
      { name: "leaveChannel", arguments: [adaAccount.id, engineId, design.id] },
    ]);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await screen.findByRole("heading", { level: 1, name: "general" });
    // In "general", which nobody renames or leaves, the menu keeps only
    // the person's notification setting, so its button is still there.
    const actions = within(main).getByRole("button", { name: "Channel actions" });
    expect(document.activeElement).toBe(actions);
    await user.click(actions);
    const menu = await screen.findByRole("menu");
    expect(within(menu).queryAllByRole("menuitem")).toEqual([]);
    expect(within(menu).getAllByRole("menuitemradio").length).toBe(4);
  });

  it("warns that leaving a private channel needs someone to add you back", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(plans),
    });
    const user = userEvent.setup();
    render(<App />);
    await chooseChannelAction(user, "Leave channel");
    const confirm = await screen.findByRole("alertdialog", { name: "Leave #plans?" });
    expect(confirm.textContent).toContain("You will need someone in it to add you back.");
    await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
  });

  it("renames a channel with a name it shapes as people type", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(design),
    });
    const user = userEvent.setup();
    render(<App />);
    await chooseChannelAction(user, "Rename");
    const dialog = await screen.findByRole("dialog", { name: "Rename channel" });
    const field = within(dialog).getByRole("textbox", { name: "Channel name" });
    expect(field instanceof HTMLInputElement && field.value).toBe("design");
    await user.clear(field);
    await user.type(field, "Art Room");
    expect(field instanceof HTMLInputElement && field.value).toBe("art-room");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(zeke.channelCalls).toEqual([
      { name: "renameChannel", arguments: [adaAccount.id, engineId, design.id, "art-room"] },
    ]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});

describe("The channel actions menu", () => {
  it("works from the keyboard, and gives focus back to its button", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(design),
    });
    const user = userEvent.setup();
    render(<App />);
    const people = await screen.findByRole("button", { name: "3 people" });
    const actions = screen.getByRole("button", { name: "Channel actions" });
    people.focus();
    await user.tab();
    expect(document.activeElement).toBe(actions);

    // Escape closes the menu and puts focus back on its button.
    await user.keyboard("{Enter}");
    await screen.findByRole("menu");
    expect(document.activeElement?.textContent).toBe("My usual setting");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(actions);

    // The arrows move between the items, past the notification choices
    // and the line under them, and Enter chooses one.
    await user.keyboard("{ArrowDown}");
    await screen.findByRole("menu");
    await user.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}{ArrowDown}");
    expect(document.activeElement?.textContent).toBe("Rename");
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement?.textContent).toBe("Leave channel");
    await user.keyboard("{ArrowUp}");
    await user.keyboard("{Enter}");
    const dialog = await screen.findByRole("dialog", { name: "Rename channel" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(dialog.contains(document.activeElement)).toBe(true);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(actions);
  });

  it("gives focus back to its button after Leave's confirmation is cancelled", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(design),
    });
    const user = userEvent.setup();
    render(<App />);
    await chooseChannelAction(user, "Leave channel");
    const confirm = await screen.findByRole("alertdialog", { name: "Leave #design?" });
    await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Channel actions" }));
  });

  it("offers only what the person may do, and only notifications when they may do neither", async () => {
    const user = userEvent.setup();
    // A member may leave a channel someone else created, but not rename it.
    const theirs = channel("c-theirs", "theirs");
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(theirs, { channels: [general, theirs] }),
    });
    const rendered = render(<App />);
    await user.click(await screen.findByRole("button", { name: "Channel actions" }));
    const menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["Leave channel"]);
    rendered.unmount();

    // Nobody renames or leaves "general": only the notification setting is left.
    stubZeke({ view: oneAccount, workspaces: workspacesAs("member"), channels: channelsView() });
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "general" });
    await user.click(await screen.findByRole("button", { name: "Channel actions" }));
    const generalMenu = await screen.findByRole("menu");
    expect(within(generalMenu).queryAllByRole("menuitem")).toEqual([]);
  });
});

/** The Analytical Engine connected to Slack, or not. */
const slackView = (connected: boolean): SlackViewEncoded => ({
  _tag: "SlackView",
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    connection: {
      available: true,
      workspace: connected
        ? {
            teamName: "Example Team",
            status: "connected",
            connectedByName: "Grace",
            connectedAt: "2026-11-20T10:00:00.000Z",
            disconnectedBy: null,
          }
        : null,
      account: null,
    },
    connecting: "idle",
    canRetryFinish: false,
    connectingPurpose: "own",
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
});

/** Opens the Create channel dialog from the sidebar. */
const openCreate = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(
    await within(await findSidebar()).findByRole("button", { name: "Create channel" }),
  );
  return screen.findByRole("dialog", { name: "Create channel" });
};

/** Opens Create channel as `role`, in a workspace connected to Slack or not. */
const createDialogFor = async (role: WorkspaceRole, connected: boolean) => {
  stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(role),
    channels: channelsView(),
    slack: slackView(connected),
  });
  const user = userEvent.setup();
  render(<App />);
  return openCreate(user);
};

describe("Create channel", () => {
  it("shapes the name as people type, and creates a private channel", async () => {
    const created = channel("c-ideas", "big-ideas", { visibility: "private", isCreator: true });
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      answerChannels: {
        createChannel: channelsView(created, { channels: [general, created, design, plans] }),
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await within(await findSidebar()).findByRole("button", { name: "Members" }));
    const dialog = await openCreate(user);
    const field = within(dialog).getByRole("textbox", { name: "Channel name" });
    await user.type(field, "Big Ideas");
    expect(field instanceof HTMLInputElement && field.value).toBe("big-ideas");
    expect(dialog.textContent).toContain("Lowercase letters, numbers, hyphens and underscores.");
    expect(dialog.textContent).toContain("This cannot be changed later.");
    const choices = within(dialog).getByRole("radiogroup", { name: "Who can find it" });
    expect(
      within(choices)
        .getByRole("radio", { name: /Public/ })
        .getAttribute("aria-checked"),
    ).toBe("true");
    await user.click(within(choices).getByRole("radio", { name: /Private/ }));
    await user.click(within(dialog).getByRole("button", { name: "Create" }));
    expect(zeke.channelCalls).toEqual([
      { name: "loadConversationCandidates", arguments: [adaAccount.id, engineId] },
      { name: "createChannel", arguments: [adaAccount.id, engineId, "big-ideas", "private"] },
    ]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // The new channel is shown, even from the members page.
    expect(screen.getByRole("heading", { level: 1, name: "big-ideas, private" })).toBeTruthy();
  });

  it("says what is wrong with a name before sending it", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
    });
    const user = userEvent.setup();
    render(<App />);
    const dialog = await openCreate(user);
    await user.type(within(dialog).getByRole("textbox", { name: "Channel name" }), "-ideas!");
    await user.click(within(dialog).getByRole("button", { name: "Create" }));
    expect(within(dialog).getByRole("alert").textContent).toBe(
      "A channel name needs 1 to 80 lowercase letters, numbers, hyphens or underscores, and starts with a letter or number.",
    );
    expect(zeke.channelCalls).toEqual([]);
  });

  it("stays open with what was typed when the name is taken", async () => {
    const taken = "Another channel in this workspace already has this name.";
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      answerChannels: { createChannel: channelsView(general, {}, taken) },
    });
    const user = userEvent.setup();
    render(<App />);
    const dialog = await openCreate(user);
    const field = within(dialog).getByRole("textbox", { name: "Channel name" });
    await user.type(field, "plans");
    await user.click(within(dialog).getByRole("button", { name: "Create" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe(taken);
    expect(screen.getByRole("dialog", { name: "Create channel" })).toBeTruthy();
    expect(field instanceof HTMLInputElement && field.value).toBe("plans");
  });

  describe("in a workspace connected to Slack", () => {
    it("says the channel stays in Zeke, and where an admin links it", async () => {
      const dialog = await createDialogFor("admin", true);
      expect(dialog.textContent).toContain(
        "This channel is only in Zeke. To sync it with a Slack channel, link it in Settings › Slack.",
      );
    });

    it("tells a member that an owner or admin can sync it", async () => {
      const dialog = await createDialogFor("member", true);
      expect(dialog.textContent).toContain(
        "This channel is only in Zeke. An owner or admin can sync it with a Slack channel.",
      );
      expect(dialog.textContent).not.toContain("Settings › Slack");
    });

    it("says nothing of Slack when the workspace is not connected", async () => {
      const dialog = await createDialogFor("owner", false);
      expect(dialog.textContent).not.toContain("Slack");
    });
  });
});

describe("Browse channels", () => {
  const lounge = channel("c-lounge", "lounge", { isInChannel: false, memberCount: 1 });
  const browsing = channelsView(general, {
    browse: { status: "loaded", channels: [design, general, lounge] },
  });

  it("loads the public channels, and joins one, which is then shown", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      answerChannels: {
        browseChannels: browsing,
        joinChannel: channelsView(
          { ...lounge, isInChannel: true, memberCount: 2 },
          { channels: [general, design, { ...lounge, isInChannel: true }, plans] },
        ),
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(
      await within(await findSidebar()).findByRole("button", { name: "Browse channels" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Browse channels" });
    expect(zeke.channelCalls).toEqual([
      { name: "browseChannels", arguments: [adaAccount.id, engineId] },
    ]);
    const list = await within(dialog).findByRole("list", { name: "Public channels" });
    expect(within(list).getByRole("button", { name: "Open #design" })).toBeTruthy();
    expect(within(list).getByRole("button", { name: "Open #general" })).toBeTruthy();
    expect(list.textContent).toContain("1 person");
    await user.click(within(list).getByRole("button", { name: "Join #lounge" }));
    expect(zeke.channelCalls.at(-1)).toEqual({
      name: "joinChannel",
      arguments: [adaAccount.id, engineId, lounge.id],
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("heading", { level: 1, name: "lounge" })).toBeTruthy();
  });

  it("opens a channel the person is in", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: browsing,
      answerChannels: {
        selectChannel: {
          ...browsing,
          workspace: { ...browsing.workspace!, selectedChannelId: design.id },
        },
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(
      await within(await findSidebar()).findByRole("button", { name: "Browse channels" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Browse channels" });
    await user.click(await within(dialog).findByRole("button", { name: "Open #design" }));
    expect(zeke.channelCalls.at(-1)).toEqual({
      name: "selectChannel",
      arguments: [adaAccount.id, engineId, design.id],
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("heading", { level: 1, name: "design" })).toBeTruthy();
  });

  it("says it is loading, and when there is nothing to browse", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(
      await within(await findSidebar()).findByRole("button", { name: "Browse channels" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Browse channels" });
    expect(within(dialog).getByRole("status").textContent).toBe("Loading the channels…");
    act(() =>
      zeke.pushChannels(channelsView(general, { browse: { status: "loaded", channels: [] } })),
    );
    expect(within(dialog).getByText("There are no public channels yet.")).toBeTruthy();
  });
});

describe("A channel's people", () => {
  const people = [
    person(adaAccount.id, "Ada Lovelace", "owner", true),
    person("u-grace", "Grace Hopper", "member"),
    person("u-alan", "Alan Turing", "guest"),
  ];
  const withPeople = (selected: ChannelEncoded) =>
    channelsView(selected, { people: { channelId: selected.id, status: "loaded", people } });

  it("loads the people quietly when the channel opens, and shows them on the header button", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(design),
      members: membersView,
    });
    const user = userEvent.setup();
    render(<App />);
    const button = await screen.findByRole("button", { name: "3 people" });
    await waitFor(() =>
      expect(zeke.quietPeopleLoads).toEqual([
        { accountId: adaAccount.id, workspaceId: engineId, channelId: design.id },
      ]),
    );
    // Until the people are there, the count stands alone beside an icon.
    expect(button.textContent).toBe("3");
    // The main process sends the view once they arrive.
    act(() => zeke.pushChannels(withPeople(design)));
    // Each person's initial, then the count; the button is still named by the count.
    expect(button.textContent).toBe("AGA3");
    expect(screen.getByRole("button", { name: "3 people" })).toBe(button);
    await user.click(button);
    expect(await screen.findByRole("dialog", { name: "People in #design" })).toBeTruthy();
  });

  it("shows nothing when the quiet load of the people fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(design),
      quietPeopleLoad: "fail",
    });
    render(<App />);
    const button = await screen.findByRole("button", { name: "3 people" });
    await waitFor(() => expect(error).toHaveBeenCalled());
    expect(zeke.quietPeopleLoads).toHaveLength(1);
    expect(within(screen.getByRole("main")).queryByRole("alert")).toBeNull();
    expect(button.textContent).toBe("3");
  });

  it("ignores people loaded for another channel", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(design, {
        people: { channelId: plans.id, status: "loaded", people },
      }),
    });
    render(<App />);
    expect((await screen.findByRole("button", { name: "3 people" })).textContent).toBe("3");
  });

  it("loads the people and the workspace's members when it opens", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      channels: channelsView(design),
      members: membersView,
      answerChannels: { loadChannelPeople: withPeople(design) },
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "3 people" }));
    const dialog = await screen.findByRole("dialog", { name: "People in #design" });
    expect(zeke.channelCalls).toEqual([
      { name: "loadChannelPeople", arguments: [adaAccount.id, engineId, design.id] },
      // For "Message" beside each person, when the window has none yet.
      { name: "loadConversationCandidates", arguments: [adaAccount.id, engineId] },
    ]);
    expect(zeke.memberCalls).toEqual([{ name: "refreshMembers", arguments: [] }]);
    const list = await within(dialog).findByRole("list", { name: "People in this channel" });
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((row) => row.textContent),
    ).toEqual([
      expect.stringContaining("Ada Lovelace"),
      expect.stringContaining("Grace Hopper"),
      expect.stringContaining("Alan Turing"),
    ]);
    expect(list.textContent).toContain("Guest");
  });

  it("adds someone who is not in the channel; an owner is offered guests, never expired ones", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      channels: withPeople(design),
      members: {
        ...membersView,
        workspace: {
          ...membersView.workspace!,
          members: [
            ...membersView.workspace!.members,
            member("u-linus", "Linus Torvalds", "guest"),
          ],
        },
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "3 people" }));
    const dialog = await screen.findByRole("dialog", { name: "People in #design" });
    await user.click(within(dialog).getByRole("combobox", { name: "Person to add" }));
    const options = (await screen.findAllByRole("option")).map((option) => option.textContent);
    expect(options).toEqual(["Mary Somerville · Admin", "Linus Torvalds · Guest"]);
    await user.click(screen.getByRole("option", { name: "Linus Torvalds · Guest" }));
    await user.click(within(dialog).getByRole("button", { name: "Add" }));
    expect(zeke.channelCalls.at(-1)).toEqual({
      name: "addToChannel",
      arguments: [adaAccount.id, engineId, design.id, "u-linus"],
    });
  });

  it("loads the workspace's members again when an add is refused", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      channels: withPeople(design),
      members: membersView,
      answerChannels: {
        addToChannel: channelsView(
          design,
          { people: { channelId: design.id, status: "loaded", people } },
          "That person is no longer in this workspace, or not in this channel.",
        ),
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "3 people" }));
    const dialog = await screen.findByRole("dialog", { name: "People in #design" });
    await user.click(within(dialog).getByRole("combobox", { name: "Person to add" }));
    await user.click(await screen.findByRole("option", { name: "Mary Somerville · Admin" }));
    await user.click(within(dialog).getByRole("button", { name: "Add" }));
    // Once when the dialog opened, and again after the refusal.
    await waitFor(() =>
      expect(zeke.memberCalls).toEqual([
        { name: "refreshMembers", arguments: [] },
        { name: "refreshMembers", arguments: [] },
      ]),
    );
  });

  it("offers a member no guests to add", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: withPeople(design),
      members: {
        ...membersView,
        workspace: {
          ...membersView.workspace!,
          members: [
            ...membersView.workspace!.members,
            member("u-linus", "Linus Torvalds", "guest"),
          ],
        },
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "3 people" }));
    const dialog = await screen.findByRole("dialog", { name: "People in #design" });
    await user.click(within(dialog).getByRole("combobox", { name: "Person to add" }));
    const options = (await screen.findAllByRole("option")).map((option) => option.textContent);
    expect(options).toEqual(["Mary Somerville · Admin"]);
    await user.keyboard("{Escape}");
  });

  it("still shows the people when the workspace's members cannot load", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      channels: withPeople(design),
      members: {
        ...membersView,
        workspace: { ...membersView.workspace!, status: "unreachable", members: [] },
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "3 people" }));
    const dialog = await screen.findByRole("dialog", { name: "People in #design" });
    expect(within(dialog).getByRole("list", { name: "People in this channel" })).toBeTruthy();
    expect(dialog.textContent).toContain(
      "Zeke could not load the people in this workspace, so you cannot add anyone right now.",
    );
  });

  it("removes someone only after the confirmation, and Cancel sends nothing", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      channels: withPeople(design),
      members: membersView,
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "3 people" }));
    const dialog = await screen.findByRole("dialog", { name: "People in #design" });
    const remove = within(dialog).getByRole("button", { name: "Remove Grace Hopper from #design" });
    expect(within(dialog).queryByRole("button", { name: /Remove Ada Lovelace/ })).toBeNull();
    await user.click(remove);
    let confirm = await screen.findByRole("alertdialog", {
      name: "Remove Grace Hopper from #design?",
    });
    await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(zeke.channelCalls.map((call) => call.name)).toEqual([
      "loadChannelPeople",
      "loadConversationCandidates",
    ]);

    await user.click(remove);
    confirm = await screen.findByRole("alertdialog", { name: "Remove Grace Hopper from #design?" });
    await user.click(within(confirm).getByRole("button", { name: "Remove" }));
    expect(zeke.channelCalls.at(-1)).toEqual({
      name: "removeFromChannel",
      arguments: [adaAccount.id, engineId, design.id, "u-grace"],
    });
  });
});

/** The names of the buttons in `container`. */
const names = (container: HTMLElement) =>
  within(container)
    .queryAllByRole("button")
    .map((button) => button.getAttribute("aria-label") ?? button.textContent);

/**
 * The header's buttons, and the items of its "Channel actions" menu when
 * it has one, which this opens and closes again.
 */
const headerActions = async (user: ReturnType<typeof userEvent.setup>, main: HTMLElement) => {
  const buttons = names(within(main).getByRole("banner"));
  if (!buttons.includes("Channel actions")) {
    return buttons;
  }
  await user.click(within(main).getByRole("button", { name: "Channel actions" }));
  const menu = await screen.findByRole("menu");
  const items = within(menu)
    .queryAllByRole("menuitem")
    .map((item) => item.textContent);
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  return [...buttons, ...items];
};

/**
 * The buttons the person sees for `selected`, as `role`: in the sidebar's
 * heading, the channel header, and the people dialog.
 */
const buttonsAs = async (role: WorkspaceRole, selected: ChannelEncoded) => {
  const people = [
    person(adaAccount.id, "Ada Lovelace", role, true),
    person("u-grace", "Grace Hopper", "member"),
    person("u-alan", "Alan Turing", "guest"),
  ];
  stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(role),
    channels: channelsView(selected, {
      channels: [general, selected],
      people: { channelId: selected.id, status: "loaded", people },
    }),
    members: membersView,
  });
  const user = userEvent.setup();
  const rendered = render(<App />);
  await screen.findByRole("heading", { level: 1, name: selected.name });
  await waitFor(channelList);
  const main = screen.getByRole("main");
  const inHeading = names(within(sidebar()).getByRole("region", { name: "Channels" }));
  const inHeader = await headerActions(user, main);
  await user.click(within(main).getByRole("button", { name: "3 people" }));
  const dialog = await screen.findByRole("dialog", { name: `People in #${selected.name}` });
  const inPeople = names(dialog);
  rendered.unmount();
  return {
    create: inHeading.includes("Create channel"),
    browse: inHeading.includes("Browse channels"),
    rename: inHeader.includes("Rename"),
    leave: inHeader.includes("Leave channel"),
    removeGrace: inPeople.includes("Remove Grace Hopper from #" + selected.name),
    removeAlan: inPeople.includes("Remove Alan Turing from #" + selected.name),
    add: within(dialog).queryByRole("heading", { name: "Add people" }) !== null,
  };
};

describe("Which buttons show", () => {
  const theirs = channel("c-theirs", "theirs");
  const mine = channel("c-mine", "mine", { isCreator: true });

  it.each([
    // role, channel, create, browse, rename, leave, remove Grace (member), remove Alan (guest), add
    ["owner", general, true, true, false, false, false, true, true],
    ["owner", theirs, true, true, true, true, true, true, true],
    ["admin", general, true, true, false, false, false, true, true],
    ["admin", theirs, true, true, true, true, true, true, true],
    ["member", general, true, true, false, false, false, false, true],
    ["member", theirs, true, true, false, true, false, false, true],
    ["member", mine, true, true, true, true, true, true, true],
    ["guest", general, false, false, false, false, false, false, false],
    ["guest", theirs, false, false, false, true, false, false, false],
  ] as const)(
    "as %s in #%s",
    async (role, selected, create, browse, rename, leave, removeGrace, removeAlan, add) => {
      expect(await buttonsAs(role, selected)).toEqual({
        create,
        browse,
        rename,
        leave,
        removeGrace,
        removeAlan,
        add,
      });
    },
  );
});
