// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  ChannelsViewEncoded,
  SlackHistory,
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
    channels,
  },
  notice: null,
});

const loadedTab = (
  linking: ReadonlyArray<string> = [],
  outdated: ReadonlyArray<string> = [],
): NonNullable<SlackWorkspace["channels"]> => ({
  query: "",
  status: "loaded",
  channels: slackRows,
  hasMore: false,
  loadingMore: false,
  linking,
  outdated,
  refused: false,
  linkFailures: [],
});

/** The link dialog's choices as the server answers them, by Slack channel. */
const choiceOf = (zekeChannel: ChannelEncoded) => ({
  id: zekeChannel.id,
  name: zekeChannel.name ?? "",
  visibility: zekeChannel.visibility,
  memberCount: zekeChannel.memberCount,
});
const serverChoices = (slackChannelId: string) =>
  Promise.resolve({
    kind: "choices" as const,
    // A private Slack channel takes private channels only; the linked one is never offered.
    channels: (slackChannelId === "s5" ? [leads] : [launch, leads]).map(choiceOf),
  });

/** Opens Settings from the account menu, then its Slack section; resolves to the page. */
async function openSlack(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Account menu" }));
  await user.click(await screen.findByRole("menuitem", { name: /^Settings/ }));
  const sections = await screen.findByRole("navigation", { name: "Settings sections" });
  const group = within(sections).getByRole("list", { name: "Workspace settings" });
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

/** The tab's rows with link "l1" carrying `history`. */
const rowsWithHistory = (history: SlackHistory) =>
  slackRows.map((row) =>
    row.link?.id === "l1" ? { ...row, link: { ...row.link, history } } : row,
  );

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
    expect(
      within(within(page).getByRole("tabpanel"))
        .getAllByRole("status")
        .map((region) => region.textContent),
    ).toContain("Loading channels…");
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
    expect(
      within(rowNamed(table, "hiring"))
        .getByText("Needs attention")
        .closest("[data-slot=badge]")
        ?.getAttribute("data-variant"),
    ).toBe("danger");
    expect(rowNamed(table, "design").textContent).toContain("Not in ZekeNot linked");
    expect(rowNamed(table, "northwind").textContent).toContain("Shared with another company");
    // An amber EXT pill for the eye, its meaning in words for screen readers.
    const shared = within(rowNamed(table, "northwind")).getByText("Shared with another company");
    expect(shared.className).toContain("sr-only");
    const ext = shared.closest("[data-slot=badge]");
    expect(ext?.getAttribute("data-variant")).toBe("external");
    expect(ext?.textContent).toBe("EXTShared with another company");
    expect(ext?.querySelector("[aria-hidden=true]")?.textContent).toBe("EXT");
    // The list sits in a card with a hairline all round.
    expect(table.closest("[data-slack-channels-list]")?.className).toContain("rounded-[10px]");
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

  it("says a link's history is being copied, with the channel list's newer progress", async () => {
    const copying = { state: "copying", percent: 62, since: null } as const;
    const tabRows = slackRows.map((row) =>
      row.link?.id === "l1" ? { ...row, link: { ...row.link, history: copying } } : row,
    );
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      channels: channelsView(),
      slack: slackView(),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    const base = loadedTab();
    act(() => zeke.pushSlack(slackView(base === null ? null : { ...base, channels: tabRows })));
    const table = await within(page).findByRole("table");
    expect(rowNamed(table, "general").textContent).toBe("#general#generalCopying history · 62%");
    const bar = within(rowNamed(table, "general")).getByRole("progressbar", {
      name: "History of # general copied so far",
    });
    expect(bar.getAttribute("aria-valuenow")).toBe("62");
    // The channel list hears the copy go on (the rooms tell it): its number wins.
    const moved = channelsView();
    act(() =>
      zeke.pushChannels({
        ...moved,
        workspace:
          moved.workspace === null
            ? null
            : {
                ...moved.workspace,
                channels: moved.workspace.channels.map((entry) =>
                  entry.id === general.id
                    ? {
                        ...entry,
                        slack: { channelName: "general", history: { ...copying, percent: 80 } },
                      }
                    : entry,
                ),
              },
      }),
    );
    expect(rowNamed(table, "general").textContent).toBe("#general#generalCopying history · 80%");
    expect(bar.getAttribute("aria-valuenow")).toBe("80");
  });

  it("says a copy is paused and why, a stopped one's reason, and takes the channel list's no copy over the tab's stale one", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      channels: channelsView(),
      slack: slackView(),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    const base = loadedTab();
    const push = (history: SlackHistory) =>
      act(() =>
        zeke.pushSlack(
          slackView(base === null ? null : { ...base, channels: rowsWithHistory(history) }),
        ),
      );
    push({ state: "copying", percent: 10, since: null, waiting: "no-reader" });
    const table = await within(page).findByRole("table");
    expect(rowNamed(table, "general").textContent).toContain(
      "Paused: nobody connected can read this channel in Slack. It continues once someone can.",
    );
    push({ state: "failed", percent: 0, since: null, failure: "now-private" });
    expect(rowNamed(table, "general").textContent).toContain(
      "History stopped copying: this channel became private in Slack.",
    );
    // The channel list says there is no copy: the tab's older one goes.
    push({ state: "copying", percent: 10, since: null });
    const listed = channelsView();
    act(() =>
      zeke.pushChannels({
        ...listed,
        workspace:
          listed.workspace === null
            ? null
            : {
                ...listed.workspace,
                channels: listed.workspace.channels.map((entry) =>
                  entry.id === general.id
                    ? { ...entry, slack: { channelName: "general", history: null } }
                    : entry,
                ),
              },
      }),
    );
    expect(rowNamed(table, "general").textContent).toBe("#general#generalLinked");
  });

  it("links to a new channel, or to an existing one the server offers, saying who will read it", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      channels: channelsView(),
      slack: slackView(loadedTab()),
      slackLinkChoices: (_account, _workspace, slackChannelId) => serverChoices(slackChannelId),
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

    // An existing channel: the choices are the server's answer for this row.
    await user.click(within(rowNamed(table, "northwind")).getByRole("switch"));
    const second = await screen.findByRole("dialog", { name: "Link # northwind" });
    expect(zeke.slackCalls).toContainEqual({
      name: "slackLinkChoices",
      arguments: [adaAccount.id, engineId, "s4"],
    });
    const picker = within(second).getByRole("combobox", { name: "Channel to link" });
    await waitFor(() => expect(picker.getAttribute("aria-disabled")).toBeNull());
    // A private one: its people read what is copied.
    await user.click(picker);
    await user.click(
      within(await screen.findByRole("listbox")).getByRole("option", { name: "# leads" }),
    );
    expect(second.textContent).toContain("Everyone in # leads can read what is copied: 4 people.");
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
    // A public one: everyone in the workspace can read it.
    expect(second.textContent).toContain(
      "Everyone in the workspace can read # launch, and so what is copied.",
    );
    expect(second.textContent).not.toContain("7 people");
    await user.click(within(second).getByRole("button", { name: "Link channel" }));
    await waitFor(() =>
      expect(zeke.slackCalls).toContainEqual({
        name: "linkSlackChannel",
        arguments: [adaAccount.id, engineId, "s4", { kind: "existing", channelId: launch.id }],
      }),
    );
  });

  it("offers the channels the server answers for a private Slack channel, never the sidebar's", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      channels: channelsView(),
      slack: slackView(loadedTab()),
      slackLinkChoices: (_account, _workspace, slackChannelId) => serverChoices(slackChannelId),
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
    expect(zeke.slackCalls).toContainEqual({
      name: "slackLinkChoices",
      arguments: [adaAccount.id, engineId, "s5"],
    });
    const picker = within(dialog).getByRole("combobox", { name: "Channel to link" });
    await waitFor(() => expect(picker.getAttribute("aria-disabled")).toBeNull());
    await user.click(picker);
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
    // A screen reader hears that it saves, with the switch.
    const described = (saving.getAttribute("aria-describedby") ?? "")
      .split(" ")
      .map((id) => document.getElementById(id)?.textContent);
    expect(described).toContain("Saving…");
    expect(rowNamed(adminTable, "design").getAttribute("aria-busy")).toBe("true");
    expect(
      within(rowNamed(adminTable, "northwind"))
        .getByRole("switch")
        .getAttribute("aria-describedby"),
    ).toBeNull();
    cleanup();

    // A link whose answer did not bring the row: not offered until the tab loads it again.
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      channels: channelsView(),
      slack: slackView(loadedTab([], ["s3"])),
    });
    render(<App />);
    const outdatedPage = await openSlack(user);
    const outdatedTable = await within(outdatedPage).findByRole("table");
    const outdated = within(rowNamed(outdatedTable, "design")).getByRole("switch");
    expect(
      outdated.getAttribute("aria-disabled") ?? outdated.getAttribute("data-disabled"),
    ).not.toBe(null);
    expect(
      (outdated.getAttribute("aria-describedby") ?? "")
        .split(" ")
        .map((id) => document.getElementById(id)?.textContent),
    ).toContain("Checking this link again…");
    await user.click(outdated);
    expect(screen.queryByRole("dialog", { name: "Link # design" })).toBeNull();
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

  it("shows a failed link under its row, with Try again only when it can work, and one whose row went above the list", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      channels: channelsView(),
      slack: slackView({
        ...loadedTab(),
        linkFailures: [
          {
            slackChannelId: "s4",
            channelName: "northwind",
            notice: "Zeke could not reach the server.",
            request: { kind: "link", target: { kind: "existing", channelId: launch.id } },
            canRetry: true,
          },
          {
            slackChannelId: "s1",
            channelName: "general",
            notice: "Zeke could not reach the server again.",
            request: { kind: "unlink", linkId: "l1" },
            canRetry: true,
          },
          {
            slackChannelId: "s3",
            channelName: "design",
            notice: "That channel is linked already. Turn that link off first.",
            request: { kind: "link", target: { kind: "new" } },
            canRetry: false,
          },
          {
            // Its row is gone: the line says so above the list, with its name.
            slackChannelId: "s9",
            channelName: "archive",
            notice: "That Slack channel isn't available to link.",
            request: { kind: "link", target: { kind: "new" } },
            canRetry: false,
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
    const unlinkLine = text.indexOf("Zeke could not reach the server again.");
    const linkLine = text.indexOf("Zeke could not reach the server.");
    expect(unlinkLine).toBeGreaterThan(-1);
    expect(linkLine).toBeGreaterThan(unlinkLine);
    expect(within(table).queryAllByRole("alert")).toEqual([]);
    // A refusal that cannot succeed again offers no Try again.
    const designRows = within(table)
      .getAllByRole("row")
      .filter((row) => row.textContent.includes("That channel is linked already"));
    const designRow = designRows[0];
    if (designRow === undefined) throw new Error("No failure under # design");
    expect(designRows).toHaveLength(1);
    expect(within(designRow).queryByRole("button", { name: "Try again" })).toBeNull();
    expect(page.textContent).toContain("# archive: That Slack channel isn't available to link.");
    expect(within(table).getAllByRole("button", { name: "Try again" })).toHaveLength(2);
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

  it("greys out an existing channel with the reason when the server offers none", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      channels: channelsView([general, launch]),
      slack: slackView(loadedTab()),
      slackLinkChoices: () => Promise.resolve({ kind: "choices", channels: [] }),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    const table = await within(page).findByRole("table");
    await user.click(within(rowNamed(table, "secret")).getByRole("switch"));
    const dialog = await screen.findByRole("dialog", { name: "Link # secret" });
    const existing = within(dialog).getByRole("radio", { name: "A channel that already exists" });
    await waitFor(() => expect(existing.getAttribute("aria-describedby")).not.toBeNull());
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
    await user.click(within(page).getByRole("tab", { name: /^Members/ }));
    await waitFor(() =>
      expect(zeke.slackCalls).toContainEqual({
        name: "reportSlackChannelsShown",
        arguments: [adaAccount.id, engineId, false],
      }),
    );
  });
});

describe("A linked channel's Slack mark", () => {
  it("follows the name in the sidebar, and says it is synced in the header's tooltip, outside the heading", async () => {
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

    // The heading's name is the channel's; the mark sits after it, not in it.
    const heading = await screen.findByRole("heading", { level: 1, name: "general" });
    // Its only button is the title, which opens the channel's details.
    expect(
      within(heading)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["#general"]);
    expect(heading.querySelector("[data-slack-mark]")).toBeNull();
    const header = heading.closest("header");
    if (header === null) throw new Error("No header");
    const mark = within(header).getByRole("button", { name: "Synced with Slack # general" });
    await user.hover(mark);
    expect((await screen.findByRole("tooltip")).textContent).toBe("Synced with Slack # general");
  });
});

describe("Settings › Slack › Channels: the dialogs follow their row", () => {
  it("asks the server for the choices right after start-up, says when it cannot, and tries again", async () => {
    let reachable = false;
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      // Only the cache so far: the sidebar knows nothing to offer.
      channels: emptyChannels,
      slack: slackView(loadedTab()),
      slackLinkChoices: (_account, _workspace, slackChannelId) =>
        reachable
          ? serverChoices(slackChannelId)
          : Promise.resolve({
              kind: "failed",
              notice: "Zeke could not reach the server. Check your connection and try again.",
              canRetry: true,
            }),
    });
    const user = userEvent.setup();
    render(<App />);
    const table = await within(await openSlack(user)).findByRole("table");
    await user.click(within(rowNamed(table, "design")).getByRole("switch"));
    const dialog = await screen.findByRole("dialog", { name: "Link # design" });
    await within(dialog).findByText(
      "Zeke could not reach the server. Check your connection and try again.",
    );
    const existing = within(dialog).getByRole("radio", { name: "A channel that already exists" });
    expect(
      existing.getAttribute("aria-disabled") ?? existing.getAttribute("data-disabled"),
    ).not.toBe(null);
    // A new channel can still be linked meanwhile.
    expect(
      within(dialog).getByRole("button", { name: "Link channel" }).hasAttribute("disabled"),
    ).toBe(false);
    reachable = true;
    await user.click(within(dialog).getByRole("button", { name: "Try again" }));
    const picker = within(dialog).getByRole("combobox", { name: "Channel to link" });
    await waitFor(() => expect(picker.getAttribute("aria-disabled")).toBeNull());
    await user.click(picker);
    expect(
      within(await screen.findByRole("listbox"))
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["# launch", "# leads"]);
  });

  it("closes the link dialog with a sentence when someone else links its row meanwhile", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      channels: channelsView(),
      slack: slackView(loadedTab()),
      slackLinkChoices: (_account, _workspace, slackChannelId) => serverChoices(slackChannelId),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    const table = await within(page).findByRole("table");
    await user.click(within(rowNamed(table, "design")).getByRole("switch"));
    await screen.findByRole("dialog", { name: "Link # design" });
    // A reload: someone else linked # design.
    act(() =>
      zeke.pushSlack(
        slackView({
          ...loadedTab(),
          channels: slackRows.map((row) =>
            row.id === "s3"
              ? {
                  ...row,
                  link: {
                    id: "l3",
                    channel: { id: launch.id, name: "launch", visibility: "public" },
                    attention: null,
                  },
                }
              : row,
          ),
        }),
      ),
    );
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Link # design" })).toBeNull());
    expect(page.textContent).toContain("# design was linked by someone else meanwhile.");
    expect(zeke.slackCalls.some((call) => call.name === "linkSlackChannel")).toBe(false);
  });

  it("starts the link form again when its row turns private, and closes Stop syncing when the link went", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      channels: channelsView(),
      slack: slackView(loadedTab()),
      slackLinkChoices: (_account, _workspace, slackChannelId) => serverChoices(slackChannelId),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    const table = await within(page).findByRole("table");
    await user.click(within(rowNamed(table, "design")).getByRole("switch"));
    const dialog = await screen.findByRole("dialog", { name: "Link # design" });
    expect(dialog.textContent).not.toContain("A private Slack channel can only be linked");
    act(() =>
      zeke.pushSlack(
        slackView({
          ...loadedTab(),
          channels: slackRows.map((row) => (row.id === "s3" ? { ...row, isPrivate: true } : row)),
        }),
      ),
    );
    await waitFor(() =>
      expect(screen.getByRole("dialog", { name: "Link # design" }).textContent).toContain(
        "A private Slack channel can only be linked to a private channel.",
      ),
    );
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    act(() => zeke.pushSlack(slackView(loadedTab())));
    await user.click(within(rowNamed(table, "general")).getByRole("switch"));
    await screen.findByRole("alertdialog", { name: "Stop syncing # general?" });
    // Someone else turns the link off before the person confirms.
    act(() =>
      zeke.pushSlack(
        slackView({
          ...loadedTab(),
          channels: slackRows.map((row) => (row.id === "s1" ? { ...row, link: null } : row)),
        }),
      ),
    );
    await waitFor(() =>
      expect(screen.queryByRole("alertdialog", { name: "Stop syncing # general?" })).toBeNull(),
    );
    expect(page.textContent).toContain("The link of # general was turned off meanwhile.");
    expect(zeke.slackCalls.some((call) => call.name === "unlinkSlackChannel")).toBe(false);
  });
});
