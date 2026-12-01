// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  ChannelsViewEncoded,
  SlackViewEncoded,
  WorkspaceRole,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  adaAccount,
  emptyChannels,
  emptyView,
  emptyWorkspaces,
  installDialogShims,
  stubZeke,
} from "./fakeZeke.tsx";

/**
 * Settings › Slack › Channels in the window, and a linked channel's Slack
 * mark in the sidebar and its header: the table and its statuses, the
 * link dialog (a new channel, an existing one, private ones only for a
 * private Slack channel, how many people will read it), "Stop syncing",
 * and what a member sees. Checked through what a screen reader gets.
 */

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

type WorkspaceChannels = NonNullable<ChannelsViewEncoded["workspace"]>;
type ChannelEncoded = WorkspaceChannels["channels"][number];
type SlackWorkspace = NonNullable<SlackViewEncoded["workspace"]>;
type SlackChannelEncoded = NonNullable<SlackWorkspace["channels"]>["channels"][number];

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

const general = channel("00000000-0000-4000-8000-0000000000c1", "general", {
  memberCount: 12,
  slack: { channelName: "general" },
});
const launch = channel("00000000-0000-4000-8000-0000000000c2", "launch", { memberCount: 7 });
const leads = channel("00000000-0000-4000-8000-0000000000c3", "leads", {
  visibility: "private",
  memberCount: 4,
});

const channelsView = (
  channels: ReadonlyArray<ChannelEncoded> = [general, launch, leads],
): ChannelsViewEncoded => ({
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    channels,
    selectedChannelId: general.id,
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: null,
  },
});

const slackChannel = (
  id: string,
  name: string,
  extra: Partial<SlackChannelEncoded> = {},
): SlackChannelEncoded => ({
  id,
  name,
  isPrivate: false,
  isShared: false,
  isArchived: false,
  memberCount: 3,
  link: null,
  unlinkedReason: null,
  ...extra,
});

const slackRows: ReadonlyArray<SlackChannelEncoded> = [
  slackChannel("s1", "general", {
    link: {
      id: "l1",
      channel: { id: general.id, name: "general", visibility: "public" },
      attention: null,
    },
  }),
  slackChannel("s2", "hiring", {
    isPrivate: true,
    link: {
      id: "l2",
      channel: { id: leads.id, name: "leads", visibility: "private" },
      attention: "no-member",
    },
  }),
  slackChannel("s3", "design"),
  slackChannel("s4", "northwind", { isShared: true }),
  slackChannel("s5", "secret", { isPrivate: true }),
  slackChannel("s6", "board", {
    isPrivate: true,
    link: { id: "l6", channel: null, attention: null },
  }),
];

const slackView = (channels: SlackWorkspace["channels"] = null): SlackViewEncoded => ({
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
        connectedByName: "Ada",
        connectedAt: "2026-12-02T10:00:00.000Z",
        disconnectedBy: null,
      },
      account: {
        status: "connected",
        revokedReason: null,
        connectedAt: "2026-12-02T10:00:00.000Z",
      },
      people: { readAt: "2026-12-02T10:05:00.000Z", count: 2, ownPersonFound: true },
      channels: { count: slackRows.length },
    },
    connecting: "idle",
    canRetryFinish: false,
    connectingPurpose: "workspace",
    disconnecting: false,
    disconnectingAccount: false,
    refreshing: false,
    refreshFailure: null,
    disconnectAccountFailure: null,
    people: null,
    channels,
  },
  notice: null,
});

const loadedTab = (
  linking: ReadonlyArray<string> = [],
): NonNullable<SlackWorkspace["channels"]> => ({
  query: "",
  status: "loaded",
  channels: slackRows,
  hasMore: false,
  loadingMore: false,
  linking,
  refused: false,
  linkFailures: [],
});

/** Opens Settings from the account menu, then its Slack section; resolves to the page. */
async function openSlack(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Account menu" }));
  await user.click(await screen.findByRole("button", { name: /^Settings/ }));
  const sections = await screen.findByRole("navigation", { name: "Settings sections" });
  const group = within(sections).getByRole("list", { name: "Analytical Engine" });
  await user.click(within(group).getByRole("button", { name: "Slack" }));
  return screen.findByRole("main", { name: "Slack" });
}

const rowNamed = (table: HTMLElement, name: string) => {
  const row = within(table)
    .getAllByRole("row")
    .find((candidate) => within(candidate).queryByRole("switch", { name: `Link # ${name}` }));
  if (row === undefined) throw new Error(`No row ${name}`);
  return row;
};

