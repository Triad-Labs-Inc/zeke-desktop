// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { ChannelsViewEncoded, UnreadViewEncoded, WorkspacesViewEncoded } from "@zeke/shared";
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
 * The channel header's Notifications button and menu, the quiet "Muted"
 * pill beside a muted channel's heading, and the muted row it makes in
 * the sidebar. Checked through what a screen reader and the keyboard get.
 */

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const oneAccount = { ...emptyView, accounts: [adaAccount] };
const engineId = "w-engine";

const workspaces: WorkspacesViewEncoded = {
  ...emptyWorkspaces,
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      workspaces: [{ id: engineId, name: "Analytical Engine", role: "member" }],
    },
  ],
  selected: { accountId: adaAccount.id, workspaceId: engineId },
};

type WorkspaceChannels = NonNullable<ChannelsViewEncoded["workspace"]>;
type ChannelEncoded = WorkspaceChannels["channels"][number];

const general: ChannelEncoded = {
  id: "c-general",
  name: "general",
  visibility: "public",
  isGeneral: true,
  isInChannel: true,
  isCreator: false,
  memberCount: 2,
  conversation: null,
};

const withGrace: ChannelEncoded = {
  id: "d-grace",
  name: "",
  visibility: "private",
  isGeneral: false,
  isInChannel: true,
  isCreator: false,
  memberCount: 2,
  conversation: {
    people: [
      { userId: adaAccount.id, name: "Ada Lovelace", isYou: true, isInWorkspace: true },
      { userId: "u-grace", name: "Grace Hopper", isYou: false, isInWorkspace: true },
    ],
    isNotes: false,
    lastEntryAt: null,
  },
};

const channelsView = (selected: ChannelEncoded): ChannelsViewEncoded => ({
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    channels: [general, withGrace],
    selectedChannelId: selected.id,
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: null,
  },
});

const unreadWith = (
  notifySettings: UnreadViewEncoded["workspaces"][number]["notifySettings"],
): UnreadViewEncoded => ({
  _tag: "UnreadView",
  workspaces: [{ accountId: adaAccount.id, workspaceId: engineId, channels: [], notifySettings }],
  newLine: null,
});

const header = () => within(screen.getByRole("main")).getByRole("banner");
const mutedPill = () => header().querySelector("[data-muted-pill]");
const sidebar = () => screen.getByRole("complementary", { name: "Workspace" });

describe("The header's Notifications menu", () => {
  it("opens from the keyboard, walks its choices with the arrows, and closes back to its button", async () => {
    stubZeke({ view: oneAccount, workspaces, channels: channelsView(general) });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "general" });
    const button = within(header()).getByRole("button", { name: "Notifications" });
    button.focus();
    await user.keyboard("{Enter}");
    const menu = await screen.findByRole("menu", { name: "Notifications" });
    expect(within(menu).getByRole("group", { name: "Notify me about" })).toBeTruthy();
    expect(document.activeElement?.textContent).toBe("My usual setting");
    const walked: Array<string | null | undefined> = [];
    for (let press = 0; press < 4; press += 1) {
      await user.keyboard("{ArrowDown}");
      walked.push(document.activeElement?.textContent);
    }
    // Past the line under the choices to the way into Settings.
    expect(walked).toEqual([
      "All new messages",
      "Mentions only",
      "Nothing (mute)",
      "Notification preferences…",
    ]);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(button);
  });

  it("opens Settings › Notifications from Notification preferences…, and Escape comes back", async () => {
    stubZeke({ view: oneAccount, workspaces, channels: channelsView(general) });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "general" });
    const button = within(header()).getByRole("button", { name: "Notifications" });
    await user.click(button);
    await user.click(await screen.findByRole("menuitem", { name: "Notification preferences…" }));
    expect(await screen.findByRole("main", { name: "Notifications" })).toBeTruthy();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("main", { name: "Notifications" })).toBeNull());
    expect(document.activeElement).toBe(
      within(header()).getByRole("button", { name: "Notifications" }),
    );
  });

  it("offers a direct message no Mentions only", async () => {
    stubZeke({ view: oneAccount, workspaces, channels: channelsView(withGrace) });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Notifications" }));
    const menu = await screen.findByRole("menu", { name: "Notifications" });
    expect(
      within(menu)
        .getAllByRole("menuitemradio")
        .map((choice) => choice.textContent),
    ).toEqual(["My usual setting", "All new messages", "Nothing (mute)"]);
    expect(within(menu).getByRole("menuitem", { name: "Notification preferences…" })).toBeTruthy();
  });

  it("names its setting, with a dot for one of the channel's own and the crossed bell when muted", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces,
      channels: channelsView(general),
      unread: unreadWith([{ channelId: general.id, setting: "all" }]),
    });
    render(<App />);
    const button = await screen.findByRole("button", { name: "Notifications: All new messages" });
    expect(button.querySelector("[data-notify-override]")).not.toBeNull();
    expect(mutedPill()).toBeNull();

    act(() => zeke.pushUnread(unreadWith([{ channelId: general.id, setting: "nothing" }])));
    const muted = await screen.findByRole("button", { name: "Notifications: Muted" });
    expect(muted.querySelector("[data-notify-override]")).toBeNull();
    expect(muted.querySelector(".lucide-bell-off")).not.toBeNull();
  });
});

describe("The Muted pill and the muted row", () => {
  it("shows beside a muted channel's heading, and goes once it is unmuted", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces,
      channels: channelsView(general),
      unread: unreadWith([{ channelId: general.id, setting: "nothing" }]),
    });
    render(<App />);
    const heading = await screen.findByRole("heading", { level: 1, name: "general" });
    await waitFor(() => expect(mutedPill()).not.toBeNull());
    expect(mutedPill()?.textContent).toBe("Muted");
    // Beside the heading, not in it: the heading's name stays the channel's.
    expect(heading.contains(mutedPill())).toBe(false);
    expect(mutedPill()?.className).toContain("border-border");

    act(() => zeke.pushUnread(unreadWith([])));
    await waitFor(() => expect(mutedPill()).toBeNull());
    expect(within(header()).getByRole("button", { name: "Notifications" })).toBeTruthy();
  });

  it("mutes a direct message from its header, which greys its row in the sidebar", async () => {
    const zeke = stubZeke({ view: oneAccount, workspaces, channels: channelsView(withGrace) });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Notifications" }));
    await user.click(await screen.findByRole("menuitemradio", { name: "Nothing (mute)" }));
    expect(zeke.channelNotifyCalls).toEqual([
      {
        accountId: adaAccount.id,
        workspaceId: engineId,
        channelId: withGrace.id,
        setting: "nothing",
      },
    ]);
    // The main process shows the change in the unread view it pushes.
    act(() => zeke.pushUnread(unreadWith([{ channelId: withGrace.id, setting: "nothing" }])));
    await waitFor(() => expect(mutedPill()).not.toBeNull());
    const directMessages = within(sidebar()).getByRole("list", { name: "Direct messages" });
    const row = await within(directMessages).findByRole("button", { name: "Grace Hopper, muted" });
    expect(row.querySelector('[data-slot="muted-mark"]')).not.toBeNull();
  });

  it("is not shown for a channel that is not muted", async () => {
    stubZeke({
      view: oneAccount,
      workspaces,
      channels: channelsView(general),
      unread: unreadWith([{ channelId: general.id, setting: "mentions" }]),
    });
    render(<App />);
    await screen.findByRole("button", { name: "Notifications: Mentions only" });
    expect(mutedPill()).toBeNull();
  });
});