describe("Settings › Slack › Channels", () => {
  it("is the first tab, asks for the first page, and shows each link and its status", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      channels: channelsView(),
      slack: slackView(),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    const tab = within(page).getByRole("tab", { name: /^Channels/ });
    expect(tab.getAttribute("aria-selected")).toBe("true");
    expect(tab.textContent).toContain("6");
    expect(within(within(page).getByRole("tabpanel")).getByRole("status").textContent).toContain(
      "Loading channels…",
    );
    await waitFor(() =>
      expect(zeke.slackCalls).toContainEqual({
        name: "searchSlackChannels",
        arguments: [adaAccount.id, engineId, ""],
      }),
    );
    act(() => zeke.pushSlack(slackView(loadedTab())));
    const table = await within(page).findByRole("table");
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((cell) => cell.textContent),
    ).toEqual(["Slack channel", "In Zeke", "Status", "Link"]);
    expect(rowNamed(table, "general").textContent).toBe("#general#generalLinked");
    expect(rowNamed(table, "hiring").textContent).toContain(
      "Needs attentionNobody who connected their Slack is in it. Ask someone who has connected to join it in Slack.",
    );
    expect(rowNamed(table, "design").textContent).toContain("Not in ZekeNot linked");
    expect(rowNamed(table, "northwind").textContent).toContain("Shared with another company");
    const shared = within(rowNamed(table, "northwind")).getByText("Shared with another company");
    expect(shared.getAttribute("data-variant")).toBe("tag");
    // A private Zeke channel the person is not in is not named, nor said to be private.
    const board = within(rowNamed(table, "board")).getAllByRole("cell");
    expect(board[1]?.textContent).toBe("Linked");
    expect(rowNamed(table, "board").textContent).not.toContain("A private channel");
    const switches = within(table).getAllByRole("switch");
    expect(switches.map((entry) => entry.getAttribute("aria-checked"))).toEqual([
      "true",
      "true",
      "false",
      "false",
      "false",
      "true",
    ]);
    expect(page.textContent).not.toContain("Linked channels are managed by admins.");
  });

  it("links to a new channel, or to an existing one with how many people will read it", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      channels: channelsView(),
      slack: slackView(loadedTab()),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    const table = await within(page).findByRole("table");
    await user.click(within(rowNamed(table, "design")).getByRole("switch"));
    const dialog = await screen.findByRole("dialog", { name: "Link # design" });
    expect(dialog.textContent).toContain("Where should it appear in Zeke?");
    expect(dialog.textContent).toContain(
      "New messages go both ways straight away. The last 180 days are copied in the background.",
    );
    const fresh = within(dialog).getByRole("radio", { name: "A new channel, # design" });
    expect(fresh.getAttribute("aria-checked")).toBe("true");
    await user.click(within(dialog).getByRole("button", { name: "Link channel" }));
    await waitFor(() =>
      expect(zeke.slackCalls).toContainEqual({
        name: "linkSlackChannel",
        arguments: [adaAccount.id, engineId, "s3", { kind: "new" }],
      }),
    );
    expect(screen.queryByRole("dialog", { name: "Link # design" })).toBeNull();

    // An existing channel: the linked one is never offered.
    await user.click(within(rowNamed(table, "northwind")).getByRole("switch"));
    const second = await screen.findByRole("dialog", { name: "Link # northwind" });
    await user.click(within(second).getByRole("combobox", { name: "Channel to link" }));
    const listbox = await screen.findByRole("listbox");
    expect(
      within(listbox)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["# launch", "# leads"]);
    await user.click(within(listbox).getByRole("option", { name: "# launch" }));
    expect(
      within(second)
        .getByRole("radio", { name: "A channel that already exists" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(second.textContent).toContain("Everyone in # launch can read what is copied: 7 people.");
    await user.click(within(second).getByRole("button", { name: "Link channel" }));
    await waitFor(() =>
      expect(zeke.slackCalls).toContainEqual({
        name: "linkSlackChannel",
        arguments: [adaAccount.id, engineId, "s4", { kind: "existing", channelId: launch.id }],
      }),
    );
  });

  it("offers only private channels for a private Slack channel", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      channels: channelsView(),
      slack: slackView(loadedTab()),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    const table = await within(page).findByRole("table");
    await user.click(within(rowNamed(table, "secret")).getByRole("switch"));
    const dialog = await screen.findByRole("dialog", { name: "Link # secret" });
    expect(dialog.textContent).toContain(
      "A private Slack channel can only be linked to a private channel.",
    );
    await user.click(within(dialog).getByRole("combobox", { name: "Channel to link" }));
    const listbox = await screen.findByRole("listbox");
    expect(
      within(listbox)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["# leads"]);
  });

  it("asks before it stops syncing, and keeps the channel", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      channels: channelsView(),
      slack: slackView(loadedTab()),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    const table = await within(page).findByRole("table");
    const toggle = within(rowNamed(table, "general")).getByRole("switch");
    await user.click(toggle);
    const dialog = await screen.findByRole("alertdialog", { name: "Stop syncing # general?" });
    expect(dialog.textContent).toContain(
      "Messages already in Zeke stay. New messages stop going either way. The channel stays in Zeke as a normal channel.",
    );
    // The switch moves only once the server answers.
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(zeke.slackCalls.some((call) => call.name === "unlinkSlackChannel")).toBe(false);
    await user.click(toggle);
    const again = await screen.findByRole("alertdialog", { name: "Stop syncing # general?" });
    await user.click(within(again).getByRole("button", { name: "Stop syncing" }));
    await waitFor(() =>
      expect(zeke.slackCalls).toContainEqual({
        name: "unlinkSlackChannel",
        arguments: [adaAccount.id, engineId, "s1", "l1"],
      }),
    );
  });

  it("shows a member the list with the switches off-limits, and a link being saved as such", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      slack: slackView(loadedTab()),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    expect(page.textContent).toContain("Linked channels are managed by admins.");
    const table = await within(page).findByRole("table");
    for (const toggle of within(table).getAllByRole("switch")) {
      expect(toggle.getAttribute("aria-disabled") ?? toggle.getAttribute("data-disabled")).not.toBe(
        null,
      );
    }
    cleanup();

    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      channels: channelsView(),
      slack: slackView(loadedTab(["s3"])),
    });
    render(<App />);
    const adminPage = await openSlack(user);
    const adminTable = await within(adminPage).findByRole("table");
    const saving = within(rowNamed(adminTable, "design")).getByRole("switch");
    expect(saving.getAttribute("aria-disabled") ?? saving.getAttribute("data-disabled")).not.toBe(
      null,
    );
  });
});

describe("Settings › Slack › Channels: a link Zeke turned off", () => {
  const nowPrivate = slackChannel("s7", "budget", {
    isPrivate: true,
    unlinkedReason: "now-private",
  });
  const tabWith = (): NonNullable<SlackWorkspace["channels"]> => ({
    ...loadedTab(),
    channels: [nowPrivate],
  });

  it("says why to an owner or admin, and only Not linked to a member", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      channels: channelsView(),
      slack: slackView(tabWith()),
    });
    const user = userEvent.setup();
    render(<App />);
    const table = await within(await openSlack(user)).findByRole("table");
    expect(rowNamed(table, "budget").textContent).toContain(
      "Not linkedThis channel became private in Slack, so it stopped syncing. Link it to a private channel to sync it again.",
    );
    expect(within(rowNamed(table, "budget")).getByRole("switch").getAttribute("aria-checked")).toBe(
      "false",
    );
    cleanup();

    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      slack: slackView(tabWith()),
    });
    render(<App />);
    const memberTable = await within(await openSlack(user)).findByRole("table");
    expect(rowNamed(memberTable, "budget").textContent).toContain("Not linked");
    expect(rowNamed(memberTable, "budget").textContent).not.toContain("became private");
  });
});

describe("Settings › Slack › Channels: the focus, failures and members", () => {
  it("gives the focus back to the switch after Link channel, Cancel and Stop syncing, also while it saves", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      channels: channelsView(),
      slack: slackView(loadedTab()),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    const table = await within(page).findByRole("table");
    const toggle = within(rowNamed(table, "design")).getByRole("switch");

    await user.click(toggle);
    const cancelled = await screen.findByRole("dialog", { name: "Link # design" });
    await user.click(within(cancelled).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.activeElement).toBe(toggle));

    await user.click(toggle);
    const dialog = await screen.findByRole("dialog", { name: "Link # design" });
    await user.click(within(dialog).getByRole("button", { name: "Link channel" }));
    await waitFor(() => expect(document.activeElement).toBe(toggle));
    // While the link saves the switch says so, and keeps the focus.
    act(() => zeke.pushSlack(slackView(loadedTab(["s3"]))));
    expect(toggle.hasAttribute("disabled")).toBe(false);
    expect(toggle.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(toggle);
    // A press while it saves opens nothing.
    await user.click(toggle);
    expect(screen.queryByRole("dialog", { name: "Link # design" })).toBeNull();

    const linked = within(rowNamed(table, "general")).getByRole("switch");
    await user.click(linked);
    const stop = await screen.findByRole("alertdialog", { name: "Stop syncing # general?" });
    await user.click(within(stop).getByRole("button", { name: "Stop syncing" }));
    await waitFor(() => expect(document.activeElement).toBe(linked));
  });

  it("shows a failed link under its row, with Try again sending the same request", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      channels: channelsView(),
      slack: slackView({
        ...loadedTab(),
        linkFailures: [
          {
            slackChannelId: "s4",
            notice: "That channel is linked already. Turn that link off first.",
            request: { kind: "link", target: { kind: "existing", channelId: launch.id } },
          },
          {
            slackChannelId: "s1",
            notice: "That channel is no longer linked.",
            request: { kind: "unlink", linkId: "l1" },
          },
        ],
      }),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    const table = await within(page).findByRole("table");
    // Each under its own row, in the rows' order; already there when the
    // page opened, so neither is announced.
    const text = table.textContent;
    const unlinkLine = text.indexOf("That channel is no longer linked.");
    const linkLine = text.indexOf("That channel is linked already. Turn that link off first.");
    expect(unlinkLine).toBeGreaterThan(-1);
    expect(linkLine).toBeGreaterThan(unlinkLine);
    expect(within(table).queryAllByRole("alert")).toEqual([]);
    const [unlinkAgain, linkAgain] = within(table).getAllByRole("button", { name: "Try again" });
    if (unlinkAgain === undefined || linkAgain === undefined) throw new Error("No Try again");
    await user.click(linkAgain);
    await waitFor(() =>
      expect(zeke.slackCalls).toContainEqual({
        name: "linkSlackChannel",
        arguments: [adaAccount.id, engineId, "s4", { kind: "existing", channelId: launch.id }],
      }),
    );
    await user.click(unlinkAgain);
    await waitFor(() =>
      expect(zeke.slackCalls).toContainEqual({
        name: "unlinkSlackChannel",
        arguments: [adaAccount.id, engineId, "s1", "l1"],
      }),
    );
  });

  it("keeps a member's switches focusable, described by who manages them, and a press does nothing", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      slack: slackView(loadedTab()),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    const table = await within(page).findByRole("table");
    const toggle = within(rowNamed(table, "design")).getByRole("switch");
    expect(toggle.hasAttribute("disabled")).toBe(false);
    expect(toggle.getAttribute("aria-disabled")).toBe("true");
    const describedBy = toggle.getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(describedBy)?.textContent).toBe(
      "Linked channels are managed by admins.",
    );
    toggle.focus();
    expect(document.activeElement).toBe(toggle);
    await user.click(toggle);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(zeke.slackCalls.some((call) => call.name === "linkSlackChannel")).toBe(false);
  });

  it("greys out an existing channel with the reason when none can take the link", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      channels: channelsView([general, launch]),
      slack: slackView(loadedTab()),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    const table = await within(page).findByRole("table");
    await user.click(within(rowNamed(table, "secret")).getByRole("switch"));
    const dialog = await screen.findByRole("dialog", { name: "Link # secret" });
    const existing = within(dialog).getByRole("radio", { name: "A channel that already exists" });
    expect(
      existing.getAttribute("aria-disabled") ?? existing.getAttribute("data-disabled"),
    ).not.toBe(null);
    const reason = document.getElementById(existing.getAttribute("aria-describedby") ?? "");
    expect(reason?.textContent).toBe("You are in no private channel that is not linked already.");
  });

  it("tells the main process the Channels tab is on screen, and when it goes", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      channels: channelsView(),
      slack: slackView(loadedTab()),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    await within(page).findByRole("table");
    expect(zeke.slackCalls).toContainEqual({
      name: "reportSlackChannelsShown",
      arguments: [adaAccount.id, engineId, true],
    });
    await user.click(within(page).getByRole("tab", { name: /^People/ }));
    await waitFor(() =>
      expect(zeke.slackCalls).toContainEqual({
        name: "reportSlackChannelsShown",
        arguments: [adaAccount.id, engineId, false],
      }),
    );
  });
});

describe("A linked channel's Slack mark", () => {
  it("follows the name in the sidebar, and says it is synced in the header's tooltip", async () => {
    stubZeke({ view: oneAccount, workspaces: workspacesAs("member"), channels: channelsView() });
    const user = userEvent.setup();
    render(<App />);
    const sidebar = await screen.findByRole("complementary", { name: "Workspace" });
    const list = await within(sidebar).findByRole("list", { name: "Channels" });
    const row = within(list).getByRole("button", { name: "general, synced with Slack" });
    expect(row.querySelector("[data-slack-mark]")).not.toBeNull();
    expect(
      within(list).getByRole("button", { name: "launch" }).querySelector("[data-slack-mark]"),
    ).toBeNull();

    const header = await screen.findByRole("heading", { level: 1 });
    const mark = within(header).getByRole("button", { name: "Synced with Slack # general" });
    await user.hover(mark);
    expect((await screen.findByRole("tooltip")).textContent).toBe("Synced with Slack # general");
  });
});
